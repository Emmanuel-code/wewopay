import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

/**
 * Shared helpers for the Wewopay edge functions.
 *
 * Money rules enforced here / by callers:
 * - Fail closed: no usable Paystack secret => no Paystack call, no fake
 *   success, no sandbox data. Ever.
 * - Fees are always Paystack's ACTUAL fee (tx.fees, in subunits), never an
 *   estimate. If Paystack does not report a fee, actualFeeMajor() returns
 *   null and the caller must reject / retry instead of inventing a number.
 * - All money RPCs (migration 00006) are service_role only; edge functions
 *   call them with the service client after verifying the transaction and
 *   its metadata binding against Paystack / the database.
 */

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-paystack-signature, x-cron-secret",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Returns a CORS preflight response, or null if this is not a preflight. */
export function handleOptions(req: Request): Response | null {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  return null;
}

/** Service-role client (bypasses RLS), or null if env is not configured. */
export function serviceClient(): any | null {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return null;
  return createClient(url, key);
}

export function isAdmin(profile: any): boolean {
  return profile?.role === "admin";
}

export type RequireUserResult =
  | { ok: true; user: any; profile: any; isAdmin: boolean }
  | { ok: false; response: Response };

/**
 * Authenticate the caller from their Authorization header using the anon
 * client (so the JWT is validated by Supabase Auth), then load their
 * profile for role checks. Profile is read with the service client when
 * available so RLS ambiguity in the edge runtime cannot hide the role.
 */
export async function requireUser(req: Request): Promise<RequireUserResult> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return { ok: false, response: json({ error: "Missing Authorization header" }, 401) };
  }
  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anonKey) {
    console.error("FATAL: SUPABASE_URL / SUPABASE_ANON_KEY not configured");
    return { ok: false, response: json({ error: "Service unavailable" }, 500) };
  }

  const callerClient = createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });
  const {
    data: { user },
    error: authErr,
  } = await callerClient.auth.getUser();
  if (authErr || !user) {
    return { ok: false, response: json({ error: "Invalid or expired session" }, 401) };
  }

  const reader = serviceClient() ?? callerClient;
  const { data: profile } = await reader
    .from("profiles")
    .select("id, email, role")
    .eq("id", user.id)
    .maybeSingle();

  return { ok: true, user, profile: profile ?? null, isAdmin: isAdmin(profile) };
}

/** Developer row owned by an auth user, or null. */
export async function developerForUser(admin: any, userId: string): Promise<any | null> {
  const { data } = await admin
    .from("developers")
    .select("*")
    .eq("profile_id", userId)
    .maybeSingle();
  return data ?? null;
}

// ---------------------------------------------------------------------------
// Paystack
// ---------------------------------------------------------------------------

export class PaystackNotConfiguredError extends Error {
  constructor() {
    super("Paystack is not configured");
    this.name = "PaystackNotConfiguredError";
  }
}

/** Network failure / unparseable response: the outcome at Paystack is unknown. */
export class PaystackTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaystackTransportError";
  }
}

function looksLikePlaceholder(value: string): boolean {
  const v = value.toLowerCase();
  return (
    v.includes("xxxx") ||
    v.includes("placeholder") ||
    v.includes("your_") ||
    v.includes("changeme") ||
    value.trim().length < 16
  );
}

/**
 * The Paystack secret key, or null when missing / a placeholder.
 * Callers must fail closed on null — never mock a Paystack result.
 */
export function paystackSecret(): string | null {
  const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!secret || looksLikePlaceholder(secret)) return null;
  return secret;
}

/**
 * Call the Paystack API with the secret key.
 * Throws PaystackNotConfiguredError when no usable secret is configured,
 * and PaystackTransportError on network failure / non-JSON response
 * (outcome unknown — distinct from Paystack actively rejecting the call,
 * which is returned as { res, body } with body.status === false).
 */
export async function paystackFetch(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ res: Response; body: any }> {
  const secret = paystackSecret();
  if (!secret) throw new PaystackNotConfiguredError();

  let res: Response;
  try {
    res = await fetch(`https://api.paystack.co${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (err: any) {
    throw new PaystackTransportError(`Paystack request failed: ${err?.message ?? err}`);
  }

  let body: any;
  try {
    body = await res.json();
  } catch {
    throw new PaystackTransportError(
      `Paystack returned a non-JSON response (HTTP ${res.status})`,
    );
  }
  return { res, body };
}

/** Verify a transaction reference with Paystack. Returns the tx object or null. */
export async function verifyPaystackTransaction(
  reference: string,
): Promise<{ tx: any | null; message: string | null }> {
  const { res, body } = await paystackFetch(
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );
  if (!res.ok || body?.status !== true || !body?.data) {
    return { tx: null, message: body?.message ?? `HTTP ${res.status}` };
  }
  return { tx: body.data, message: null };
}

/**
 * Paystack's actual fee for a transaction, in major units (tx.fees is in
 * subunits). Returns null when Paystack did not report a fee — the caller
 * must then reject / ask for a retry, never estimate the fee.
 */
export function actualFeeMajor(tx: any): number | null {
  const fees = tx?.fees;
  if (fees === null || fees === undefined || fees === "") return null;
  const subunits = Number(fees);
  if (!Number.isFinite(subunits) || subunits < 0) return null;
  return subunits / 100;
}

/** Paystack metadata arrives as an object or a JSON string depending on flow. */
export function parseMetadata(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, any>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Not JSON — treat as no metadata (binding checks will reject).
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// Small shared domain helpers
// ---------------------------------------------------------------------------

export const PLAN_PRICE_FALLBACK: Record<string, number> = {
  PRO: 99,
  BUSINESS: 299,
};

/** Plan price (major units, GHS) from admin_settings, with known fallbacks. */
export async function planPrice(admin: any, plan: string): Promise<number> {
  const key = plan === "BUSINESS" ? "BUSINESS_PLAN_PRICE" : "PRO_PLAN_PRICE";
  const { data } = await admin
    .from("admin_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle();
  const parsed = Number(data?.value);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return PLAN_PRICE_FALLBACK[plan] ?? PLAN_PRICE_FALLBACK.PRO;
}

export function invoiceNumber(): string {
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `INV-${new Date().getFullYear()}-${Date.now().toString(36).toUpperCase()}${rand}`;
}

/** Next billing date for a recurring cycle, or null for ONE_TIME. */
export function nextBillingDate(cycle: string | null | undefined): string | null {
  if (!cycle || cycle === "ONE_TIME") return null;
  const next = new Date();
  if (cycle === "MONTHLY") next.setMonth(next.getMonth() + 1);
  else if (cycle === "QUARTERLY") next.setMonth(next.getMonth() + 3);
  else if (cycle === "ANNUALLY") next.setFullYear(next.getFullYear() + 1);
  else return null;
  return next.toISOString();
}

/**
 * Placeholder splits for record_successful_payment's legacy arguments.
 * Migration 00006 recomputes the real splits server-side from the actual
 * Paystack fee and the developer's commission rate; these values only keep
 * the old argument shape valid and are not authoritative.
 */
export function placeholderSplits(
  grossMajor: number,
  paystackFeeMajor: number,
  commissionRate: number,
): { platformFee: number; developerAmount: number } {
  const grossCents = Math.round(grossMajor * 100);
  const feeCents = Math.round(paystackFeeMajor * 100);
  const platformCents = Math.round((grossCents * commissionRate) / 100);
  const devCents = Math.max(0, grossCents - feeCents - platformCents);
  return { platformFee: platformCents / 100, developerAmount: devCents / 100 };
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Constant-time string comparison (HMAC signatures, cron secret). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}
