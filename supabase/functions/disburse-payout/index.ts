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
 * Disburse a developer's available balance via Paystack Transfer.
 *
 * Safety model (migration 00006):
 *   1. reserve_payout atomically moves available -> reserved and creates
 *      the payout row, keyed by the caller's idempotency_key. Amount and
 *      currency come from the reservation, never from the client.
 *   2. Only then is the Paystack transfer attempted, with
 *      reference = idempotency_key so Paystack itself dedupes retries.
 *   3. settle_payout records the outcome: SUCCESS keeps the money out,
 *      FAILED re-credits the developer, PROCESSING leaves it reserved
 *      until the transfer webhook settles it.
 *
 * A retry with the same idempotency_key whose payout is already terminal
 * (SUCCESS/FAILED/REVERSED) or PROCESSING returns that status without
 * attempting a second transfer. (A payout still in its initial reserved
 * state — PENDING/RESERVED — means the first attempt died before reaching
 * Paystack, so the retry proceeds with the transfer.)
 *
 * Fail closed: with no usable Paystack secret the reservation is settled
 * FAILED (re-crediting the developer) and 503 is returned. There is no
 * mock payout path — a payout is only SUCCESS when Paystack says so.
 *
 * Body: { developerId, currency? = 'GHS', idempotency_key } (required)
 * Caller must be the developer themselves or an admin.
 */

const TERMINAL_OR_PROCESSING = new Set([
  "SUCCESS",
  "COMPLETED",
  "FAILED",
  "REVERSED",
  "PROCESSING",
]);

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
    const developerId =
      typeof body?.developerId === "string"
        ? body.developerId.trim()
        : typeof body?.developer_id === "string"
        ? body.developer_id.trim()
        : "";
    const currency =
      typeof body?.currency === "string" && body.currency.trim()
        ? body.currency.trim().toUpperCase()
        : "GHS";
    const idempotencyKey =
      typeof body?.idempotency_key === "string" ? body.idempotency_key.trim() : "";
    if (!developerId) {
      return json({ error: "Valid developerId is required" }, 400);
    }
    if (!/^[A-Z]{3}$/.test(currency)) {
      return json({ error: "Valid currency is required" }, 400);
    }
    // The key doubles as the Paystack transfer reference, so it must be a
    // reference Paystack will accept; reject before reserving anything.
    if (!/^[A-Za-z0-9._=-]{1,100}$/.test(idempotencyKey)) {
      return json({ error: "A valid idempotency_key is required" }, 400);
    }

    const { data: dev, error: devErr } = await admin
      .from("developers")
      .select("*")
      .eq("id", developerId)
      .maybeSingle();
    if (devErr || !dev) {
      return json({ error: "Developer not found" }, 404);
    }
    if (!auth.isAdmin && dev.profile_id !== auth.user.id) {
      return json(
        { error: "Forbidden: You can only withdraw your own developer balance" },
        403,
      );
    }
    if (!dev.bank_verified || !dev.paystack_recipient_code) {
      return json({ error: "Developer bank recipient code is not verified" }, 400);
    }

    // 1. Reserve first (atomic). From here on, amount/currency are the
    //    reservation's, whatever the client asked for.
    const { data: reservation, error: reserveErr } = await admin.rpc("reserve_payout", {
      p_developer_id: dev.id,
      p_currency: currency,
      p_idempotency_key: idempotencyKey,
    });
    if (reserveErr) {
      console.error("reserve_payout error:", reserveErr);
      if (/insufficient|no available .* balance|zero balance/i.test(reserveErr.message ?? "")) {
        return json({ error: "Insufficient available balance" }, 400);
      }
      if (/unsupported currency/i.test(reserveErr.message ?? "")) {
        return json({ error: "Unsupported currency" }, 400);
      }
      return json({ error: "Failed to reserve payout" }, 500);
    }
    const payoutId = reservation?.payout_id;
    const amount = Number(reservation?.amount);
    const payoutCurrency = String(reservation?.currency ?? currency).toUpperCase();
    const reservationStatus = String(reservation?.status ?? "").toUpperCase();
    if (!payoutId || !Number.isFinite(amount) || amount <= 0) {
      console.error("reserve_payout returned an invalid reservation:", reservation);
      return json({ error: "Failed to reserve payout" }, 500);
    }

    const settle = async (
      outcome: string,
      transferCode: string | null,
      transferId: string | null,
      failureReason: string | null,
    ): Promise<boolean> => {
      const { error } = await admin.rpc("settle_payout", {
        p_payout_id: payoutId,
        p_outcome: outcome,
        p_transfer_code: transferCode,
        p_transfer_id: transferId,
        p_failure_reason: failureReason,
      });
      if (error) {
        // Loud: money state at Paystack and in the DB may now disagree
        // until the transfer webhook settles by reference.
        console.error(`settle_payout(${outcome}) failed for payout ${payoutId}:`, error);
        return false;
      }
      return true;
    };

    // Idempotent replay: this key already produced a payout that is done
    // or in flight. Return its status; never transfer twice.
    if (reservation?.already_existed && TERMINAL_OR_PROCESSING.has(reservationStatus)) {
      return json({
        success: reservationStatus !== "FAILED" && reservationStatus !== "REVERSED",
        status: reservationStatus,
        payout_id: payoutId,
        amount,
        currency: payoutCurrency,
        already_existed: true,
      });
    }

    // 2. No Paystack key: settle FAILED so the reservation is re-credited,
    //    and say so. Never record a mock success.
    if (!paystackSecret()) {
      console.error("FATAL: PAYSTACK_SECRET_KEY missing or placeholder; failing payout", payoutId);
      await settle("FAILED", null, null, "Paystack is not configured");
      return json(
        {
          success: false,
          status: "FAILED",
          payout_id: payoutId,
          error: "Payouts are not configured",
        },
        503,
      );
    }

    // 3. Attempt the transfer.
    let transferBody: any;
    try {
      const { body: resBody } = await paystackFetch("/transfer", {
        method: "POST",
        body: {
          source: "balance",
          amount: Math.round(amount * 100),
          recipient: dev.paystack_recipient_code,
          currency: payoutCurrency,
          reference: idempotencyKey,
          reason: `wewopay Developer Payout - ${dev.name}`,
        },
      });
      transferBody = resBody;
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        // Unknown outcome: the transfer may or may not exist at Paystack.
        // Leave the payout PROCESSING (funds stay reserved) — the transfer
        // webhook settles it by reference. Do NOT settle FAILED here:
        // re-crediting could pay the developer twice.
        console.error("Transfer outcome unknown for payout", payoutId, err.message);
        await settle("PROCESSING", null, null, "Transfer outcome unknown");
        return json(
          {
            success: false,
            status: "PROCESSING",
            payout_id: payoutId,
            amount,
            currency: payoutCurrency,
            error:
              "transfer outcome unknown; payout left PROCESSING for webhook settlement — do not retry with a new idempotency_key",
          },
          502,
        );
      }
      throw err;
    }

    const data = transferBody?.data ?? {};
    const transferCode = data.transfer_code ?? null;
    const transferId = data.id !== undefined && data.id !== null ? String(data.id) : null;
    const transferStatus = String(data.status ?? "").toLowerCase();

    if (transferBody?.status === true && transferStatus === "success") {
      await settle("SUCCESS", transferCode, transferId, null);
      return json({
        success: true,
        status: "SUCCESS",
        payout_id: payoutId,
        transferCode,
        transferId,
        amount,
        currency: payoutCurrency,
      });
    }

    if (
      transferBody?.status === true &&
      (transferStatus === "pending" || transferStatus === "otp" ||
        transferStatus === "processing")
    ) {
      // Accepted by Paystack but not final (e.g. OTP approval pending).
      // Funds stay reserved; the transfer webhook settles the outcome.
      await settle("PROCESSING", transferCode, transferId, null);
      return json(
        {
          success: true,
          status: "PROCESSING",
          payout_id: payoutId,
          transferCode,
          transferId,
          amount,
          currency: payoutCurrency,
        },
        202,
      );
    }

    if (
      transferBody?.status === false ||
      transferStatus === "failed" ||
      transferStatus === "reversed"
    ) {
      const reason = transferBody?.message || `Transfer ${transferStatus || "rejected"}`;
      console.error("Paystack transfer failed for payout", payoutId, reason);
      await settle("FAILED", transferCode, transferId, reason);
      return json(
        {
          success: false,
          status: "FAILED",
          payout_id: payoutId,
          amount,
          currency: payoutCurrency,
          error: reason,
        },
        502,
      );
    }

    // Unrecognised Paystack status: treat as in-flight rather than
    // re-crediting funds that may still move. Webhook settles it.
    console.error(
      "Unrecognised transfer status for payout",
      payoutId,
      transferBody?.status,
      transferStatus,
    );
    await settle("PROCESSING", transferCode, transferId, null);
    return json(
      {
        success: true,
        status: "PROCESSING",
        payout_id: payoutId,
        transferCode,
        transferId,
        amount,
        currency: payoutCurrency,
      },
      202,
    );
  } catch (err: any) {
    console.error("disburse-payout error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
