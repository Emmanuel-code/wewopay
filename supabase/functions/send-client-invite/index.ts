import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  escapeHtml,
  handleOptions,
  json,
  requireUser,
  serviceClient,
} from "../_shared/paystack.ts";

/**
 * Send a client invitation email via Resend.
 *
 * Called after a client is created from the dashboard. The client record
 * already exists by then, so a failed email must never fail client
 * creation — this function only reports success/failure, and the caller
 * falls back to manual link sharing when sending isn't possible.
 *
 * Security:
 * - Auth required, and the caller must own the client's project (or be
 *   an admin). Without this, anyone could make us email arbitrary
 *   clients.
 * - payment_link_url must be https on an allowed origin (APP_URL env or
 *   https://wewopay.vercel.app) so the invite cannot be turned into a
 *   phishing link sent from our verified domain.
 * - Client/project names and the URL are HTML-escaped before going into
 *   the email body.
 *
 * Env required:
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 *   RESEND_API_KEY, RESEND_FROM_EMAIL (a sender on a domain verified in
 *   Resend — without one, Resend rejects sends to other addresses)
 *   APP_URL (optional extra allowed origin for payment links)
 *
 * Body: { client_id, payment_link_url }
 */
function allowedOrigins(): Set<string> {
  const origins = new Set<string>(["https://wewopay.vercel.app"]);
  const appUrl = Deno.env.get("APP_URL");
  if (appUrl) {
    try {
      origins.add(new URL(appUrl).origin);
    } catch {
      console.error("APP_URL is not a valid URL; ignoring it for invite links");
    }
  }
  return origins;
}

serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;

    const admin = serviceClient();
    if (!admin) {
      console.error("FATAL: missing Supabase service configuration");
      return json({ error: "Service unavailable" }, 500);
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const clientId = typeof body?.client_id === "string" ? body.client_id.trim() : "";
    const paymentLinkUrl =
      typeof body?.payment_link_url === "string" ? body.payment_link_url.trim() : "";
    if (!clientId || !paymentLinkUrl) {
      return json({ error: "client_id and payment_link_url are required" }, 400);
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(paymentLinkUrl);
    } catch {
      return json({ error: "payment_link_url is not a valid URL" }, 400);
    }
    if (parsedUrl.protocol !== "https:" || !allowedOrigins().has(parsedUrl.origin)) {
      return json({ error: "payment_link_url origin is not allowed" }, 400);
    }

    const { data: client, error: clientErr } = await admin
      .from("clients")
      .select("*, project:projects(name, amount, currency, billing_cycle, developer_id)")
      .eq("id", clientId)
      .maybeSingle();
    if (clientErr || !client || !client.project) {
      return json({ error: "Client not found" }, 404);
    }

    // Caller must own the client's project (or be an admin).
    if (!auth.isAdmin) {
      const { data: developer } = await admin
        .from("developers")
        .select("profile_id")
        .eq("id", client.project.developer_id)
        .maybeSingle();
      if (!developer || developer.profile_id !== auth.user.id) {
        return json({ error: "Forbidden: You do not own this client's project" }, 403);
      }
    }

    const resendKey = Deno.env.get("RESEND_API_KEY");
    const fromEmail = Deno.env.get("RESEND_FROM_EMAIL");
    if (!resendKey || !fromEmail) {
      return json({ error: "Email delivery is not configured" }, 503);
    }

    const projectName = client.project?.name ?? "your service";
    const amount = client.project
      ? `${client.project.currency} ${Number(client.project.amount).toFixed(2)}${
        client.project.billing_cycle && client.project.billing_cycle !== "ONE_TIME"
          ? `/${client.project.billing_cycle.toLowerCase()}`
          : ""
      }`
      : "";

    const safeClientName = escapeHtml(client.name);
    const safeProjectName = escapeHtml(projectName);
    const safeAmount = escapeHtml(amount);
    const safeUrl = escapeHtml(parsedUrl.toString());
    // Subject is plain text; strip newlines so a project name cannot
    // inject extra headers.
    const subjectProject = String(projectName).replace(/[\r\n]+/g, " ");

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [client.email],
        subject: `Your payment link for ${subjectProject}`,
        html:
          `<p>Hi ${safeClientName},</p><p>You have been invited to pay for <strong>${safeProjectName}</strong>${
            safeAmount ? ` (${safeAmount})` : ""
          } via WewoPay.</p><p><a href="${safeUrl}">Complete your payment here</a></p><p>If the button doesn't work, copy this link into your browser:<br/>${safeUrl}</p>`,
      }),
    });
    const resJson = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("Resend send failed:", resJson);
      return json(
        { error: resJson?.message || "Failed to send invitation email" },
        502,
      );
    }

    return json({ success: true, email_id: resJson?.id ?? null });
  } catch (err) {
    console.error("send-client-invite error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
