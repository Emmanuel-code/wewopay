import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  actualFeeMajor,
  developerForUser,
  handleOptions,
  json,
  parseMetadata,
  paystackSecret,
  PaystackTransportError,
  planPrice,
  requireUser,
  serviceClient,
  verifyPaystackTransaction,
} from "../_shared/paystack.ts";

/**
 * Verify a developer plan-upgrade payment and apply the upgrade.
 *
 * The developer is taken from the caller's own profile (never from the
 * body), and the Paystack transaction must be bound to that developer:
 * metadata.kind = 'PLAN_UPGRADE', metadata.developer_id = developer id,
 * metadata.plan = requested plan, customer email = developer email,
 * currency GHS, amount = the plan price from admin_settings
 * (PRO_PLAN_PRICE / BUSINESS_PLAN_PRICE, fallback 99 / 299).
 * The fee recorded is Paystack's actual tx.fees. apply_plan_upgrade
 * (migration 00006, service_role only) performs the upgrade + expiry
 * extension atomically and idempotently on the Paystack reference.
 *
 * Body: { reference, plan }  — plan: 'PRO' | 'BUSINESS'
 */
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
    if (!paystackSecret()) {
      console.error("FATAL: PAYSTACK_SECRET_KEY missing or placeholder");
      return json({ error: "Payment verification is not configured" }, 503);
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const reference = typeof body?.reference === "string" ? body.reference.trim() : "";
    const plan = typeof body?.plan === "string" ? body.plan.trim().toUpperCase() : "";
    if (!reference || (plan !== "PRO" && plan !== "BUSINESS")) {
      return json({ error: "reference and plan (PRO or BUSINESS) are required" }, 400);
    }

    const developer = await developerForUser(admin, auth.user.id);
    if (!developer) {
      return json({ error: "Developer profile not found" }, 404);
    }

    let tx: any;
    try {
      const verified = await verifyPaystackTransaction(reference);
      tx = verified.tx;
      if (!tx || tx.status !== "success") {
        console.error("Plan payment verification failed for", reference, verified.message);
        return json({ error: "Payment could not be verified with Paystack" }, 402);
      }
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        console.error("Paystack verify transport error for", reference, err.message);
        return json({ error: "Could not reach Paystack to verify payment" }, 502);
      }
      throw err;
    }

    // Metadata binding to this developer + plan.
    const metadata = parseMetadata(tx.metadata);
    if (
      metadata.kind !== "PLAN_UPGRADE" ||
      String(metadata.developer_id ?? "") !== developer.id ||
      String(metadata.plan ?? "").toUpperCase() !== plan
    ) {
      console.error("Plan payment metadata binding failed for", reference);
      return json({ error: "Payment does not belong to this plan upgrade" }, 402);
    }

    const txEmail = tx.customer?.email ? String(tx.customer.email).toLowerCase() : null;
    if (!txEmail || txEmail !== String(developer.email).toLowerCase()) {
      console.error("Plan payment email mismatch for", reference);
      return json({ error: "Payment does not belong to this account" }, 402);
    }

    const price = await planPrice(admin, plan);
    if (
      String(tx.currency ?? "").toUpperCase() !== "GHS" ||
      Number(tx.amount) !== Math.round(price * 100)
    ) {
      console.error(
        "Plan payment amount/currency mismatch for",
        reference,
        tx.amount,
        tx.currency,
        "expected",
        Math.round(price * 100),
        "GHS",
      );
      return json({ error: "Payment amount does not match the plan price" }, 402);
    }

    const paystackFee = actualFeeMajor(tx);
    if (paystackFee === null) {
      console.error("Paystack did not report fees for", reference);
      return json({ error: "Payment fee unavailable; please retry" }, 502);
    }

    const { data: rpcResult, error: rpcError } = await admin.rpc("apply_plan_upgrade", {
      p_developer_id: developer.id,
      p_plan: plan,
      p_paystack_ref: reference,
      p_gross_amount: price,
      p_paystack_fee: paystackFee,
      p_currency: "GHS",
    });
    if (rpcError) {
      console.error("apply_plan_upgrade error:", rpcError);
      return json({ error: "Failed to apply plan upgrade" }, 500);
    }

    // Re-read so the response carries the authoritative plan + expiry.
    const { data: updated } = await admin
      .from("developers")
      .select("plan, plan_expires_at")
      .eq("id", developer.id)
      .maybeSingle();

    return json({
      success: true,
      plan: updated?.plan ?? plan,
      plan_expires_at: updated?.plan_expires_at ?? rpcResult?.plan_expires_at ?? null,
      already_processed: rpcResult?.already_processed ?? false,
    });
  } catch (err: any) {
    console.error("verify-plan-payment error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
