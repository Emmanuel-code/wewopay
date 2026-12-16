import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { crypto } from "https://deno.land/std@0.168.0/crypto/mod.ts";
import {
  actualFeeMajor,
  handleOptions,
  invoiceNumber,
  json,
  nextBillingDate,
  parseMetadata,
  placeholderSplits,
  planPrice,
  serviceClient,
  timingSafeEqual,
} from "../_shared/paystack.ts";

/**
 * Paystack webhook receiver. HMAC-SHA512 signature is verified against
 * the raw body before anything is trusted.
 *
 * Response-code policy (deliberate — Paystack retries non-2xx):
 *   - 400: malformed payload (unparseable / no event / no reference).
 *   - 401: missing or invalid signature.
 *   - 500: transient failure on our side (RPC error, fee not yet
 *     reported) — Paystack SHOULD retry, the retry can succeed.
 *   - 200 ack with a loud error log: binding failures (unknown client,
 *     metadata mismatch, amount/currency/email mismatch, unknown event).
 *     Retrying can never fix these — the same payload would fail the
 *     same way — so acking avoids retry storms while the log keeps the
 *     failure visible for manual reconciliation. Nothing is recorded
 *     for an unbindable charge.
 *
 * charge.success routing is by metadata.kind:
 *   PLAN_UPGRADE    -> apply_plan_upgrade
 *   MILESTONE_FUNDING (or metadata.milestone_id) -> fund_milestone_payment
 *   otherwise       -> client project payment; metadata.client_id is
 *                      REQUIRED. There is deliberately no email fallback:
 *                      an email match alone must never credit a balance.
 * Fees are always Paystack's actual data.fees; if absent we return 500
 * so Paystack retries rather than estimating the fee.
 *
 * All money RPCs are service_role only (migration 00006) and idempotent,
 * so webhook redelivery and racing verify-* calls cannot double-credit.
 */

function ackIgnored(reason: string, context: Record<string, unknown> = {}): Response {
  console.error("WEBHOOK BINDING FAILURE (acked, nothing recorded):", reason, context);
  return json({ status: "ignored", error: reason }, 200);
}

serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY") ||
      Deno.env.get("PAYSTACK_WEBHOOK_SECRET");
    const admin = serviceClient();

    if (!admin) {
      console.error("FATAL: Supabase service configuration missing");
      return json({ error: "Service unavailable" }, 500);
    }
    if (!paystackSecret || paystackSecret.includes("xxxx")) {
      console.error("FATAL: PAYSTACK_SECRET_KEY is not configured in Edge Function secrets");
      return json({ error: "Webhook secret unconfigured" }, 500);
    }

    const signature = req.headers.get("x-paystack-signature");
    if (!signature) {
      return json({ error: "Missing x-paystack-signature header" }, 401);
    }

    const rawBody = await req.text();

    // HMAC-SHA512 over the raw body, constant-time comparison.
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(paystackSecret),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const signatureBytes = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(rawBody),
    );
    const expectedSignature = Array.from(new Uint8Array(signatureBytes))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (!timingSafeEqual(signature.toLowerCase(), expectedSignature.toLowerCase())) {
      console.error("Paystack webhook signature verification failed");
      return json({ error: "Invalid signature" }, 401);
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json({ error: "Malformed JSON payload" }, 400);
    }
    const event = payload?.event;
    const data = payload?.data;
    if (!event || typeof event !== "string" || !data || typeof data !== "object") {
      return json({ error: "Malformed webhook payload" }, 400);
    }

    // -----------------------------------------------------------------
    // charge.success
    // -----------------------------------------------------------------
    if (event === "charge.success") {
      const reference = data.reference;
      const amountSubunits = Number(data.amount || 0);
      if (!reference || !Number.isFinite(amountSubunits) || amountSubunits <= 0) {
        return json({ error: "Invalid transaction data" }, 400);
      }
      const metadata = parseMetadata(data.metadata);
      const txEmail = data.customer?.email
        ? String(data.customer.email).toLowerCase()
        : null;
      const txCurrency = String(data.currency ?? "").toUpperCase();
      const customerCode = data.customer?.customer_code ?? null;

      // Actual fee only. Checked after binding below via requireFee():
      // an unbindable charge is acked, a bindable charge with no fee
      // reported returns 500 so Paystack retries.
      const fee = actualFeeMajor(data);
      const feeMissing = () => {
        console.error("Paystack did not report fees for", reference, "— asking for retry");
        return json({ error: "Fee not reported; retry" }, 500);
      };

      // --- Plan upgrade -------------------------------------------------
      if (metadata.kind === "PLAN_UPGRADE") {
        const plan = String(metadata.plan ?? "").toUpperCase();
        const developerId = String(metadata.developer_id ?? "");
        if (!developerId || (plan !== "PRO" && plan !== "BUSINESS")) {
          return ackIgnored("PLAN_UPGRADE missing developer_id/plan", { reference });
        }
        const { data: developer } = await admin
          .from("developers")
          .select("id, email")
          .eq("id", developerId)
          .maybeSingle();
        if (!developer) {
          return ackIgnored("PLAN_UPGRADE developer not found", { reference, developerId });
        }
        if (!txEmail || txEmail !== String(developer.email).toLowerCase()) {
          return ackIgnored("PLAN_UPGRADE email mismatch", { reference });
        }
        const price = await planPrice(admin, plan);
        if (txCurrency !== "GHS" || amountSubunits !== Math.round(price * 100)) {
          return ackIgnored("PLAN_UPGRADE amount/currency mismatch", {
            reference,
            amountSubunits,
            txCurrency,
            expected: Math.round(price * 100),
          });
        }
        if (fee === null) return feeMissing();
        const { error: rpcError } = await admin.rpc("apply_plan_upgrade", {
          p_developer_id: developer.id,
          p_plan: plan,
          p_paystack_ref: reference,
          p_gross_amount: price,
          p_paystack_fee: fee,
          p_currency: "GHS",
        });
        if (rpcError) {
          console.error("apply_plan_upgrade RPC error:", rpcError);
          return json({ error: "Internal processing error" }, 500);
        }
        return json({ status: "processed" });
      }

      // --- Milestone funding ---------------------------------------------
      if (metadata.kind === "MILESTONE_FUNDING" || metadata.milestone_id) {
        const milestoneId = String(metadata.milestone_id ?? "");
        const clientId = String(metadata.client_id ?? "");
        if (!milestoneId || !clientId) {
          return ackIgnored("MILESTONE_FUNDING missing milestone_id/client_id", {
            reference,
          });
        }
        const { data: milestone } = await admin
          .from("milestones")
          .select("*")
          .eq("id", milestoneId)
          .maybeSingle();
        if (!milestone || milestone.client_id !== clientId) {
          return ackIgnored("Milestone not found or client mismatch", {
            reference,
            milestoneId,
          });
        }
        const { data: client } = await admin
          .from("clients")
          .select("id, email")
          .eq("id", clientId)
          .maybeSingle();
        if (!client) {
          return ackIgnored("Milestone client not found", { reference, clientId });
        }
        if (!txEmail || txEmail !== String(client.email).toLowerCase()) {
          return ackIgnored("Milestone payment email mismatch", { reference });
        }
        const expectedSubunits = Math.round(Number(milestone.amount) * 100);
        if (
          amountSubunits !== expectedSubunits ||
          txCurrency !== String(milestone.currency).toUpperCase()
        ) {
          return ackIgnored("Milestone amount/currency mismatch", {
            reference,
            amountSubunits,
            txCurrency,
            expectedSubunits,
          });
        }
        if (fee === null) return feeMissing();
        const { error: rpcError } = await admin.rpc("fund_milestone_payment", {
          p_milestone_id: milestone.id,
          p_client_id: client.id,
          p_paystack_ref: reference,
          p_gross_amount: Number(milestone.amount),
          p_paystack_fee: fee,
          p_currency: String(milestone.currency).toUpperCase(),
          p_invoice_number: invoiceNumber(),
          p_paystack_customer_code: customerCode,
        });
        if (rpcError) {
          console.error("fund_milestone_payment RPC error:", rpcError);
          return json({ error: "Internal processing error" }, 500);
        }
        return json({ status: "processed" });
      }

      // --- Client project payment -----------------------------------------
      if (metadata.kind && metadata.kind !== "CLIENT_PAYMENT") {
        return ackIgnored(`Unknown charge kind ${metadata.kind}`, { reference });
      }
      const clientId = String(metadata.client_id ?? "");
      if (!clientId) {
        // No email fallback: without metadata binding we cannot prove
        // which client this charge belongs to.
        return ackIgnored("Client payment missing metadata.client_id", { reference });
      }
      const { data: client } = await admin
        .from("clients")
        .select("*, project:projects(*)")
        .eq("id", clientId)
        .maybeSingle();
      if (!client || !client.project) {
        return ackIgnored("Client payment client/project not found", {
          reference,
          clientId,
        });
      }
      const project = client.project;
      if (project.escrow_enabled === true) {
        return ackIgnored("Escrow project paid without milestone", {
          reference,
          clientId,
        });
      }
      if (!txEmail || txEmail !== String(client.email).toLowerCase()) {
        return ackIgnored("Client payment email mismatch", { reference, clientId });
      }
      const expectedSubunits = Math.round(Number(project.amount) * 100);
      if (
        amountSubunits !== expectedSubunits ||
        txCurrency !== String(project.currency).toUpperCase()
      ) {
        return ackIgnored("Client payment amount/currency mismatch", {
          reference,
          amountSubunits,
          txCurrency,
          expectedSubunits,
        });
      }
      if (fee === null) return feeMissing();

      const { data: developer } = await admin
        .from("developers")
        .select("commission_rate")
        .eq("id", project.developer_id)
        .maybeSingle();
      // Splits recomputed server-side by the RPC; placeholders keep the
      // legacy argument shape valid.
      const splits = placeholderSplits(
        Number(project.amount),
        fee,
        Number(developer?.commission_rate ?? 3.0),
      );
      const { error: rpcError } = await admin.rpc("record_successful_payment", {
        p_client_id: client.id,
        p_paystack_ref: reference,
        p_gross_amount: Number(project.amount),
        p_paystack_fee: fee,
        p_platform_fee: splits.platformFee,
        p_developer_amount: splits.developerAmount,
        p_currency: String(project.currency).toUpperCase(),
        p_invoice_number: invoiceNumber(),
        p_paystack_customer_code: customerCode,
        p_subscription_code: null,
        p_next_billing_date: nextBillingDate(project.billing_cycle),
      });
      if (rpcError) {
        console.error("record_successful_payment RPC error:", rpcError);
        return json({ error: "Internal processing error" }, 500);
      }

      // Authorization code only for recurring project payments.
      const authCode = data.authorization?.authorization_code;
      if (authCode && project.billing_cycle && project.billing_cycle !== "ONE_TIME") {
        await admin
          .from("clients")
          .update({ paystack_auth_code: authCode })
          .eq("id", client.id);
      }
      return json({ status: "processed" });
    }

    // -----------------------------------------------------------------
    // Refunds and disputes
    // -----------------------------------------------------------------
    if (event === "refund.processed") {
      const reference = data.transaction_reference || data.transaction?.reference;
      if (!reference) {
        return ackIgnored("refund.processed missing transaction reference");
      }
      const { error: rpcError } = await admin.rpc("handle_payment_refund", {
        p_paystack_ref: reference,
        p_reason: data.reason ?? null,
      });
      if (rpcError) {
        console.error("handle_payment_refund RPC error:", rpcError);
        return json({ error: "Internal processing error" }, 500);
      }
      return json({ status: "processed" });
    }

    if (event === "charge.dispute.create" || event === "charge.dispute.resolve") {
      const reference =
        data.transaction?.reference || data.transaction_reference || data.reference;
      if (!reference) {
        return ackIgnored(`${event} missing transaction reference`);
      }
      let phase: string;
      if (event === "charge.dispute.create") {
        phase = "CREATED";
      } else if (String(data.status ?? "").toLowerCase() === "won") {
        phase = "RESOLVED_WON";
      } else if (String(data.status ?? "").toLowerCase() === "lost") {
        phase = "RESOLVED_LOST";
      } else {
        return ackIgnored("charge.dispute.resolve with unknown status", {
          reference,
          status: data.status,
        });
      }
      const { error: rpcError } = await admin.rpc("handle_payment_dispute", {
        p_paystack_ref: reference,
        p_phase: phase,
      });
      if (rpcError) {
        console.error("handle_payment_dispute RPC error:", rpcError);
        return json({ error: "Internal processing error" }, 500);
      }
      return json({ status: "processed" });
    }

    // -----------------------------------------------------------------
    // Transfer settlement (payouts reserved by disburse-payout carry the
    // idempotency key as payouts.reference = Paystack transfer reference)
    // -----------------------------------------------------------------
    if (
      event === "transfer.success" ||
      event === "transfer.failed" ||
      event === "transfer.reversed"
    ) {
      const reference = data.reference;
      if (!reference) {
        return ackIgnored(`${event} missing transfer reference`);
      }
      const { data: payout } = await admin
        .from("payouts")
        .select("id, status")
        .eq("reference", reference)
        .maybeSingle();
      if (!payout) {
        return ackIgnored(`${event} for unknown payout reference`, { reference });
      }
      const outcome = event === "transfer.success" ? "SUCCESS" : "FAILED";
      const { error: rpcError } = await admin.rpc("settle_payout", {
        p_payout_id: payout.id,
        p_outcome: outcome,
        p_transfer_code: data.transfer_code ?? null,
        p_transfer_id:
          data.id !== undefined && data.id !== null ? String(data.id) : null,
        p_failure_reason:
          outcome === "FAILED"
            ? data.failure_reason || data.gateway_response || event
            : null,
      });
      if (rpcError) {
        console.error("settle_payout RPC error:", rpcError);
        return json({ error: "Internal processing error" }, 500);
      }
      return json({ status: "processed" });
    }

    // Unknown / unhandled events are acked so Paystack stops retrying.
    console.log("Ignoring unhandled Paystack event:", event);
    return json({ status: "ignored" });
  } catch (err: any) {
    console.error("Webhook processing error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
