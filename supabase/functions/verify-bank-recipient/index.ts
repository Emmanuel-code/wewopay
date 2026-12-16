import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  developerForUser,
  handleOptions,
  json,
  paystackFetch,
  paystackSecret,
  PaystackTransportError,
  requireUser,
  serviceClient,
} from "../_shared/paystack.ts";

/**
 * Verify a developer's payout account and register it as a Paystack
 * transfer recipient.
 *
 * Flow (all-or-nothing — bank fields are only written after BOTH steps
 * succeed at Paystack):
 *   1. GET  /bank/resolve          -> resolved account_name
 *   2. POST /transferrecipient     -> recipient_code
 *      (type mobile_money for MTN/VOD/ATL, ghipss for bank accounts)
 *   3. Service-role update of the developer's bank fields with
 *      bank_verified = true and the real paystack_recipient_code.
 *
 * Fail closed: without a usable PAYSTACK_SECRET_KEY this returns 503.
 * Recipient codes are never fabricated and there is no sandbox fallback —
 * a fake recipient code would make payouts look verified while no real
 * recipient exists at Paystack.
 *
 * Body: { bank_code, bank_name, account_number, currency? = 'GHS' }
 * The developer is taken from the caller's profile, never from the body.
 */
const MOBILE_MONEY_CODES = new Set(["MTN", "VOD", "ATL"]);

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
      return json({ error: "Bank verification is not configured" }, 503);
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const bankCode = typeof body?.bank_code === "string" ? body.bank_code.trim() : "";
    const bankName = typeof body?.bank_name === "string" ? body.bank_name.trim() : "";
    const accountNumber =
      typeof body?.account_number === "string" ? body.account_number.trim() : "";
    const currency =
      typeof body?.currency === "string" && body.currency.trim()
        ? body.currency.trim().toUpperCase()
        : "GHS";
    if (
      !bankCode ||
      !bankName ||
      !/^[0-9A-Za-z-]{5,30}$/.test(accountNumber) ||
      !/^[A-Z]{3}$/.test(currency)
    ) {
      return json(
        { error: "bank_code, bank_name and a valid account_number are required" },
        400,
      );
    }

    const developer = await developerForUser(admin, auth.user.id);
    if (!developer) {
      return json({ error: "Developer profile not found" }, 404);
    }

    // 1. Resolve the account name at Paystack.
    let accountName: string;
    try {
      const { body: resolveBody } = await paystackFetch(
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${
          encodeURIComponent(bankCode)
        }`,
      );
      accountName = resolveBody?.data?.account_name ?? "";
      if (resolveBody?.status !== true || !accountName) {
        return json(
          { error: resolveBody?.message || "Could not resolve this account" },
          400,
        );
      }
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        console.error("Bank resolve transport error:", err.message);
        return json({ error: "Could not reach Paystack to resolve account" }, 502);
      }
      throw err;
    }

    // 2. Create the transfer recipient with the resolved name.
    const recipientType = MOBILE_MONEY_CODES.has(bankCode.toUpperCase())
      ? "mobile_money"
      : "ghipss";
    let recipientCode: string;
    try {
      const { body: recipientBody } = await paystackFetch("/transferrecipient", {
        method: "POST",
        body: {
          type: recipientType,
          name: accountName,
          account_number: accountNumber,
          bank_code: bankCode,
          currency,
        },
      });
      recipientCode = recipientBody?.data?.recipient_code ?? "";
      if (recipientBody?.status !== true || !recipientCode) {
        console.error("Transfer recipient creation failed:", recipientBody?.message);
        return json(
          { error: recipientBody?.message || "Could not create transfer recipient" },
          502,
        );
      }
    } catch (err) {
      if (err instanceof PaystackTransportError) {
        console.error("Transfer recipient transport error:", err.message);
        return json({ error: "Could not reach Paystack to create recipient" }, 502);
      }
      throw err;
    }

    // 3. Only now mark the account verified, with the real recipient code.
    const { error: updateErr } = await admin
      .from("developers")
      .update({
        bank_account_number: accountNumber,
        bank_name: bankName,
        bank_code: bankCode,
        bank_account_name: accountName,
        bank_verified: true,
        paystack_recipient_code: recipientCode,
      })
      .eq("id", developer.id);
    if (updateErr) {
      // Recipient exists at Paystack but was not saved; log the code so it
      // can be recovered manually instead of silently orphaning it.
      console.error(
        "Failed to save verified bank recipient",
        recipientCode,
        "for developer",
        developer.id,
        updateErr,
      );
      return json({ error: "Failed to save verified bank account" }, 500);
    }

    return json({ success: true, account_name: accountName, bank_name: bankName });
  } catch (err: any) {
    console.error("verify-bank-recipient error:", err);
    return json({ error: "Internal processing error" }, 500);
  }
});
