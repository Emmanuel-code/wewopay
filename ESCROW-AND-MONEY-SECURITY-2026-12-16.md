# Wewopay escrow + money hardening — deploy order (2026-12-16)

Real milestone escrow now exists: client funds a milestone → money is held
(not credited) → developer marks delivered → client approves in the portal →
funds release to the developer's per-currency available balance (minus the
actual Paystack fee and the platform commission for their effective plan) →
developer withdraws to their verified bank/MoMo. Disputes freeze the hold;
admin can release or refund via Paystack. Funds sit in Wewopay's Paystack
balance while held — this is platform-held escrow, not a bank or licensed
escrow agent, and the site copy says so.

## Deploy order (do not skip steps)
1. Pre-flight in Supabase SQL editor: check for rows that would violate new
   constraints (projects amount <= 0 or currency outside GHS/NGN/USD/KES;
   payouts amount <= 0). Fix or delete test rows first.
2. Run `supabase/migrations/00006_escrow_and_money_hardening.sql` in full.
   It is re-runnable. Existing pending_balance is backfilled as the GHS
   available balance; in-flight PENDING/PROCESSING payouts are reserved.
3. Deploy ALL edge functions (new: verify-plan-payment,
   verify-bank-recipient, refund-milestone; changed: disburse-payout,
   paystack-webhook, verify-client-payment, recurring-billing-cron,
   resolve-bank, send-client-invite; plus _shared/paystack.ts):
   `supabase functions deploy` for each, or via dashboard.
4. Edge secrets: PAYSTACK_SECRET_KEY (live key for live money),
   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, CRON_SECRET,
   RESEND_API_KEY + RESEND_FROM_EMAIL, APP_URL (invite-link origin).
   Without PAYSTACK_SECRET_KEY every money path fails closed — no mock
   payouts, no simulated upgrades, no sandbox bank names.
5. Paystack dashboard: webhook URL = the paystack-webhook function;
   enable events charge.success, refund.processed, charge.dispute.create,
   charge.dispute.resolve, transfer.success, transfer.failed,
   transfer.reversed. Transfers must be enabled on the Paystack account
   (and OTP for transfers either disabled or handled — OTP transfers stay
   PROCESSING/reserved until the webhook settles them).
6. Vercel env: VITE_PAYSTACK_PUBLIC_KEY must match the secret key's mode
   (test with test, live with live), then redeploy the frontend.
7. Existing developers: bank_verified/recipient codes created before this
   change were fabricated client-side and will fail at Paystack. Every
   developer must re-verify their bank in Settings (creates a real
   transfer recipient) before withdrawing. Paid plans granted before this
   change have no plan_expires_at and are treated as non-expiring until an
   admin sets the plan again via Admin → Developers (audited).
8. Smoke test with Paystack TEST keys first: plan upgrade, client payment,
   milestone fund → deliver → approve → balance → withdraw, dispute →
   admin refund, duplicate webhook replay, payout double-click.

## What changed (audit P0/P1)
- No escrow → real milestone hold/deliver/approve/dispute/refund lifecycle.
- Developer could mint balance/plan via RLS → protected columns pinned by
  trigger; balances live in developer_balances, writable only by RPCs.
- Free Pro/Business → server-verified plan payment, 30-day expiry, renewal
  stacks, expired plan falls back to FREE 3% commission.
- Fake payout SUCCESS fallbacks → deleted everywhere; payout = atomic
  reserve → Paystack transfer with idempotency reference → webhook settle;
  failures re-credit, unknown outcomes stay PROCESSING.
- Webhook credited unbound payments → metadata binding required, amount/
  currency/email checked against DB, commission from DB, actual Paystack
  fee (tx.fees), refunds/disputes claw back, transfer events settle.
- One balance, three currencies → per-currency available/reserved balances;
  payout currency explicit. Payout bank is Ghana GHS — NGN/USD balances
  need a matching-currency recipient before they can be withdrawn.
- Portal leaked paystack_auth_code → sanitized RPCs, no tokens/auth codes.
- Admin adjustments → audited RPCs (admin_adjust_balance/admin_set_plan).
- MRR showed 0 → billing_cycle was never selected; now per-currency MRR.

## Still his taps / not proven
- Migration + function deploy + secrets + webhook events (above).
- Re-verify payout bank (real recipient) and set it if unset.
- Test-mode end-to-end smoke, then live small-amount test, before
  presenting escrow to clients. Regulatory position of holding client
  funds in Ghana is a business/legal decision, not solved by this code.
