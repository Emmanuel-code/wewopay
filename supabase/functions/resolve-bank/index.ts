import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  handleOptions,
  json,
  paystackFetch,
  paystackSecret,
  PaystackTransportError,
  requireUser,
} from "../_shared/paystack.ts";

/**
 * Resolve a bank / mobile-money account name via Paystack /bank/resolve.
 *
 * Auth required (this proxies our Paystack secret — it must not be an
 * open account-name oracle for anyone with the anon key).
 * Fail closed: without a usable PAYSTACK_SECRET_KEY this returns 503.
 * The old sandbox fallback that returned a fabricated account name is
 * gone — showing a fake resolved name would let a wrong account look
 * verified.
 *
 * Body: { accountNumber, bankCode }
 * Returns Paystack's response shape ({ status, message, data }) so
 * existing callers reading data.account_name keep working.
 */
serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;

    if (!paystackSecret()) {
      console.error("FATAL: PAYSTACK_SECRET_KEY missing or placeholder");
      return json(
        { status: false, error: "Bank resolution is not configured" },
        503,
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ status: false, error: "Invalid JSON body" }, 400);
    }
    const accountNumber =
      typeof body?.accountNumber === "string" ? body.accountNumber.trim() : "";
    const bankCode = typeof body?.bankCode === "string" ? body.bankCode.trim() : "";
    if (!/^[0-9A-Za-z-]{5,30}$/.test(accountNumber) || !bankCode || bankCode.length > 20) {
      return json(
        { status: false, error: "accountNumber and bankCode are required" },
        400,
      );
    }

    try {
      const { res, body: paystackBody } = await paystackFetch(
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${
          encodeURIComponent(bankCode)
        }`,
      );
      return json(paystackBody, res.status);
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        console.error("Bank resolve transport error:", err.message);
        return json(
          { status: false, error: "Could not reach Paystack to resolve account" },
          502,
        );
      }
      throw err;
    }
  } catch (err: any) {
    console.error("resolve-bank error:", err);
    return json({ status: false, error: "Internal processing error" }, 500);
  }
});
