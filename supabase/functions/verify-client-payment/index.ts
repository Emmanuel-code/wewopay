import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  actualFeeMajor,
  handleOptions,
  invoiceNumber,
  json,
  nextBillingDate,
  parseMetadata,
  paystackSecret,
  PaystackTransportError,
  placeholderSplits,
  serviceClient,
  verifyPaystackTransaction,
} from "../_shared/paystack.ts";

/**
 * Verify a client payment server-side and record it.
 *
 * The public checkout page runs as anon, and the money RPCs are
 * service_role only (migration 00004 / 00006), so the checkout callback
 * cannot record payments directly. Instead this function verifies the
 * Paystack reference against Paystack's API with the secret key and only
 * records when EVERY binding holds:
 *   - transaction status is success at Paystack
 *   - tx.metadata.client_id === body client_id (required, no fallback)
 *   - milestone payments: tx.metadata.milestone_id === body milestone_id,
 *     amount/currency equal the milestone's
 *   - project payments: amount/currency equal the project's, and the
 *     project is not escrow_enabled (escrow projects must pay via a
 *     milestone so funds are held, not released straight to the balance)
 *   - customer email equals the client's email
 *   - Paystack reported its actual fee (tx.fees) — never estimated
 * The RPCs are idempotent on paystack_ref, so duplicate callbacks and the
 * webhook racing this function cannot double-credit.
 *
 * Body: { reference, client_id, milestone_id? }
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, PAYSTACK_SECRET_KEY
 * (the secret's mode must match the transaction: test secret verifies
 * test transactions, live secret verifies live ones).
 */
serve(async (req) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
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
    const clientId = typeof body?.client_id === "string" ? body.client_id.trim() : "";
    const milestoneId =
      typeof body?.milestone_id === "string" && body.milestone_id.trim()
        ? body.milestone_id.trim()
        : null;
    if (!reference || !clientId) {
      return json({ error: "reference and client_id are required" }, 400);
    }

    // Load client + project (service role bypasses RLS).
    const { data: client, error: clientErr } = await admin
      .from("clients")
      .select("*, project:projects(*)")
      .eq("id", clientId)
      .maybeSingle();
    if (clientErr || !client || !client.project) {
      return json({ error: "Client not found" }, 404);
    }
    const project = client.project;

    // Milestone payments bind to the milestone; project payments must not
    // be used to bypass escrow on escrow-enabled projects.
    let milestone: any = null;
    if (milestoneId) {
      const { data: m } = await admin
        .from("milestones")
        .select("*")
        .eq("id", milestoneId)
        .maybeSingle();
      if (!m || m.client_id !== client.id || m.project_id !== project.id) {
        return json({ error: "Milestone not found" }, 404);
      }
      milestone = m;
    } else if (project.escrow_enabled === true) {
      return json(
        { error: "This project uses milestone escrow; milestone_id is required" },
        400,
      );
    }

    // 1. Verify the transaction with Paystack itself.
    let tx: any;
    try {
      const verified = await verifyPaystackTransaction(reference);
      tx = verified.tx;
      if (!tx || tx.status !== "success") {
        console.error("Paystack verification failed for", reference, verified.message);
        return json({ error: "Payment could not be verified with Paystack" }, 402);
      }
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        console.error("Paystack verify transport error for", reference, err.message);
        return json({ error: "Could not reach Paystack to verify payment" }, 502);
      }
      throw err;
    }

    // 2. Metadata binding: the transaction must have been created for this
    //    exact client (and milestone). Absent or mismatched => reject.
    const metadata = parseMetadata(tx.metadata);
    if (String(metadata.client_id ?? "") !== client.id) {
      console.error("Metadata client_id binding failed for", reference);
      return json({ error: "Payment does not belong to this client" }, 402);
    }
    if (milestone) {
      if (String(metadata.milestone_id ?? "") !== milestone.id) {
        console.error("Metadata milestone_id binding failed for", reference);
        return json({ error: "Payment does not belong to this milestone" }, 402);
      }
    } else if (metadata.milestone_id || metadata.kind === "PLAN_UPGRADE") {
      // A milestone / plan transaction must never be recorded as a plain
      // project payment (that would release escrowed funds early).
      console.error("Transaction kind mismatch for project payment", reference);
      return json({ error: "Payment does not belong to this project" }, 402);
    }

    // 3. Amount and currency must match the milestone / project exactly.
    const expectedAmount = Number(milestone ? milestone.amount : project.amount);
    const expectedCurrency = String(
      milestone ? milestone.currency : project.currency,
    ).toUpperCase();
    const expectedSubunits = Math.round(expectedAmount * 100);
    if (
      Number(tx.amount) !== expectedSubunits ||
      String(tx.currency ?? "").toUpperCase() !== expectedCurrency
    ) {
      console.error(
        "Amount/currency mismatch for",
        reference,
        tx.amount,
        tx.currency,
        "expected",
        expectedSubunits,
        expectedCurrency,
      );
      return json({ error: "Payment amount does not match" }, 402);
    }

    // 4. Customer email must match the client.
    const txEmail = tx.customer?.email ? String(tx.customer.email).toLowerCase() : null;
    if (!txEmail || !client.email || txEmail !== String(client.email).toLowerCase()) {
      console.error("Customer email mismatch for", reference);
      return json({ error: "Payment does not belong to this client" }, 402);
    }

    // 5. Actual Paystack fee only. No fee reported => record nothing.
    const paystackFee = actualFeeMajor(tx);
    if (paystackFee === null) {
      console.error("Paystack did not report fees for", reference);
      return json({ error: "Payment fee unavailable; please retry" }, 502);
    }

    const invNumber = invoiceNumber();
    const customerCode = tx.customer?.customer_code ?? null;

    if (milestone) {
      const { data: rpcResult, error: rpcError } = await admin.rpc(
        "fund_milestone_payment",
        {
          p_milestone_id: milestone.id,
          p_client_id: client.id,
          p_paystack_ref: reference,
          p_gross_amount: expectedAmount,
          p_paystack_fee: paystackFee,
          p_currency: expectedCurrency,
          p_invoice_number: invNumber,
          p_paystack_customer_code: customerCode,
        },
      );
      if (rpcError) {
        console.error("fund_milestone_payment error:", rpcError);
        return json({ error: "Failed to record milestone payment" }, 500);
      }
      return json({
        success: true,
        milestone_id: milestone.id,
        invoice_number: rpcResult?.invoice_number ?? invNumber,
        already_processed: rpcResult?.already_processed ?? false,
      });
    }

    // Project payment. Splits are recomputed server-side by the RPC
    // (migration 00006); placeholder values keep the legacy arg shape.
    const { data: developer } = await admin
      .from("developers")
      .select("commission_rate")
      .eq("id", project.developer_id)
      .maybeSingle();
    const splits = placeholderSplits(
      expectedAmount,
      paystackFee,
      Number(developer?.commission_rate ?? 3.0),
    );

    const { data: rpcResult, error: rpcError } = await admin.rpc(
      "record_successful_payment",
      {
        p_client_id: client.id,
        p_paystack_ref: reference,
        p_gross_amount: expectedAmount,
        p_paystack_fee: paystackFee,
        p_platform_fee: splits.platformFee,
        p_developer_amount: splits.developerAmount,
        p_currency: expectedCurrency,
        p_invoice_number: invNumber,
        p_paystack_customer_code: customerCode,
        p_subscription_code: null,
        p_next_billing_date: nextBillingDate(project.billing_cycle),
      },
    );
    if (rpcError) {
      console.error("record_successful_payment error:", rpcError);
      return json({ error: "Failed to record payment" }, 500);
    }

    // Store the authorization code only for recurring project payments —
    // a one-time or milestone charge must not become a reusable mandate.
    const authCode = tx.authorization?.authorization_code;
    if (authCode && project.billing_cycle && project.billing_cycle !== "ONE_TIME") {
      await admin
        .from("clients")
        .update({ paystack_auth_code: authCode })
        .eq("id", client.id);
    }

    return json({
      success: true,
      invoice_number: rpcResult?.invoice_number ?? invNumber,
      already_processed: rpcResult?.already_processed ?? false,
    });
  } catch (err: any) {
    console.error("verify-client-payment error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
