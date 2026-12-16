import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  actualFeeMajor,
  handleOptions,
  invoiceNumber,
  json,
  nextBillingDate,
  paystackFetch,
  paystackSecret,
  PaystackTransportError,
  placeholderSplits,
  serviceClient,
  timingSafeEqual,
} from "../_shared/paystack.ts";

/**
 * Recurring billing: charge stored authorizations for clients due today.
 *
 * Caller authentication, fail closed: this endpoint moves real money, so
 * it must not be invocable by anyone holding the public anon key. Set
 * CRON_SECRET in the edge function secrets and send it as the
 * x-cron-secret header from the scheduler. Without it, refuse.
 *
 * Money rules:
 * - No usable Paystack secret => nobody is charged and nothing is
 *   recorded. Never fabricate a charge.
 * - Escrow-enabled projects are skipped: their clients pay per milestone,
 *   a recurring mandate must not pull project-amount charges past escrow.
 * - Each charge carries metadata { client_id, project_id,
 *   kind: 'CLIENT_PAYMENT' } so the webhook can bind it, and a
 *   deterministic reference per client + billing period
 *   (REC_<client_id>_<next_billing_date date>). If a run dies after
 *   Paystack took the money, the next run reuses the same reference and
 *   Paystack rejects the duplicate instead of double-charging; the
 *   webhook records the original charge.
 * - The recorded fee is Paystack's actual data.fees. If Paystack does
 *   not report it, the payment is NOT recorded with an estimated fee;
 *   the client is marked for retry (billing date not advanced) and the
 *   webhook / next run reconciles by reference.
 * - Plan expiry is handled server-side (migration 00006); this cron does
 *   not downgrade plans itself.
 */
serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const cronSecret = Deno.env.get("CRON_SECRET");
    const provided = req.headers.get("x-cron-secret") ?? "";
    if (!cronSecret || !timingSafeEqual(provided, cronSecret)) {
      return json({ error: "Unauthorized" }, 401);
    }

    const admin = serviceClient();
    if (!admin) {
      return json({ error: "Missing Supabase config" }, 500);
    }
    const hasPaystackKey = paystackSecret() !== null;

    // Active clients due for billing with a stored authorization.
    const { data: dueClients, error: cErr } = await admin
      .from("clients")
      .select("*, project:projects(*)")
      .eq("status", "ACTIVE")
      .lte("next_billing_date", new Date().toISOString())
      .not("paystack_auth_code", "is", null);
    if (cErr) throw cErr;

    const results: any[] = [];

    for (const client of dueClients || []) {
      if (!client.project || !client.paystack_auth_code) continue;
      const project = client.project;

      if (project.escrow_enabled === true) {
        results.push({ clientId: client.id, status: "skipped_escrow" });
        continue;
      }
      if (!hasPaystackKey) {
        // Never fabricate a charge: recording a payment here without
        // moving money would invent revenue and credit the developer
        // for nothing. Skip and report, so a misconfigured deploy is
        // visible instead of silently minting fake payments.
        results.push({ clientId: client.id, status: "skipped_no_key" });
        continue;
      }

      const grossAmount = Number(project.amount);
      if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
        results.push({ clientId: client.id, status: "skipped_invalid_amount" });
        continue;
      }
      const period = String(client.next_billing_date ?? new Date().toISOString())
        .slice(0, 10);
      const reference = `REC_${client.id}_${period}`;

      let chargeData: any = null;
      let chargeRejected = false;
      try {
        const { body: resBody } = await paystackFetch(
          "/transaction/charge_authorization",
          {
            method: "POST",
            body: {
              authorization_code: client.paystack_auth_code,
              email: client.email,
              amount: Math.round(grossAmount * 100),
              currency: project.currency || "GHS",
              reference,
              metadata: {
                client_id: client.id,
                project_id: project.id,
                kind: "CLIENT_PAYMENT",
              },
            },
          },
        );
        if (resBody?.status === true && resBody?.data?.status === "success") {
          chargeData = resBody.data;
        } else {
          chargeRejected = true;
          console.error(
            `Recurring charge rejected for client ${client.id}:`,
            resBody?.message,
            resBody?.data?.status,
          );
        }
      } catch (err) {
        if (err instanceof PaystackTransportError) {
          // Unknown outcome: money may have moved. Do not count this as
          // a decline and do not advance anything — the deterministic
          // reference makes the next run safe, and the webhook records
          // the charge if it succeeded.
          console.error(`Recurring charge outcome unknown for client ${client.id}:`, err.message);
          results.push({ clientId: client.id, status: "charge_unknown", reference });
          continue;
        }
        throw err;
      }

      if (chargeRejected) {
        const newRetries = (client.retry_count || 0) + 1;
        const newStatus = newRetries >= 3 ? "OVERDUE" : "ACTIVE";
        await admin
          .from("clients")
          .update({ retry_count: newRetries, status: newStatus })
          .eq("id", client.id);
        results.push({
          clientId: client.id,
          status: "failed",
          retries: newRetries,
          accountStatus: newStatus,
        });
        continue;
      }

      // Charge succeeded at Paystack. Record only with the actual fee.
      const paystackFee = actualFeeMajor(chargeData);
      if (paystackFee === null) {
        console.error(
          `Paystack did not report fees for recurring charge ${reference}; not recording`,
        );
        // Mark for retry without advancing the billing date and without
        // pushing the client OVERDUE — they did pay. The same reference
        // is reused next run (Paystack dedupes) and the webhook, which
        // receives data.fees, records the payment.
        await admin
          .from("clients")
          .update({ retry_count: (client.retry_count || 0) + 1 })
          .eq("id", client.id);
        results.push({ clientId: client.id, status: "charged_fees_missing", reference });
        continue;
      }

      const { data: dev } = await admin
        .from("developers")
        .select("commission_rate")
        .eq("id", project.developer_id)
        .maybeSingle();
      // Splits recomputed server-side by the RPC; placeholders keep the
      // legacy argument shape valid.
      const splits = placeholderSplits(
        grossAmount,
        paystackFee,
        Number(dev?.commission_rate ?? 3.0),
      );

      const { error: rpcError } = await admin.rpc("record_successful_payment", {
        p_client_id: client.id,
        p_paystack_ref: chargeData.reference || reference,
        p_gross_amount: grossAmount,
        p_paystack_fee: paystackFee,
        p_platform_fee: splits.platformFee,
        p_developer_amount: splits.developerAmount,
        p_currency: project.currency || "GHS",
        p_invoice_number: invoiceNumber(),
        p_paystack_customer_code: client.paystack_customer_code,
        p_subscription_code: client.subscription_code,
        p_next_billing_date: nextBillingDate(project.billing_cycle),
      });
      if (rpcError) {
        // Money moved but recording failed; webhook reconciles by
        // metadata binding. Do not count as a decline.
        console.error(`record_successful_payment failed for client ${client.id}:`, rpcError);
        results.push({ clientId: client.id, status: "record_failed", reference });
        continue;
      }

      results.push({ clientId: client.id, status: "charged", reference });
    }

    return json({ processed: results.length, results });
  } catch (err: any) {
    console.error("recurring-billing-cron error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
