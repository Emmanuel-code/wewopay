import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  handleOptions,
  json,
  paystackFetch,
  paystackSecret,
  PaystackTransportError,
  requireUser,
  serviceClient,
} from "../_shared/paystack.ts";

/**
 * Refund a funded milestone in full via Paystack (admin only).
 *
 * Flow:
 *   1. Load the milestone and its funded payment.
 *   2. Already REFUNDED => idempotent success, no second refund.
 *   3. POST /refund { transaction: payment.paystack_ref } (full amount).
 *   4. Only on Paystack success, mark_milestone_refunded (migration
 *      00006) reverses the ledger / escrow state.
 * On any Paystack failure nothing in the database is changed, so the
 * admin can investigate and retry. Fail closed without a Paystack key.
 *
 * Body: { milestone_id }
 */
serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;
    if (!auth.isAdmin) {
      return json({ error: "Forbidden: Admin only" }, 403);
    }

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
    const milestoneId =
      typeof body?.milestone_id === "string" ? body.milestone_id.trim() : "";
    if (!milestoneId) {
      return json({ error: "milestone_id is required" }, 400);
    }

    const { data: milestone, error: milestoneErr } = await admin
      .from("milestones")
      .select("*")
      .eq("id", milestoneId)
      .maybeSingle();
    if (milestoneErr || !milestone) {
      return json({ error: "Milestone not found" }, 404);
    }

    if (String(milestone.status ?? "").toUpperCase() === "REFUNDED") {
      return json({
        success: true,
        milestone_id: milestone.id,
        status: "REFUNDED",
        already_refunded: true,
      });
    }

    if (!milestone.funded_payment_id) {
      return json({ error: "Milestone has no funded payment to refund" }, 400);
    }
    const { data: payment } = await admin
      .from("payments")
      .select("id, paystack_ref, gross_amount, currency, status")
      .eq("id", milestone.funded_payment_id)
      .maybeSingle();
    if (!payment?.paystack_ref) {
      return json({ error: "Funded payment not found for this milestone" }, 404);
    }

    if (!paystackSecret()) {
      console.error("FATAL: PAYSTACK_SECRET_KEY missing or placeholder");
      return json({ error: "Refunds are not configured" }, 503);
    }

    let refundBody: any;
    try {
      const { body: resBody } = await paystackFetch("/refund", {
        method: "POST",
        body: { transaction: payment.paystack_ref },
      });
      refundBody = resBody;
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        // Unknown whether the refund was created; change nothing so an
        // admin can check Paystack before retrying.
        console.error("Refund outcome unknown for milestone", milestone.id, err.message);
        return json(
          { success: false, error: "Could not reach Paystack; refund outcome unknown" },
          502,
        );
      }
      throw err;
    }

    if (refundBody?.status !== true) {
      console.error(
        "Paystack refund rejected for milestone",
        milestone.id,
        refundBody?.message,
      );
      return json(
        { success: false, error: refundBody?.message || "Paystack refund failed" },
        502,
      );
    }

    const { error: rpcError } = await admin.rpc("mark_milestone_refunded", {
      p_milestone_id: milestone.id,
    });
    if (rpcError) {
      // Refund exists at Paystack but the ledger was not reversed.
      // Loud log + error: retrying this endpoint would attempt a second
      // Paystack refund, so this needs manual reconciliation.
      console.error(
        "CRITICAL: Paystack refund succeeded but mark_milestone_refunded failed for milestone",
        milestone.id,
        rpcError,
      );
      return json(
        {
          success: false,
          error:
            "Refund issued at Paystack but recording it failed; manual reconciliation required",
        },
        500,
      );
    }

    return json({
      success: true,
      milestone_id: milestone.id,
      status: "REFUNDED",
      already_refunded: false,
      refund_id: refundBody?.data?.id ?? null,
    });
  } catch (err: any) {
    console.error("refund-milestone error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
