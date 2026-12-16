// Regression guards for the 2026-12-16 money audit. These are static
// invariants: the dangerous code paths must not come back. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), 'utf8');
function walk(dir, exts) {
  const out = [];
  for (const name of readdirSync(join(root, dir))) {
    const rel = join(dir, name);
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(rel);
  }
  return out;
}
const srcFiles = walk('src', ['.ts', '.tsx']);
const srcAll = srcFiles.map(read).join('\n');
const edgeFiles = walk('supabase/functions', ['.ts']);
const edgeAll = edgeFiles.map(read).join('\n');
const migration = read('supabase/migrations/00006_escrow_and_money_hardening.sql');

test('no fake-success payout paths in frontend', () => {
  assert.ok(!srcAll.includes('execute_developer_payout'), 'legacy payout RPC fallback');
  assert.ok(!/from\(['"]payouts['"]\)\s*\.\s*insert/.test(srcAll), 'direct payout insert');
  assert.ok(!srcAll.includes('pending_balance: 0'), 'client zeroing balance');
  assert.ok(!/RCP_\$\{/.test(srcAll), 'fabricated recipient code');
  assert.ok(!/simulate/i.test(srcAll), 'simulated authorization/upgrade');
});

test('payout service is edge-function only with idempotency', () => {
  const svc = read('src/utils/payoutService.ts');
  assert.ok(svc.includes('disburse-payout'));
  assert.ok(svc.includes('idempotency_key'));
  assert.ok(svc.includes('crypto.randomUUID'));
});

test('plan upgrade is server-verified, never client-written', () => {
  const settings = read('src/pages/dashboard/DeveloperSettingsPage.tsx');
  assert.ok(settings.includes('verify-plan-payment'));
  assert.ok(settings.includes("kind: 'PLAN_UPGRADE'") || settings.includes('kind:"PLAN_UPGRADE"') || settings.includes("kind: \"PLAN_UPGRADE\""));
  assert.ok(!/updateDeveloper\(\{\s*plan:/.test(srcAll));
});

test('bank verification goes through server recipient creation', () => {
  assert.ok(srcAll.includes('verify-bank-recipient'));
  assert.ok(!/bank_verified:\s*true/.test(srcAll), 'client must not set bank_verified');
});

test('edge functions fail closed, no mock money', () => {
  assert.ok(!edgeAll.includes('Sandbox Mode'));
  assert.ok(!edgeAll.includes('KWAME DEVELOPER'));
  const disburse = read('supabase/functions/disburse-payout/index.ts');
  assert.ok(disburse.includes('reserve_payout'));
  assert.ok(disburse.includes('settle_payout'));
  assert.ok(disburse.includes('idempotency_key'));
});

test('webhook binds payments and handles refunds/disputes/transfers', () => {
  const hook = read('supabase/functions/paystack-webhook/index.ts');
  for (const ev of ['refund.processed', 'charge.dispute.create', 'charge.dispute.resolve', 'transfer.success', 'transfer.failed']) {
    assert.ok(hook.includes(ev), ev);
  }
  assert.ok(!hook.includes("eq(\"email\", customerEmail)"), 'no email fallback matching');
});

test('migration: escrow hold, release, per-currency balances', () => {
  for (const needle of [
    'CREATE TABLE IF NOT EXISTS public.milestones',
    'CREATE TABLE IF NOT EXISTS public.developer_balances',
    'fund_milestone_payment',
    'approve_milestone_by_token',
    'dispute_milestone_by_token',
    'deliver_milestone',
    'reserve_payout',
    'settle_payout',
    'apply_plan_upgrade',
    'handle_payment_refund',
    'handle_payment_dispute',
    'plan_expires_at',
    'escrow_enabled',
  ]) assert.ok(migration.includes(needle), needle);
});

test('migration: money RPCs are service-role only, legacy payout deprecated', () => {
  assert.ok(/execute_developer_payout[\s\S]{0,400}deprecated/i.test(migration));
  for (const fn of ['record_successful_payment', 'fund_milestone_payment', 'reserve_payout', 'apply_plan_upgrade']) {
    assert.ok(migration.includes(fn), fn);
  }
  assert.ok((migration.match(/REVOKE ALL ON FUNCTION/g) || []).length >= 15, 'explicit revokes');
});

test('public pages are RPC-only (no direct table reads)', () => {
  for (const page of ['src/pages/public/PublicPaymentPage.tsx', 'src/pages/public/ClientPortalPage.tsx']) {
    const body = read(page);
    assert.ok(!/\.from\(['"](clients|projects|developers|payments)['"]\)/.test(body), page);
  }
});

test('escrow UI wired: create, fund, deliver, approve, dispute', () => {
  assert.ok(srcAll.includes('escrow_enabled'));
  assert.ok(srcAll.includes('MILESTONE_FUNDING'));
  assert.ok(srcAll.includes('deliver_milestone'));
  assert.ok(srcAll.includes('approve_milestone_by_token'));
  assert.ok(srcAll.includes('dispute_milestone_by_token'));
});

test('MRR selects billing_cycle and groups by currency', () => {
  const dash = read('src/pages/dashboard/DashboardHomePage.tsx');
  assert.ok(dash.includes('billing_cycle'));
});
