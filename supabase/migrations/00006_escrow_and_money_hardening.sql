-- Migration 00006: Real milestone escrow + money/RLS hardening (audit P0/P1)
--
-- What this does
--   1. developers: plan expiry/ref columns; trigger pins money/plan/bank-
--      verification columns against non-admin authenticated/anon writers and
--      forces safe defaults on INSERT; bank detail changes reset verification.
--   2. developer_balances: per-currency available/reserved/total_earned ledger.
--      developers.pending_balance remains as the GHS-available mirror.
--   3. projects.escrow_enabled + milestones table with status lifecycle.
--      Milestone funding is an escrow HOLD: no balance credit until the
--      client approves delivery (or an admin releases a dispute), at which
--      point platform fee / developer amount are computed server-side and
--      the developer balance is credited in the milestone currency.
--   4. payments/payouts/audit_log extensions (kind, developer/milestone links,
--      refund/dispute markers, payout idempotency).
--   5. All money-moving RPCs are service-role only and recompute amounts
--      server-side; passed platform/developer splits are ignored.
--   6. RLS tightening: anon loses all direct table access on core tables;
--      public portal/checkout flows go through sanitized token RPCs only.
--
-- Privileged-writer detection (used by the pinning triggers):
--   * service_role  -> JWT role claim = 'service_role' (auth.uid() is NULL).
--   * admin         -> auth.uid() has profiles.role = 'admin'.
--   * direct DB     -> session_user is postgres/service_role (migrations/psql;
--                      PostgREST sessions run as 'authenticator', so this
--                      cannot be spoofed through the API).
--   * internal RPCs -> SECURITY DEFINER functions still carry the caller's
--                      auth.uid()/JWT role, so an authorized RPC (e.g. anon
--                      approve-by-token releasing escrow) sets the
--                      transaction-local GUC wewopay.privileged_write='on'
--                      AFTER its own authorization checks. PostgREST gives
--                      API callers no way to set arbitrary GUCs, and no RPC
--                      exposes set_config, so this cannot be forged via API.
--
-- Pre-flight (run manually if constraint creation fails): existing rows must
-- satisfy projects.amount > 0, currency IN (GHS,NGN,USD,KES), payouts.amount > 0.
--
-- NOTE: record_successful_payment now rejects gross != project.amount and
-- escrow_enabled projects. Prorated/discounted charges will fail loudly
-- instead of silently crediting a wrong amount; route those via milestones
-- or adjust the project amount first.

-- =========================================================================
-- 0. PRIVILEGE HELPERS
-- =========================================================================
CREATE OR REPLACE FUNCTION public.is_privileged_writer()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_jwt_role text;
BEGIN
  IF current_setting('wewopay.privileged_write', true) = 'on' THEN
    RETURN true;
  END IF;
  IF session_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN true;
  END IF;
  v_jwt_role := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  IF v_jwt_role IS NULL THEN
    v_jwt_role := NULLIF(current_setting('request.jwt.claim.role', true), '');
  END IF;
  IF v_jwt_role = 'service_role' THEN
    RETURN true;
  END IF;
  IF auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'
  ) THEN
    RETURN true;
  END IF;
  RETURN false;
EXCEPTION WHEN others THEN
  -- Malformed claims etc.: fall back to the admin check only.
  RETURN auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'
  );
END;
$func$;

CREATE OR REPLACE FUNCTION public.set_privileged_write()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $func$
  SELECT set_config('wewopay.privileged_write', 'on', true);
$func$;

-- Admin (authenticated, profiles.role='admin') or service_role caller.
CREATE OR REPLACE FUNCTION public.is_admin_or_service()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_jwt_role text;
BEGIN
  IF session_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN true;
  END IF;
  v_jwt_role := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  IF v_jwt_role IS NULL THEN
    v_jwt_role := NULLIF(current_setting('request.jwt.claim.role', true), '');
  END IF;
  IF v_jwt_role = 'service_role' THEN
    RETURN true;
  END IF;
  RETURN auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'
  );
EXCEPTION WHEN others THEN
  RETURN auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'
  );
END;
$func$;

REVOKE ALL ON FUNCTION public.is_privileged_writer() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_privileged_write() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.is_admin_or_service() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_privileged_writer() TO service_role;
GRANT EXECUTE ON FUNCTION public.set_privileged_write() TO service_role;
GRANT EXECUTE ON FUNCTION public.is_admin_or_service() TO service_role;

-- =========================================================================
-- 1. SCHEMA: developers / projects / milestones / balances / payments /
--    payouts / audit_log
-- =========================================================================
ALTER TABLE public.developers ADD COLUMN IF NOT EXISTS plan_expires_at timestamptz;
ALTER TABLE public.developers ADD COLUMN IF NOT EXISTS plan_payment_ref text;

ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS escrow_enabled boolean NOT NULL DEFAULT false;

-- Milestones (funded_payment_id FK added after payments is altered, below)
CREATE TABLE IF NOT EXISTS public.milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  client_id uuid REFERENCES public.clients(id) ON DELETE SET NULL,
  title text NOT NULL,
  description text,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'GHS' CHECK (currency IN ('GHS','NGN','USD','KES')),
  status text NOT NULL DEFAULT 'PENDING_FUNDING'
    CHECK (status IN ('PENDING_FUNDING','FUNDED','DELIVERED','APPROVED',
                      'RELEASED','DISPUTED','REFUNDED','CANCELLED')),
  sort_order int NOT NULL DEFAULT 0,
  due_date date,
  funded_payment_id uuid,
  dispute_reason text,
  delivered_at timestamptz,
  approved_at timestamptz,
  released_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON public.milestones(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_milestones_client ON public.milestones(client_id);

-- Per-currency developer ledger. available may go negative on refund/
-- dispute clawback of already-paid-out funds; reserved never may.
CREATE TABLE IF NOT EXISTS public.developer_balances (
  developer_id uuid NOT NULL REFERENCES public.developers(id) ON DELETE CASCADE,
  currency text NOT NULL CHECK (currency IN ('GHS','NGN','USD','KES')),
  available numeric(14,2) NOT NULL DEFAULT 0,
  reserved numeric(14,2) NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  total_earned numeric(14,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (developer_id, currency)
);

-- Payments: client becomes nullable (plan upgrades have no client)
ALTER TABLE public.payments ALTER COLUMN client_id DROP NOT NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS developer_id uuid REFERENCES public.developers(id) ON DELETE SET NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS milestone_id uuid REFERENCES public.milestones(id) ON DELETE SET NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'CLIENT_PAYMENT';
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS refunded_at timestamptz;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS disputed_at timestamptz;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS dispute_clawed_back boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_payments_developer ON public.payments(developer_id);
CREATE INDEX IF NOT EXISTS idx_payments_milestone ON public.payments(milestone_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_kind_check') THEN
    ALTER TABLE public.payments ADD CONSTRAINT payments_kind_check
      CHECK (kind IN ('CLIENT_PAYMENT','MILESTONE_FUNDING','PLAN_UPGRADE'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_amounts_check') THEN
    ALTER TABLE public.payments ADD CONSTRAINT payments_amounts_check
      CHECK (gross_amount > 0 AND paystack_fee >= 0 AND platform_fee >= 0 AND developer_amount >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'milestones_funded_payment_fk') THEN
    ALTER TABLE public.milestones ADD CONSTRAINT milestones_funded_payment_fk
      FOREIGN KEY (funded_payment_id) REFERENCES public.payments(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'projects_amount_positive') THEN
    ALTER TABLE public.projects ADD CONSTRAINT projects_amount_positive CHECK (amount > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'projects_currency_check') THEN
    ALTER TABLE public.projects ADD CONSTRAINT projects_currency_check
      CHECK (currency IN ('GHS','NGN','USD','KES'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payouts_amount_positive') THEN
    ALTER TABLE public.payouts ADD CONSTRAINT payouts_amount_positive CHECK (amount > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payouts_currency_check') THEN
    ALTER TABLE public.payouts ADD CONSTRAINT payouts_currency_check
      CHECK (currency IN ('GHS','NGN','USD','KES'));
  END IF;
END $$;

-- Payouts: idempotency
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS reference text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payouts_idempotency_key ON public.payouts(idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payouts_reference ON public.payouts(reference);

-- Audit log (admin read only; written by RPCs)
CREATE TABLE IF NOT EXISTS public.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid,
  action text NOT NULL,
  entity text NOT NULL,
  entity_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON public.audit_log(entity, entity_id, created_at DESC);

-- Backfills (idempotent: never overwrite an existing balance row)
INSERT INTO public.developer_balances (developer_id, currency, available, reserved, total_earned)
SELECT id, 'GHS', COALESCE(pending_balance, 0), 0, COALESCE(total_earned, 0)
FROM public.developers
ON CONFLICT (developer_id, currency) DO NOTHING;

UPDATE public.payments p
SET developer_id = pr.developer_id
FROM public.clients c
JOIN public.projects pr ON pr.id = c.project_id
WHERE p.client_id = c.id AND p.developer_id IS NULL;

-- Pre-existing in-flight payouts were never reserved; reserve them now so
-- settle_payout can release the reservation. The reference stamp makes
-- this safe to re-run.
INSERT INTO public.developer_balances (developer_id, currency, available, reserved, total_earned)
SELECT developer_id, currency, 0, 0, 0 FROM public.payouts
WHERE status IN ('PENDING', 'PROCESSING') AND reference IS NULL
GROUP BY developer_id, currency
ON CONFLICT (developer_id, currency) DO NOTHING;

UPDATE public.developer_balances b
SET available = b.available - agg.amt,
    reserved = b.reserved + agg.amt,
    updated_at = now()
FROM (SELECT developer_id, currency, SUM(amount) AS amt
      FROM public.payouts
      WHERE status IN ('PENDING', 'PROCESSING') AND reference IS NULL
      GROUP BY developer_id, currency) agg
WHERE b.developer_id = agg.developer_id AND b.currency = agg.currency;

UPDATE public.payouts
SET reference = 'legacy-reserved-' || id::text
WHERE status IN ('PENDING', 'PROCESSING') AND reference IS NULL;

-- pending_balance mirror = GHS available after backfill/reservation
UPDATE public.developers d
SET pending_balance = b.available
FROM public.developer_balances b
WHERE b.developer_id = d.id AND b.currency = 'GHS';

-- =========================================================================
-- 2. PINNING TRIGGERS (defense in depth behind RLS)
-- =========================================================================

-- developers: protected columns pinned for non-privileged writers.
CREATE OR REPLACE FUNCTION public.guard_developer_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  NEW.updated_at := now();
  IF public.is_privileged_writer() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.plan := 'FREE';
    NEW.commission_rate := 3.0;
    NEW.pending_balance := 0;
    NEW.total_earned := 0;
    NEW.bank_verified := false;
    NEW.paystack_recipient_code := NULL;
    NEW.plan_expires_at := NULL;
    NEW.plan_payment_ref := NULL;
    RETURN NEW;
  END IF;
  -- UPDATE: pin protected columns to their current values
  NEW.pending_balance := OLD.pending_balance;
  NEW.total_earned := OLD.total_earned;
  NEW.plan := OLD.plan;
  NEW.commission_rate := OLD.commission_rate;
  NEW.bank_verified := OLD.bank_verified;
  NEW.paystack_recipient_code := OLD.paystack_recipient_code;
  NEW.email := OLD.email;
  NEW.profile_id := OLD.profile_id;
  NEW.plan_expires_at := OLD.plan_expires_at;
  NEW.plan_payment_ref := OLD.plan_payment_ref;
  -- Changing payout bank details voids verification + recipient until the
  -- backend re-verifies and re-creates the Paystack recipient.
  IF NEW.bank_account_number IS DISTINCT FROM OLD.bank_account_number
     OR NEW.bank_code IS DISTINCT FROM OLD.bank_code THEN
    NEW.bank_verified := false;
    NEW.paystack_recipient_code := NULL;
  END IF;
  RETURN NEW;
END;
$func$;

DROP TRIGGER IF EXISTS trg_guard_developer_columns ON public.developers;
CREATE TRIGGER trg_guard_developer_columns
  BEFORE INSERT OR UPDATE ON public.developers
  FOR EACH ROW EXECUTE FUNCTION public.guard_developer_columns();

-- clients: payment credentials/tokens/project pinned for non-privileged writers.
CREATE OR REPLACE FUNCTION public.guard_client_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  NEW.updated_at := now();
  IF public.is_privileged_writer() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.paystack_auth_code := NULL;
    NEW.paystack_customer_code := NULL;
    NEW.subscription_code := NULL;
    NEW.payment_link_token := gen_random_uuid()::text;
    NEW.portal_token := gen_random_uuid()::text;
    RETURN NEW;
  END IF;
  NEW.paystack_auth_code := OLD.paystack_auth_code;
  NEW.paystack_customer_code := OLD.paystack_customer_code;
  NEW.subscription_code := OLD.subscription_code;
  NEW.payment_link_token := OLD.payment_link_token;
  NEW.portal_token := OLD.portal_token;
  NEW.project_id := OLD.project_id;
  RETURN NEW;
END;
$func$;

DROP TRIGGER IF EXISTS trg_guard_client_columns ON public.clients;
CREATE TRIGGER trg_guard_client_columns
  BEFORE INSERT OR UPDATE ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.guard_client_columns();

-- milestones: lifecycle fields are RPC-only; commercial terms freeze once
-- funded; delete only while PENDING_FUNDING (all for non-privileged writers).
CREATE OR REPLACE FUNCTION public.guard_milestone_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  IF public.is_privileged_writer() THEN
    IF TG_OP <> 'DELETE' THEN
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'PENDING_FUNDING' THEN
      RAISE EXCEPTION 'Milestone can only be deleted while PENDING_FUNDING (current: %)', OLD.status;
    END IF;
    RETURN OLD;
  END IF;
  NEW.updated_at := now();
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'PENDING_FUNDING';
    NEW.funded_payment_id := NULL;
    NEW.dispute_reason := NULL;
    NEW.delivered_at := NULL;
    NEW.approved_at := NULL;
    NEW.released_at := NULL;
    NEW.refunded_at := NULL;
    RETURN NEW;
  END IF;
  -- UPDATE: lifecycle fields pinned
  NEW.status := OLD.status;
  NEW.funded_payment_id := OLD.funded_payment_id;
  NEW.dispute_reason := OLD.dispute_reason;
  NEW.delivered_at := OLD.delivered_at;
  NEW.approved_at := OLD.approved_at;
  NEW.released_at := OLD.released_at;
  NEW.refunded_at := OLD.refunded_at;
  NEW.project_id := OLD.project_id;
  IF OLD.status <> 'PENDING_FUNDING' THEN
    NEW.amount := OLD.amount;
    NEW.currency := OLD.currency;
    NEW.title := OLD.title;
    NEW.client_id := OLD.client_id;
  END IF;
  RETURN NEW;
END;
$func$;

DROP TRIGGER IF EXISTS trg_guard_milestone_columns ON public.milestones;
CREATE TRIGGER trg_guard_milestone_columns
  BEFORE INSERT OR UPDATE OR DELETE ON public.milestones
  FOR EACH ROW EXECUTE FUNCTION public.guard_milestone_columns();

REVOKE ALL ON FUNCTION public.guard_developer_columns() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_client_columns() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_milestone_columns() FROM PUBLIC, anon, authenticated;

-- =========================================================================
-- 3. RLS TIGHTENING
-- =========================================================================
ALTER TABLE public.milestones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

-- Drop every anon direct-access policy on core tables (00001/00003 leftovers).
-- Public flows must use the sanitized token RPCs in section 7.
DROP POLICY IF EXISTS "Public read active projects by token" ON public.projects;
DROP POLICY IF EXISTS "Public read developer branding" ON public.developers;
DROP POLICY IF EXISTS "Anon insert payments" ON public.payments;
DROP POLICY IF EXISTS "Anon view payments" ON public.payments;
DROP POLICY IF EXISTS "Anon insert reminders" ON public.reminders;
DROP POLICY IF EXISTS "Public read client by token" ON public.clients;
DROP POLICY IF EXISTS "Public update client by token" ON public.clients;

REVOKE ALL ON TABLE public.profiles, public.developers, public.projects,
  public.clients, public.payments, public.payouts, public.reminders,
  public.milestones, public.developer_balances, public.audit_log
  FROM PUBLIC, anon;

-- Balances / audit: no direct writes for anyone via API roles; RPCs only.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.developer_balances FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.audit_log FROM authenticated;
GRANT SELECT ON TABLE public.developer_balances TO authenticated;
GRANT SELECT ON TABLE public.audit_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.milestones TO authenticated;

DROP POLICY IF EXISTS "Developers view own balances" ON public.developer_balances;
CREATE POLICY "Developers view own balances" ON public.developer_balances
  FOR SELECT TO authenticated
  USING (developer_id = get_developer_id(auth.uid()));
DROP POLICY IF EXISTS "Admin view all balances" ON public.developer_balances;
CREATE POLICY "Admin view all balances" ON public.developer_balances
  FOR SELECT TO authenticated
  USING (get_user_role(auth.uid()) = 'admin');

DROP POLICY IF EXISTS "Admin view audit log" ON public.audit_log;
CREATE POLICY "Admin view audit log" ON public.audit_log
  FOR SELECT TO authenticated
  USING (get_user_role(auth.uid()) = 'admin');

-- Milestones: developer CRUD on own project's milestones (trigger enforces
-- lifecycle rules), admin full access, no anon.
DROP POLICY IF EXISTS "Admin full access milestones" ON public.milestones;
CREATE POLICY "Admin full access milestones" ON public.milestones
  FOR ALL TO authenticated
  USING (get_user_role(auth.uid()) = 'admin')
  WITH CHECK (get_user_role(auth.uid()) = 'admin');
DROP POLICY IF EXISTS "Developers select own milestones" ON public.milestones;
CREATE POLICY "Developers select own milestones" ON public.milestones
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.projects p
                 WHERE p.id = milestones.project_id
                   AND p.developer_id = get_developer_id(auth.uid())));
DROP POLICY IF EXISTS "Developers insert own milestones" ON public.milestones;
CREATE POLICY "Developers insert own milestones" ON public.milestones
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.projects p
                      WHERE p.id = milestones.project_id
                        AND p.developer_id = get_developer_id(auth.uid())));
DROP POLICY IF EXISTS "Developers update own milestones" ON public.milestones;
CREATE POLICY "Developers update own milestones" ON public.milestones
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.projects p
                 WHERE p.id = milestones.project_id
                   AND p.developer_id = get_developer_id(auth.uid())))
  WITH CHECK (EXISTS (SELECT 1 FROM public.projects p
                      WHERE p.id = milestones.project_id
                        AND p.developer_id = get_developer_id(auth.uid())));
DROP POLICY IF EXISTS "Developers delete own milestones" ON public.milestones;
CREATE POLICY "Developers delete own milestones" ON public.milestones
  FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.projects p
                 WHERE p.id = milestones.project_id
                   AND p.developer_id = get_developer_id(auth.uid())));

-- Projects / clients: ownership in both USING and WITH CHECK.
DROP POLICY IF EXISTS "Developers CRUD own projects" ON public.projects;
CREATE POLICY "Developers CRUD own projects" ON public.projects
  FOR ALL TO authenticated
  USING (developer_id = get_developer_id(auth.uid()))
  WITH CHECK (developer_id = get_developer_id(auth.uid()));

DROP POLICY IF EXISTS "Developers CRUD own clients" ON public.clients;
CREATE POLICY "Developers CRUD own clients" ON public.clients
  FOR ALL TO authenticated
  USING (project_id IN (SELECT id FROM public.projects
                        WHERE developer_id = get_developer_id(auth.uid())))
  WITH CHECK (project_id IN (SELECT id FROM public.projects
                             WHERE developer_id = get_developer_id(auth.uid())));

-- Developers: update/insert own row only (trigger pins protected columns).
DROP POLICY IF EXISTS "Developers update own" ON public.developers;
CREATE POLICY "Developers update own" ON public.developers
  FOR UPDATE TO authenticated
  USING (profile_id = auth.uid())
  WITH CHECK (profile_id = auth.uid());
DROP POLICY IF EXISTS "Developers insert own" ON public.developers;
CREATE POLICY "Developers insert own" ON public.developers
  FOR INSERT TO authenticated
  WITH CHECK (profile_id = auth.uid());

-- Payments: developer sees own payments incl. plan upgrades (developer_id)
-- and client payments on own projects.
DROP POLICY IF EXISTS "Developers view own payments" ON public.payments;
CREATE POLICY "Developers view own payments" ON public.payments
  FOR SELECT TO authenticated
  USING (
    developer_id = get_developer_id(auth.uid())
    OR client_id IN (SELECT c.id FROM public.clients c
                     JOIN public.projects p ON c.project_id = p.id
                     WHERE p.developer_id = get_developer_id(auth.uid()))
  );

-- =========================================================================
-- 4. INTERNAL MONEY HELPERS (not callable via API)
-- =========================================================================

-- Effective commission % for a developer row. Expired paid plan falls back
-- to FREE rate. NULL plan_expires_at on a paid plan = legacy/manual grant,
-- treated as not expired.
CREATE OR REPLACE FUNCTION public.effective_commission(p_dev public.developers)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = public
AS $func$
  SELECT CASE
    WHEN p_dev.plan = 'PRO'
         AND (p_dev.plan_expires_at IS NULL OR p_dev.plan_expires_at > now()) THEN 1.5
    WHEN p_dev.plan = 'BUSINESS'
         AND (p_dev.plan_expires_at IS NULL OR p_dev.plan_expires_at > now()) THEN 0.8
    ELSE 3.0
  END;
$func$;

CREATE OR REPLACE FUNCTION public.plan_commission_rate(p_plan text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $func$
  SELECT CASE p_plan WHEN 'PRO' THEN 1.5 WHEN 'BUSINESS' THEN 0.8 ELSE 3.0 END;
$func$;

CREATE OR REPLACE FUNCTION public.write_audit(
  p_action text, p_entity text, p_entity_id uuid, p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $func$
  INSERT INTO public.audit_log (actor_id, action, entity, entity_id, details)
  VALUES (auth.uid(), p_action, p_entity, p_entity_id, COALESCE(p_details, '{}'::jsonb));
$func$;

-- Keep developers.pending_balance / total_earned as the GHS mirror.
CREATE OR REPLACE FUNCTION public.sync_ghs_mirror(p_developer_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  PERFORM public.set_privileged_write();
  UPDATE public.developers d
  SET pending_balance = COALESCE(
        (SELECT b.available FROM public.developer_balances b
         WHERE b.developer_id = p_developer_id AND b.currency = 'GHS'), 0),
      total_earned = COALESCE(
        (SELECT b.total_earned FROM public.developer_balances b
         WHERE b.developer_id = p_developer_id AND b.currency = 'GHS'),
        d.total_earned),
      updated_at = now()
  WHERE d.id = p_developer_id;
END;
$func$;

-- Credit (positive) or claw back (negative) a developer balance.
-- p_count_total also moves total_earned (earnings and their reversals);
-- payout reserve/settle and admin adjustments pass false where relevant.
CREATE OR REPLACE FUNCTION public.credit_developer_balance(
  p_developer_id uuid, p_currency text, p_amount numeric,
  p_count_total boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  PERFORM public.set_privileged_write();
  INSERT INTO public.developer_balances (developer_id, currency, available, reserved, total_earned)
  VALUES (p_developer_id, p_currency, p_amount, 0,
          CASE WHEN p_count_total THEN p_amount ELSE 0 END)
  ON CONFLICT (developer_id, currency) DO UPDATE
    SET available = public.developer_balances.available + EXCLUDED.available,
        total_earned = public.developer_balances.total_earned + EXCLUDED.total_earned,
        updated_at = now();
  IF p_currency = 'GHS' THEN
    PERFORM public.sync_ghs_mirror(p_developer_id);
  END IF;
END;
$func$;

-- Split a gross amount: platform fee from effective commission, developer
-- gets the rest after the actual Paystack fee. Platform fee is clamped so
-- the developer amount never goes negative on tiny charges.
CREATE OR REPLACE FUNCTION public.split_payment(
  p_gross numeric, p_paystack_fee numeric, p_commission_rate numeric,
  OUT platform_fee numeric, OUT developer_amount numeric
)
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $func$
  SELECT pf, p_gross - p_paystack_fee - pf
  FROM (SELECT LEAST(ROUND(p_gross * p_commission_rate / 100.0, 2),
                     GREATEST(p_gross - p_paystack_fee, 0)) AS pf) s;
$func$;

-- Release a funded milestone's escrow to the developer. Caller must already
-- be authorized (token check / admin check); p_allowed_statuses is enforced
-- here under row lock. Idempotent when already RELEASED.
CREATE OR REPLACE FUNCTION public.release_milestone_internal(
  p_milestone_id uuid, p_allowed_statuses text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_dev public.developers%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_rate numeric;
  v_platform numeric;
  v_dev_amount numeric;
BEGIN
  PERFORM public.set_privileged_write();
  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF v_ms.status = 'RELEASED' THEN
    RETURN jsonb_build_object('success', true, 'already_released', true,
                              'milestone_id', v_ms.id, 'status', v_ms.status);
  END IF;
  IF NOT (v_ms.status = ANY (p_allowed_statuses)) THEN
    RAISE EXCEPTION 'Milestone cannot be released from status %', v_ms.status;
  END IF;
  IF v_ms.funded_payment_id IS NULL THEN
    RAISE EXCEPTION 'Milestone has no funding payment';
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = v_ms.funded_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'SUCCESS' THEN
    RAISE EXCEPTION 'Funding payment is not in SUCCESS state';
  END IF;
  SELECT * INTO v_project FROM public.projects WHERE id = v_ms.project_id;
  SELECT * INTO v_dev FROM public.developers WHERE id = v_project.developer_id;

  v_rate := public.effective_commission(v_dev);
  SELECT s.platform_fee, s.developer_amount INTO v_platform, v_dev_amount
  FROM public.split_payment(v_payment.gross_amount, v_payment.paystack_fee, v_rate) s;

  UPDATE public.payments
  SET platform_fee = v_platform,
      developer_amount = v_dev_amount,
      developer_id = COALESCE(developer_id, v_project.developer_id)
  WHERE id = v_payment.id;

  PERFORM public.credit_developer_balance(
    v_project.developer_id, v_payment.currency, v_dev_amount, true);

  UPDATE public.milestones
  SET status = 'RELEASED',
      approved_at = COALESCE(approved_at, now()),
      released_at = now(),
      updated_at = now()
  WHERE id = v_ms.id;

  PERFORM public.write_audit('MILESTONE_RELEASED', 'milestone', v_ms.id,
    jsonb_build_object('payment_id', v_payment.id, 'gross_amount', v_payment.gross_amount,
                       'paystack_fee', v_payment.paystack_fee, 'platform_fee', v_platform,
                       'developer_amount', v_dev_amount, 'commission_rate', v_rate,
                       'currency', v_payment.currency));

  RETURN jsonb_build_object('success', true, 'already_released', false,
                            'milestone_id', v_ms.id, 'status', 'RELEASED',
                            'platform_fee', v_platform,
                            'developer_amount', v_dev_amount,
                            'currency', v_payment.currency);
END;
$func$;

REVOKE ALL ON FUNCTION public.effective_commission(public.developers) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.plan_commission_rate(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.write_audit(text, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_ghs_mirror(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.credit_developer_balance(uuid, text, numeric, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.split_payment(numeric, numeric, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_milestone_internal(uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.effective_commission(public.developers) TO service_role;
GRANT EXECUTE ON FUNCTION public.plan_commission_rate(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.write_audit(text, text, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.sync_ghs_mirror(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.credit_developer_balance(uuid, text, numeric, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.split_payment(numeric, numeric, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_milestone_internal(uuid, text[]) TO service_role;

-- =========================================================================
-- 5. SERVICE-ROLE-ONLY RPCs (edge functions / webhooks)
-- =========================================================================

-- 5.1 Client payment (non-escrow projects). Same signature as 00004, but
-- platform/developer amounts are recomputed server-side and the passed
-- split is ignored. Idempotent on paystack_ref.
CREATE OR REPLACE FUNCTION public.record_successful_payment(
  p_client_id UUID,
  p_paystack_ref TEXT,
  p_gross_amount NUMERIC,
  p_paystack_fee NUMERIC,
  p_platform_fee NUMERIC,
  p_developer_amount NUMERIC,
  p_currency TEXT,
  p_invoice_number TEXT,
  p_paystack_customer_code TEXT DEFAULT NULL,
  p_subscription_code TEXT DEFAULT NULL,
  p_next_billing_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_client public.clients%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_dev public.developers%ROWTYPE;
  v_existing public.payments%ROWTYPE;
  v_payment_id uuid;
  v_rate numeric;
  v_platform numeric;
  v_dev_amount numeric;
BEGIN
  IF p_client_id IS NULL OR p_paystack_ref IS NULL OR trim(p_paystack_ref) = '' THEN
    RAISE EXCEPTION 'Invalid parameters: client_id and paystack_ref are required';
  END IF;
  IF p_gross_amount IS NULL OR p_gross_amount <= 0
     OR p_paystack_fee IS NULL OR p_paystack_fee < 0 OR p_paystack_fee > p_gross_amount THEN
    RAISE EXCEPTION 'Invalid financial amounts provided';
  END IF;

  SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
  IF FOUND THEN
    IF v_existing.kind <> 'CLIENT_PAYMENT' OR v_existing.client_id IS DISTINCT FROM p_client_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id,
                              'invoice_number', v_existing.invoice_number);
  END IF;

  SELECT * INTO v_client FROM public.clients WHERE id = p_client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client not found';
  END IF;
  SELECT * INTO v_project FROM public.projects WHERE id = v_client.project_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project not found';
  END IF;
  IF v_project.escrow_enabled THEN
    RAISE EXCEPTION 'Project is escrow-enabled; fund a milestone instead';
  END IF;
  IF p_gross_amount <> v_project.amount THEN
    RAISE EXCEPTION 'Gross amount % does not match project amount %',
      p_gross_amount, v_project.amount;
  END IF;
  IF p_currency IS DISTINCT FROM v_project.currency THEN
    RAISE EXCEPTION 'Currency % does not match project currency %',
      p_currency, v_project.currency;
  END IF;

  SELECT * INTO v_dev FROM public.developers WHERE id = v_project.developer_id;
  v_rate := public.effective_commission(v_dev);
  SELECT s.platform_fee, s.developer_amount INTO v_platform, v_dev_amount
  FROM public.split_payment(p_gross_amount, p_paystack_fee, v_rate) s;

  PERFORM public.set_privileged_write();
  BEGIN
    INSERT INTO public.payments (
      client_id, developer_id, kind, paystack_ref, gross_amount, paystack_fee,
      platform_fee, developer_amount, currency, status, paid_at, invoice_number
    ) VALUES (
      p_client_id, v_project.developer_id, 'CLIENT_PAYMENT', p_paystack_ref,
      p_gross_amount, p_paystack_fee, v_platform, v_dev_amount,
      p_currency, 'SUCCESS', now(), p_invoice_number
    ) RETURNING id INTO v_payment_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
    IF v_existing.kind <> 'CLIENT_PAYMENT' OR v_existing.client_id IS DISTINCT FROM p_client_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id,
                              'invoice_number', v_existing.invoice_number);
  END;

  UPDATE public.clients
  SET status = 'ACTIVE',
      accepted_terms_at = COALESCE(accepted_terms_at, now()),
      subscription_start_date = COALESCE(subscription_start_date, now()),
      next_billing_date = p_next_billing_date,
      paystack_customer_code = COALESCE(p_paystack_customer_code, paystack_customer_code),
      subscription_code = COALESCE(p_subscription_code, subscription_code),
      retry_count = 0,
      updated_at = now()
  WHERE id = p_client_id;

  PERFORM public.credit_developer_balance(
    v_project.developer_id, p_currency, v_dev_amount, true);

  PERFORM public.write_audit('PAYMENT_RECORDED', 'payment', v_payment_id,
    jsonb_build_object('paystack_ref', p_paystack_ref, 'client_id', p_client_id,
                       'gross_amount', p_gross_amount, 'paystack_fee', p_paystack_fee,
                       'platform_fee', v_platform, 'developer_amount', v_dev_amount,
                       'commission_rate', v_rate, 'currency', p_currency));

  RETURN jsonb_build_object('success', true, 'already_processed', false,
                            'payment_id', v_payment_id,
                            'invoice_number', p_invoice_number,
                            'platform_fee', v_platform,
                            'developer_amount', v_dev_amount,
                            'commission_rate', v_rate);
END;
$func$;

-- 5.2 Fund a milestone into escrow hold. No balance credit until release.
CREATE OR REPLACE FUNCTION public.fund_milestone_payment(
  p_milestone_id uuid,
  p_client_id uuid,
  p_paystack_ref text,
  p_gross_amount numeric,
  p_paystack_fee numeric,
  p_currency text,
  p_invoice_number text,
  p_paystack_customer_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
  v_client public.clients%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_existing public.payments%ROWTYPE;
  v_payment_id uuid;
BEGIN
  IF p_milestone_id IS NULL OR p_client_id IS NULL
     OR p_paystack_ref IS NULL OR trim(p_paystack_ref) = '' THEN
    RAISE EXCEPTION 'Invalid parameters: milestone_id, client_id and paystack_ref are required';
  END IF;
  IF p_gross_amount IS NULL OR p_gross_amount <= 0
     OR p_paystack_fee IS NULL OR p_paystack_fee < 0 OR p_paystack_fee > p_gross_amount THEN
    RAISE EXCEPTION 'Invalid financial amounts provided';
  END IF;

  SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
  IF FOUND THEN
    IF v_existing.kind <> 'MILESTONE_FUNDING'
       OR v_existing.milestone_id IS DISTINCT FROM p_milestone_id
       OR v_existing.client_id IS DISTINCT FROM p_client_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id,
                              'milestone_id', p_milestone_id);
  END IF;

  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF v_ms.status <> 'PENDING_FUNDING' THEN
    RAISE EXCEPTION 'Milestone is not awaiting funding (status: %)', v_ms.status;
  END IF;
  IF p_gross_amount <> v_ms.amount THEN
    RAISE EXCEPTION 'Gross amount % does not match milestone amount %',
      p_gross_amount, v_ms.amount;
  END IF;
  IF p_currency IS DISTINCT FROM v_ms.currency THEN
    RAISE EXCEPTION 'Currency % does not match milestone currency %',
      p_currency, v_ms.currency;
  END IF;

  SELECT * INTO v_client FROM public.clients WHERE id = p_client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client not found';
  END IF;
  IF v_client.project_id <> v_ms.project_id
     OR (v_ms.client_id IS NOT NULL AND v_ms.client_id <> p_client_id) THEN
    RAISE EXCEPTION 'Client does not belong to this milestone''s project';
  END IF;
  SELECT * INTO v_project FROM public.projects WHERE id = v_ms.project_id;

  PERFORM public.set_privileged_write();
  BEGIN
    INSERT INTO public.payments (
      client_id, developer_id, milestone_id, kind, paystack_ref, gross_amount,
      paystack_fee, platform_fee, developer_amount, currency, status, paid_at,
      invoice_number
    ) VALUES (
      p_client_id, v_project.developer_id, p_milestone_id, 'MILESTONE_FUNDING',
      p_paystack_ref, p_gross_amount, p_paystack_fee, 0, 0,
      p_currency, 'SUCCESS', now(), p_invoice_number
    ) RETURNING id INTO v_payment_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
    IF v_existing.kind <> 'MILESTONE_FUNDING'
       OR v_existing.milestone_id IS DISTINCT FROM p_milestone_id
       OR v_existing.client_id IS DISTINCT FROM p_client_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id,
                              'milestone_id', p_milestone_id);
  END;

  UPDATE public.milestones
  SET status = 'FUNDED',
      funded_payment_id = v_payment_id,
      client_id = COALESCE(client_id, p_client_id),
      updated_at = now()
  WHERE id = p_milestone_id;

  IF p_paystack_customer_code IS NOT NULL THEN
    UPDATE public.clients
    SET paystack_customer_code = COALESCE(paystack_customer_code, p_paystack_customer_code),
        accepted_terms_at = COALESCE(accepted_terms_at, now()),
        updated_at = now()
    WHERE id = p_client_id;
  END IF;

  PERFORM public.write_audit('MILESTONE_FUNDED', 'milestone', p_milestone_id,
    jsonb_build_object('payment_id', v_payment_id, 'paystack_ref', p_paystack_ref,
                       'client_id', p_client_id, 'gross_amount', p_gross_amount,
                       'paystack_fee', p_paystack_fee, 'currency', p_currency));

  RETURN jsonb_build_object('success', true, 'already_processed', false,
                            'payment_id', v_payment_id,
                            'milestone_id', p_milestone_id, 'status', 'FUNDED');
END;
$func$;

-- 5.3 Plan upgrade purchase. Price validated against admin_settings.
CREATE OR REPLACE FUNCTION public.apply_plan_upgrade(
  p_developer_id uuid,
  p_plan text,
  p_paystack_ref text,
  p_gross_amount numeric,
  p_paystack_fee numeric,
  p_currency text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_dev public.developers%ROWTYPE;
  v_existing public.payments%ROWTYPE;
  v_payment_id uuid;
  v_price numeric;
  v_new_expiry timestamptz;
BEGIN
  IF p_plan NOT IN ('PRO', 'BUSINESS') THEN
    RAISE EXCEPTION 'Invalid plan: %', p_plan;
  END IF;
  IF p_developer_id IS NULL OR p_paystack_ref IS NULL OR trim(p_paystack_ref) = '' THEN
    RAISE EXCEPTION 'Invalid parameters: developer_id and paystack_ref are required';
  END IF;
  IF p_currency IS DISTINCT FROM 'GHS' THEN
    RAISE EXCEPTION 'Plan upgrades are billed in GHS only';
  END IF;
  IF p_paystack_fee IS NULL OR p_paystack_fee < 0 OR p_paystack_fee > p_gross_amount THEN
    RAISE EXCEPTION 'Invalid financial amounts provided';
  END IF;

  SELECT value::numeric INTO v_price FROM public.admin_settings
  WHERE key = CASE p_plan WHEN 'PRO' THEN 'PRO_PLAN_PRICE' ELSE 'BUSINESS_PLAN_PRICE' END;
  IF v_price IS NULL THEN
    RAISE EXCEPTION 'Plan price not configured in admin_settings';
  END IF;
  IF p_gross_amount IS DISTINCT FROM v_price THEN
    RAISE EXCEPTION 'Gross amount % does not match % plan price %',
      p_gross_amount, p_plan, v_price;
  END IF;

  SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
  IF FOUND THEN
    IF v_existing.kind <> 'PLAN_UPGRADE'
       OR v_existing.developer_id IS DISTINCT FROM p_developer_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id);
  END IF;

  SELECT * INTO v_dev FROM public.developers WHERE id = p_developer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Developer not found';
  END IF;

  PERFORM public.set_privileged_write();
  BEGIN
    INSERT INTO public.payments (
      client_id, developer_id, kind, paystack_ref, gross_amount, paystack_fee,
      platform_fee, developer_amount, currency, status, paid_at
    ) VALUES (
      NULL, p_developer_id, 'PLAN_UPGRADE', p_paystack_ref, p_gross_amount,
      p_paystack_fee, p_gross_amount - p_paystack_fee, 0,
      p_currency, 'SUCCESS', now()
    ) RETURNING id INTO v_payment_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_existing FROM public.payments WHERE paystack_ref = p_paystack_ref;
    IF v_existing.kind <> 'PLAN_UPGRADE'
       OR v_existing.developer_id IS DISTINCT FROM p_developer_id
       OR v_existing.gross_amount <> p_gross_amount THEN
      RAISE EXCEPTION 'paystack_ref already used for a different payment';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_processed', true,
                              'payment_id', v_existing.id);
  END;

  -- Renewing the same plan stacks from current expiry; switching plans (or
  -- expired) starts from now.
  v_new_expiry := GREATEST(now(),
                    CASE WHEN v_dev.plan::text = p_plan
                         THEN COALESCE(v_dev.plan_expires_at, now())
                         ELSE now() END)
                  + interval '30 days';

  UPDATE public.developers
  SET plan = p_plan::public.developer_plan,
      commission_rate = public.plan_commission_rate(p_plan),
      plan_expires_at = v_new_expiry,
      plan_payment_ref = p_paystack_ref,
      updated_at = now()
  WHERE id = p_developer_id;

  PERFORM public.write_audit('PLAN_UPGRADED', 'developer', p_developer_id,
    jsonb_build_object('plan', p_plan, 'paystack_ref', p_paystack_ref,
                       'gross_amount', p_gross_amount, 'paystack_fee', p_paystack_fee,
                       'plan_expires_at', v_new_expiry));

  RETURN jsonb_build_object('success', true, 'already_processed', false,
                            'payment_id', v_payment_id, 'plan', p_plan,
                            'plan_expires_at', v_new_expiry);
END;
$func$;

-- 5.4 Reserve the full available balance for a payout (idempotent on key).
-- Funds move available -> reserved so a second payout cannot double-spend.
CREATE OR REPLACE FUNCTION public.reserve_payout(
  p_developer_id uuid,
  p_currency text,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_existing public.payouts%ROWTYPE;
  v_balance public.developer_balances%ROWTYPE;
  v_balance_found boolean;
  v_payout_id uuid;
BEGIN
  IF p_developer_id IS NULL OR p_idempotency_key IS NULL
     OR trim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'Invalid parameters: developer_id and idempotency_key are required';
  END IF;
  IF p_currency NOT IN ('GHS','NGN','USD','KES') THEN
    RAISE EXCEPTION 'Unsupported currency: %', p_currency;
  END IF;

  SELECT * INTO v_existing FROM public.payouts
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.developer_id <> p_developer_id
       OR v_existing.currency <> p_currency THEN
      RAISE EXCEPTION 'idempotency_key already used for a different payout';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_existed', true,
                              'payout_id', v_existing.id,
                              'amount', v_existing.amount,
                              'currency', v_existing.currency,
                              'status', v_existing.status);
  END IF;

  SELECT * INTO v_balance FROM public.developer_balances
  WHERE developer_id = p_developer_id AND currency = p_currency
  FOR UPDATE;
  v_balance_found := FOUND;

  -- Re-check under the balance lock: a concurrent reserve with the same key
  -- may have committed while we waited, draining available to 0.
  SELECT * INTO v_existing FROM public.payouts
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.developer_id <> p_developer_id
       OR v_existing.currency <> p_currency THEN
      RAISE EXCEPTION 'idempotency_key already used for a different payout';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_existed', true,
                              'payout_id', v_existing.id,
                              'amount', v_existing.amount,
                              'currency', v_existing.currency,
                              'status', v_existing.status);
  END IF;

  IF NOT v_balance_found OR v_balance.available <= 0 THEN
    RAISE EXCEPTION 'No available % balance to pay out', p_currency;
  END IF;

  PERFORM public.set_privileged_write();
  BEGIN
    UPDATE public.developer_balances
    SET available = available - v_balance.available,
        reserved = reserved + v_balance.available,
        updated_at = now()
    WHERE developer_id = p_developer_id AND currency = p_currency;

    INSERT INTO public.payouts (
      developer_id, amount, currency, status, initiated_at,
      idempotency_key, reference
    ) VALUES (
      p_developer_id, v_balance.available, p_currency, 'PENDING', now(),
      p_idempotency_key, p_idempotency_key
    ) RETURNING id INTO v_payout_id;
  EXCEPTION WHEN unique_violation THEN
    -- Concurrent reserve with the same key won; our balance move rolls back
    -- with this subtransaction, so funds are reserved exactly once.
    SELECT * INTO v_existing FROM public.payouts
    WHERE idempotency_key = p_idempotency_key;
    IF v_existing.developer_id <> p_developer_id
       OR v_existing.currency <> p_currency THEN
      RAISE EXCEPTION 'idempotency_key already used for a different payout';
    END IF;
    RETURN jsonb_build_object('success', true, 'already_existed', true,
                              'payout_id', v_existing.id,
                              'amount', v_existing.amount,
                              'currency', v_existing.currency,
                              'status', v_existing.status);
  END;

  IF p_currency = 'GHS' THEN
    PERFORM public.sync_ghs_mirror(p_developer_id);
  END IF;

  PERFORM public.write_audit('PAYOUT_RESERVED', 'payout', v_payout_id,
    jsonb_build_object('developer_id', p_developer_id, 'amount', v_balance.available,
                       'currency', p_currency, 'idempotency_key', p_idempotency_key));

  RETURN jsonb_build_object('success', true, 'already_existed', false,
                            'payout_id', v_payout_id,
                            'amount', v_balance.available,
                            'currency', p_currency, 'status', 'PENDING');
END;
$func$;

-- 5.5 Settle a reserved payout from the Paystack transfer outcome.
-- Terminal payouts (SUCCESS/FAILED) are idempotent no-ops.
CREATE OR REPLACE FUNCTION public.settle_payout(
  p_payout_id uuid,
  p_outcome text,
  p_transfer_code text DEFAULT NULL,
  p_transfer_id text DEFAULT NULL,
  p_failure_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_payout public.payouts%ROWTYPE;
  v_reserved numeric;
BEGIN
  IF p_outcome NOT IN ('SUCCESS', 'FAILED', 'PROCESSING') THEN
    RAISE EXCEPTION 'Invalid outcome: %', p_outcome;
  END IF;

  SELECT * INTO v_payout FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout not found';
  END IF;
  IF v_payout.status IN ('SUCCESS', 'FAILED') THEN
    RETURN jsonb_build_object('success', true, 'already_terminal', true,
                              'payout_id', v_payout.id,
                              'status', v_payout.status,
                              'amount', v_payout.amount,
                              'currency', v_payout.currency);
  END IF;

  PERFORM public.set_privileged_write();

  IF p_outcome IN ('SUCCESS', 'FAILED') THEN
    SELECT reserved INTO v_reserved FROM public.developer_balances
    WHERE developer_id = v_payout.developer_id AND currency = v_payout.currency
    FOR UPDATE;
    IF NOT FOUND OR v_reserved < v_payout.amount THEN
      RAISE EXCEPTION 'Reserved balance inconsistent for payout % (reserved %, amount %)',
        p_payout_id, v_reserved, v_payout.amount;
    END IF;
  END IF;

  IF p_outcome = 'PROCESSING' THEN
    UPDATE public.payouts
    SET status = 'PROCESSING',
        paystack_transfer_code = COALESCE(p_transfer_code, paystack_transfer_code),
        paystack_transfer_id = COALESCE(p_transfer_id, paystack_transfer_id)
    WHERE id = p_payout_id;
  ELSIF p_outcome = 'SUCCESS' THEN
    UPDATE public.developer_balances
    SET reserved = reserved - v_payout.amount, updated_at = now()
    WHERE developer_id = v_payout.developer_id AND currency = v_payout.currency;
    UPDATE public.payouts
    SET status = 'SUCCESS',
        completed_at = now(),
        paystack_transfer_code = COALESCE(p_transfer_code, paystack_transfer_code),
        paystack_transfer_id = COALESCE(p_transfer_id, paystack_transfer_id)
    WHERE id = p_payout_id;
  ELSE -- FAILED: return reserved funds to available
    UPDATE public.developer_balances
    SET reserved = reserved - v_payout.amount,
        available = available + v_payout.amount,
        updated_at = now()
    WHERE developer_id = v_payout.developer_id AND currency = v_payout.currency;
    UPDATE public.payouts
    SET status = 'FAILED',
        completed_at = now(),
        failure_reason = p_failure_reason,
        paystack_transfer_code = COALESCE(p_transfer_code, paystack_transfer_code),
        paystack_transfer_id = COALESCE(p_transfer_id, paystack_transfer_id)
    WHERE id = p_payout_id;
  END IF;

  IF v_payout.currency = 'GHS' THEN
    PERFORM public.sync_ghs_mirror(v_payout.developer_id);
  END IF;

  PERFORM public.write_audit('PAYOUT_SETTLED', 'payout', p_payout_id,
    jsonb_build_object('outcome', p_outcome, 'amount', v_payout.amount,
                       'currency', v_payout.currency,
                       'transfer_code', p_transfer_code,
                       'failure_reason', p_failure_reason));

  RETURN jsonb_build_object('success', true, 'already_terminal', false,
                            'payout_id', p_payout_id, 'status', p_outcome,
                            'amount', v_payout.amount,
                            'currency', v_payout.currency);
END;
$func$;

-- Shared clawback: reverse a credited payment's developer_amount.
-- Returns amount clawed back (0 if already clawed back via dispute).
CREATE OR REPLACE FUNCTION public.clawback_payment(p_payment public.payments)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_developer_id uuid := p_payment.developer_id;
BEGIN
  IF p_payment.dispute_clawed_back OR p_payment.developer_amount <= 0 THEN
    RETURN 0;
  END IF;
  IF v_developer_id IS NULL AND p_payment.client_id IS NOT NULL THEN
    SELECT pr.developer_id INTO v_developer_id
    FROM public.clients c JOIN public.projects pr ON pr.id = c.project_id
    WHERE c.id = p_payment.client_id;
  END IF;
  IF v_developer_id IS NULL THEN
    RAISE EXCEPTION 'Cannot claw back payment %: developer unknown', p_payment.id;
  END IF;
  PERFORM public.credit_developer_balance(
    v_developer_id, p_payment.currency, -p_payment.developer_amount, true);
  RETURN p_payment.developer_amount;
END;
$func$;

REVOKE ALL ON FUNCTION public.clawback_payment(public.payments) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clawback_payment(public.payments) TO service_role;

-- 5.6 Paystack refund webhook. Idempotent.
CREATE OR REPLACE FUNCTION public.handle_payment_refund(
  p_paystack_ref text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_ms public.milestones%ROWTYPE;
  v_clawed numeric := 0;
BEGIN
  SELECT * INTO v_payment FROM public.payments
  WHERE paystack_ref = p_paystack_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found for ref %', p_paystack_ref;
  END IF;
  IF v_payment.status = 'REFUNDED' THEN
    RETURN jsonb_build_object('success', true, 'already_refunded', true,
                              'payment_id', v_payment.id, 'clawed_back', 0);
  END IF;

  PERFORM public.set_privileged_write();

  IF v_payment.kind = 'PLAN_UPGRADE' THEN
    UPDATE public.developers
    SET plan = 'FREE', commission_rate = 3.0,
        plan_expires_at = NULL, plan_payment_ref = NULL, updated_at = now()
    WHERE id = v_payment.developer_id AND plan_payment_ref = p_paystack_ref;
  ELSIF v_payment.kind = 'MILESTONE_FUNDING' AND v_payment.milestone_id IS NOT NULL THEN
    SELECT * INTO v_ms FROM public.milestones
    WHERE id = v_payment.milestone_id FOR UPDATE;
    IF FOUND THEN
      IF v_ms.status = 'RELEASED' THEN
        v_clawed := public.clawback_payment(v_payment);
      END IF;
      -- Unreleased escrow was never credited: no clawback.
      IF v_ms.status <> 'REFUNDED' THEN
        UPDATE public.milestones
        SET status = 'REFUNDED', refunded_at = now(), updated_at = now()
        WHERE id = v_ms.id;
      END IF;
    END IF;
  ELSE -- CLIENT_PAYMENT
    IF v_payment.status = 'SUCCESS' THEN
      v_clawed := public.clawback_payment(v_payment);
    END IF;
  END IF;

  UPDATE public.payments
  SET status = 'REFUNDED', refunded_at = now()
  WHERE id = v_payment.id;

  PERFORM public.write_audit('PAYMENT_REFUNDED', 'payment', v_payment.id,
    jsonb_build_object('paystack_ref', p_paystack_ref, 'kind', v_payment.kind,
                       'reason', p_reason, 'clawed_back', v_clawed,
                       'currency', v_payment.currency));

  RETURN jsonb_build_object('success', true, 'already_refunded', false,
                            'payment_id', v_payment.id, 'clawed_back', v_clawed);
END;
$func$;

-- 5.7 Paystack dispute webhook.
-- CREATED: claw back credited funds immediately (flag prevents double
-- clawback), freeze unreleased milestone as DISPUTED, payment stays SUCCESS.
-- RESOLVED_WON: re-credit and unfreeze. RESOLVED_LOST: final refund.
CREATE OR REPLACE FUNCTION public.handle_payment_dispute(
  p_paystack_ref text,
  p_phase text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_ms public.milestones%ROWTYPE;
  v_clawed numeric := 0;
  v_recredited numeric := 0;
BEGIN
  IF p_phase NOT IN ('CREATED', 'RESOLVED_WON', 'RESOLVED_LOST') THEN
    RAISE EXCEPTION 'Invalid dispute phase: %', p_phase;
  END IF;

  SELECT * INTO v_payment FROM public.payments
  WHERE paystack_ref = p_paystack_ref FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found for ref %', p_paystack_ref;
  END IF;

  PERFORM public.set_privileged_write();

  IF p_phase = 'RESOLVED_LOST' THEN
    RETURN public.handle_payment_refund(p_paystack_ref, 'dispute resolved against platform');
  END IF;

  IF p_phase = 'CREATED' THEN
    IF v_payment.status = 'REFUNDED' THEN
      RETURN jsonb_build_object('success', true, 'already_refunded', true,
                                'payment_id', v_payment.id);
    END IF;
    IF v_payment.kind = 'MILESTONE_FUNDING' AND v_payment.milestone_id IS NOT NULL THEN
      SELECT * INTO v_ms FROM public.milestones
      WHERE id = v_payment.milestone_id FOR UPDATE;
      IF FOUND AND v_ms.status IN ('FUNDED', 'DELIVERED') THEN
        UPDATE public.milestones
        SET status = 'DISPUTED', dispute_reason = 'Paystack dispute',
            updated_at = now()
        WHERE id = v_ms.id;
      ELSIF FOUND AND v_ms.status = 'RELEASED' THEN
        v_clawed := public.clawback_payment(v_payment);
      END IF;
    ELSIF v_payment.kind = 'CLIENT_PAYMENT' AND v_payment.status = 'SUCCESS' THEN
      v_clawed := public.clawback_payment(v_payment);
    ELSIF v_payment.kind = 'PLAN_UPGRADE' THEN
      -- Chargeback on a plan purchase: revoke the plan immediately.
      -- If the dispute is won, an admin re-grants via admin_set_plan.
      UPDATE public.developers
      SET plan = 'FREE', commission_rate = 3.0,
          plan_expires_at = NULL, plan_payment_ref = NULL, updated_at = now()
      WHERE id = v_payment.developer_id AND plan_payment_ref = p_paystack_ref;
    END IF;
    UPDATE public.payments
    SET disputed_at = COALESCE(disputed_at, now()),
        dispute_clawed_back = dispute_clawed_back OR (v_clawed > 0)
    WHERE id = v_payment.id;
  ELSE -- RESOLVED_WON
    IF v_payment.dispute_clawed_back AND v_payment.developer_amount > 0 THEN
      DECLARE
        v_developer_id uuid := v_payment.developer_id;
      BEGIN
        IF v_developer_id IS NULL AND v_payment.client_id IS NOT NULL THEN
          SELECT pr.developer_id INTO v_developer_id
          FROM public.clients c JOIN public.projects pr ON pr.id = c.project_id
          WHERE c.id = v_payment.client_id;
        END IF;
        IF v_developer_id IS NULL THEN
          RAISE EXCEPTION 'Cannot re-credit payment %: developer unknown', v_payment.id;
        END IF;
        PERFORM public.credit_developer_balance(
          v_developer_id, v_payment.currency,
          v_payment.developer_amount, true);
      END;
      v_recredited := v_payment.developer_amount;
    END IF;
    UPDATE public.payments
    SET disputed_at = NULL, dispute_clawed_back = false
    WHERE id = v_payment.id;
    IF v_payment.kind = 'MILESTONE_FUNDING' AND v_payment.milestone_id IS NOT NULL THEN
      SELECT * INTO v_ms FROM public.milestones
      WHERE id = v_payment.milestone_id FOR UPDATE;
      -- Only unfreeze disputes this webhook froze, not client token disputes.
      IF FOUND AND v_ms.status = 'DISPUTED'
         AND v_ms.dispute_reason = 'Paystack dispute' THEN
        UPDATE public.milestones
        SET status = CASE WHEN delivered_at IS NOT NULL THEN 'DELIVERED' ELSE 'FUNDED' END,
            dispute_reason = NULL, updated_at = now()
        WHERE id = v_ms.id;
      END IF;
    END IF;
  END IF;

  PERFORM public.write_audit('PAYMENT_DISPUTE_' || p_phase, 'payment', v_payment.id,
    jsonb_build_object('paystack_ref', p_paystack_ref, 'kind', v_payment.kind,
                       'clawed_back', v_clawed, 'recredited', v_recredited,
                       'currency', v_payment.currency));

  RETURN jsonb_build_object('success', true, 'payment_id', v_payment.id,
                            'phase', p_phase, 'clawed_back', v_clawed,
                            'recredited', v_recredited);
END;
$func$;

-- 5.8 Mark a milestone refunded after the Paystack refund is confirmed
-- (e.g. admin approved REFUND_PENDING and the edge function refunded).
CREATE OR REPLACE FUNCTION public.mark_milestone_refunded(p_milestone_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_clawed numeric := 0;
BEGIN
  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF v_ms.status = 'REFUNDED' THEN
    RETURN jsonb_build_object('success', true, 'already_refunded', true,
                              'milestone_id', v_ms.id, 'clawed_back', 0);
  END IF;
  IF v_ms.funded_payment_id IS NULL THEN
    RAISE EXCEPTION 'Milestone was never funded; nothing to refund';
  END IF;

  PERFORM public.set_privileged_write();
  SELECT * INTO v_payment FROM public.payments
  WHERE id = v_ms.funded_payment_id FOR UPDATE;

  IF v_ms.status = 'RELEASED' AND FOUND AND v_payment.status <> 'REFUNDED' THEN
    v_clawed := public.clawback_payment(v_payment);
  END IF;

  UPDATE public.milestones
  SET status = 'REFUNDED', refunded_at = now(), updated_at = now()
  WHERE id = v_ms.id;
  UPDATE public.payments
  SET status = 'REFUNDED', refunded_at = COALESCE(refunded_at, now())
  WHERE id = v_ms.funded_payment_id;

  PERFORM public.write_audit('MILESTONE_REFUNDED', 'milestone', v_ms.id,
    jsonb_build_object('payment_id', v_ms.funded_payment_id,
                       'clawed_back', v_clawed));

  RETURN jsonb_build_object('success', true, 'already_refunded', false,
                            'milestone_id', v_ms.id, 'clawed_back', v_clawed);
END;
$func$;

-- 5.9 Legacy payout RPC: disabled. Use reserve_payout + settle_payout.
CREATE OR REPLACE FUNCTION public.execute_developer_payout(
  p_developer_id UUID,
  p_transfer_code TEXT,
  p_transfer_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
BEGIN
  RAISE EXCEPTION 'deprecated: use reserve_payout/settle_payout';
END;
$func$;

REVOKE ALL ON FUNCTION public.record_successful_payment(UUID, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fund_milestone_payment(uuid, uuid, text, numeric, numeric, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_plan_upgrade(uuid, text, text, numeric, numeric, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_payout(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_payout(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_payment_refund(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_payment_dispute(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_milestone_refunded(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.execute_developer_payout(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_successful_payment(UUID, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.fund_milestone_payment(uuid, uuid, text, numeric, numeric, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_plan_upgrade(uuid, text, text, numeric, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_payout(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_payout(uuid, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.handle_payment_refund(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.handle_payment_dispute(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_milestone_refunded(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.execute_developer_payout(UUID, TEXT, TEXT) TO service_role;

-- =========================================================================
-- 6. AUTHENTICATED RPCs (developer / admin)
-- =========================================================================

CREATE OR REPLACE FUNCTION public.deliver_milestone(p_milestone_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
  v_project public.projects%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;
  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  SELECT * INTO v_project FROM public.projects WHERE id = v_ms.project_id;
  IF v_project.developer_id IS DISTINCT FROM get_developer_id(auth.uid())
     AND get_user_role(auth.uid()) <> 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: not your milestone';
  END IF;
  IF v_ms.status = 'DELIVERED' THEN
    RETURN jsonb_build_object('success', true, 'already_delivered', true,
                              'milestone_id', v_ms.id, 'status', 'DELIVERED');
  END IF;
  IF v_ms.status <> 'FUNDED' THEN
    RAISE EXCEPTION 'Milestone cannot be delivered from status %', v_ms.status;
  END IF;

  PERFORM public.set_privileged_write();
  UPDATE public.milestones
  SET status = 'DELIVERED', delivered_at = now(), updated_at = now()
  WHERE id = p_milestone_id;

  PERFORM public.write_audit('MILESTONE_DELIVERED', 'milestone', p_milestone_id, '{}'::jsonb);
  RETURN jsonb_build_object('success', true, 'already_delivered', false,
                            'milestone_id', p_milestone_id, 'status', 'DELIVERED');
END;
$func$;

CREATE OR REPLACE FUNCTION public.admin_adjust_balance(
  p_developer_id uuid,
  p_currency text,
  p_amount numeric,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_available numeric;
BEGIN
  IF NOT public.is_admin_or_service() THEN
    RAISE EXCEPTION 'Unauthorized: admin only';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'Adjustment amount must be non-zero';
  END IF;
  IF p_currency NOT IN ('GHS','NGN','USD','KES') THEN
    RAISE EXCEPTION 'Unsupported currency: %', p_currency;
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'A reason is required for balance adjustments';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.developers WHERE id = p_developer_id) THEN
    RAISE EXCEPTION 'Developer not found';
  END IF;

  PERFORM public.credit_developer_balance(p_developer_id, p_currency, p_amount, false);

  SELECT available INTO v_available FROM public.developer_balances
  WHERE developer_id = p_developer_id AND currency = p_currency;

  PERFORM public.write_audit('ADMIN_BALANCE_ADJUSTMENT', 'developer', p_developer_id,
    jsonb_build_object('currency', p_currency, 'amount', p_amount,
                       'reason', p_reason, 'available_after', v_available));

  RETURN jsonb_build_object('success', true, 'developer_id', p_developer_id,
                            'currency', p_currency, 'available', v_available);
END;
$func$;

CREATE OR REPLACE FUNCTION public.admin_set_plan(
  p_developer_id uuid,
  p_plan text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_expiry timestamptz;
BEGIN
  IF NOT public.is_admin_or_service() THEN
    RAISE EXCEPTION 'Unauthorized: admin only';
  END IF;
  IF p_plan NOT IN ('FREE', 'PRO', 'BUSINESS') THEN
    RAISE EXCEPTION 'Invalid plan: %', p_plan;
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'A reason is required for plan changes';
  END IF;

  v_expiry := CASE WHEN p_plan = 'FREE' THEN NULL ELSE now() + interval '30 days' END;

  PERFORM public.set_privileged_write();
  UPDATE public.developers
  SET plan = p_plan::public.developer_plan,
      commission_rate = public.plan_commission_rate(p_plan),
      plan_expires_at = v_expiry,
      plan_payment_ref = CASE WHEN p_plan = 'FREE' THEN NULL ELSE plan_payment_ref END,
      updated_at = now()
  WHERE id = p_developer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Developer not found';
  END IF;

  PERFORM public.write_audit('ADMIN_PLAN_SET', 'developer', p_developer_id,
    jsonb_build_object('plan', p_plan, 'reason', p_reason,
                       'plan_expires_at', v_expiry));

  RETURN jsonb_build_object('success', true, 'developer_id', p_developer_id,
                            'plan', p_plan, 'plan_expires_at', v_expiry);
END;
$func$;

-- Resolve a disputed milestone. RELEASE credits the developer immediately
-- (same math as client approval). REFUND_PENDING records the decision and
-- leaves the milestone DISPUTED; the edge function performs the Paystack
-- refund and then calls mark_milestone_refunded.
CREATE OR REPLACE FUNCTION public.admin_resolve_dispute(
  p_milestone_id uuid,
  p_outcome text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
  v_result jsonb;
BEGIN
  IF NOT public.is_admin_or_service() THEN
    RAISE EXCEPTION 'Unauthorized: admin only';
  END IF;
  IF p_outcome NOT IN ('RELEASE', 'REFUND_PENDING') THEN
    RAISE EXCEPTION 'Invalid outcome: % (use RELEASE or REFUND_PENDING)', p_outcome;
  END IF;

  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF v_ms.status = 'RELEASED' AND p_outcome = 'RELEASE' THEN
    RETURN jsonb_build_object('success', true, 'already_released', true,
                              'milestone_id', v_ms.id, 'status', 'RELEASED',
                              'needs_refund', false);
  END IF;
  IF v_ms.status <> 'DISPUTED' THEN
    RAISE EXCEPTION 'Milestone is not disputed (status: %)', v_ms.status;
  END IF;

  IF p_outcome = 'RELEASE' THEN
    v_result := public.release_milestone_internal(p_milestone_id, ARRAY['DISPUTED']);
    PERFORM public.write_audit('ADMIN_DISPUTE_RELEASED', 'milestone', p_milestone_id,
      jsonb_build_object('dispute_reason', v_ms.dispute_reason));
    RETURN v_result || jsonb_build_object('needs_refund', false);
  END IF;

  PERFORM public.write_audit('ADMIN_DISPUTE_REFUND_PENDING', 'milestone', p_milestone_id,
    jsonb_build_object('dispute_reason', v_ms.dispute_reason,
                       'funded_payment_id', v_ms.funded_payment_id));
  RETURN jsonb_build_object('success', true, 'milestone_id', p_milestone_id,
                            'status', 'DISPUTED', 'needs_refund', true);
END;
$func$;

REVOKE ALL ON FUNCTION public.deliver_milestone(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_adjust_balance(uuid, text, numeric, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_set_plan(uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_resolve_dispute(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deliver_milestone(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_adjust_balance(uuid, text, numeric, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_plan(uuid, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_resolve_dispute(uuid, text) TO authenticated, service_role;

-- =========================================================================
-- 7. ANON TOKEN RPCs (client portal; token is the authorization)
-- =========================================================================

-- Verify a portal token belongs to a client of the milestone's project
-- (and to the milestone's client, when one is assigned).
CREATE OR REPLACE FUNCTION public.milestone_token_client(
  p_portal_token text, p_milestone public.milestones
)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $func$
  SELECT c.id FROM public.clients c
  WHERE c.portal_token = p_portal_token
    AND c.project_id = p_milestone.project_id
    AND (p_milestone.client_id IS NULL OR c.id = p_milestone.client_id)
  LIMIT 1;
$func$;

REVOKE ALL ON FUNCTION public.milestone_token_client(text, public.milestones) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.milestone_token_client(text, public.milestones) TO service_role;

-- Client approves delivered work: escrow releases to the developer.
CREATE OR REPLACE FUNCTION public.approve_milestone_by_token(
  p_portal_token text,
  p_milestone_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
BEGIN
  IF p_portal_token IS NULL OR trim(p_portal_token) = '' OR p_milestone_id IS NULL THEN
    RAISE EXCEPTION 'Invalid parameters: portal token and milestone id are required';
  END IF;
  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF public.milestone_token_client(p_portal_token, v_ms) IS NULL THEN
    RAISE EXCEPTION 'Invalid portal token for this milestone';
  END IF;
  -- DELIVERED only: the developer must mark delivery first. RELEASED is an
  -- idempotent success inside release_milestone_internal.
  RETURN public.release_milestone_internal(p_milestone_id, ARRAY['DELIVERED']);
END;
$func$;

CREATE OR REPLACE FUNCTION public.dispute_milestone_by_token(
  p_portal_token text,
  p_milestone_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_ms public.milestones%ROWTYPE;
BEGIN
  IF p_portal_token IS NULL OR trim(p_portal_token) = '' OR p_milestone_id IS NULL THEN
    RAISE EXCEPTION 'Invalid parameters: portal token and milestone id are required';
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'A dispute reason is required';
  END IF;
  SELECT * INTO v_ms FROM public.milestones WHERE id = p_milestone_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Milestone not found';
  END IF;
  IF public.milestone_token_client(p_portal_token, v_ms) IS NULL THEN
    RAISE EXCEPTION 'Invalid portal token for this milestone';
  END IF;
  IF v_ms.status = 'DISPUTED' THEN
    RETURN jsonb_build_object('success', true, 'already_disputed', true,
                              'milestone_id', v_ms.id, 'status', 'DISPUTED');
  END IF;
  IF v_ms.status NOT IN ('FUNDED', 'DELIVERED') THEN
    RAISE EXCEPTION 'Milestone cannot be disputed from status %', v_ms.status;
  END IF;

  PERFORM public.set_privileged_write();
  UPDATE public.milestones
  SET status = 'DISPUTED', dispute_reason = p_reason, updated_at = now()
  WHERE id = p_milestone_id;

  PERFORM public.write_audit('MILESTONE_DISPUTED_BY_CLIENT', 'milestone',
    p_milestone_id, jsonb_build_object('reason', p_reason));

  RETURN jsonb_build_object('success', true, 'already_disputed', false,
                            'milestone_id', p_milestone_id, 'status', 'DISPUTED');
END;
$func$;

REVOKE ALL ON FUNCTION public.approve_milestone_by_token(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dispute_milestone_by_token(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.approve_milestone_by_token(text, uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispute_milestone_by_token(text, uuid, text) TO anon, authenticated;

-- =========================================================================
-- 8. SANITIZED TOKEN READ RPCs + CANCEL (replace 00004/00005 versions)
-- =========================================================================

CREATE OR REPLACE FUNCTION public.sanitized_client_json(p_client public.clients)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $func$
  SELECT jsonb_build_object(
    'id', p_client.id,
    'name', p_client.name,
    'email', p_client.email,
    'status', p_client.status,
    'next_billing_date', p_client.next_billing_date,
    'subscription_start_date', p_client.subscription_start_date
  );
$func$;

CREATE OR REPLACE FUNCTION public.sanitized_project_json(p_project public.projects)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $func$
  SELECT jsonb_build_object(
    'id', p_project.id,
    'name', p_project.name,
    'description', p_project.description,
    'currency', p_project.currency,
    'billing_cycle', p_project.billing_cycle,
    'amount', p_project.amount,
    'escrow_enabled', p_project.escrow_enabled,
    'client_can_cancel', p_project.client_can_cancel,
    'cancel_lock_months', p_project.cancel_lock_months,
    'cancel_policy', p_project.cancel_policy,
    'brand_color', p_project.brand_color,
    'is_active', p_project.is_active
  );
$func$;

CREATE OR REPLACE FUNCTION public.sanitized_milestone_json(p_ms public.milestones)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $func$
  SELECT jsonb_build_object(
    'id', p_ms.id,
    'project_id', p_ms.project_id,
    'client_id', p_ms.client_id,
    'title', p_ms.title,
    'description', p_ms.description,
    'amount', p_ms.amount,
    'currency', p_ms.currency,
    'status', p_ms.status,
    'sort_order', p_ms.sort_order,
    'due_date', p_ms.due_date,
    'dispute_reason', p_ms.dispute_reason,
    'delivered_at', p_ms.delivered_at,
    'approved_at', p_ms.approved_at,
    'released_at', p_ms.released_at,
    'refunded_at', p_ms.refunded_at,
    'created_at', p_ms.created_at,
    'updated_at', p_ms.updated_at
  );
$func$;

-- Milestones visible to a client: theirs, or unassigned on their project.
CREATE OR REPLACE FUNCTION public.client_milestones_json(
  p_project_id uuid, p_client_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $func$
  SELECT COALESCE(
    jsonb_agg(public.sanitized_milestone_json(m)
              ORDER BY m.sort_order, m.created_at),
    '[]'::jsonb)
  FROM public.milestones m
  WHERE m.project_id = p_project_id
    AND (m.client_id IS NULL OR m.client_id = p_client_id);
$func$;

REVOKE ALL ON FUNCTION public.sanitized_client_json(public.clients) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sanitized_project_json(public.projects) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sanitized_milestone_json(public.milestones) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.client_milestones_json(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sanitized_client_json(public.clients) TO service_role;
GRANT EXECUTE ON FUNCTION public.sanitized_project_json(public.projects) TO service_role;
GRANT EXECUTE ON FUNCTION public.sanitized_milestone_json(public.milestones) TO service_role;
GRANT EXECUTE ON FUNCTION public.client_milestones_json(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.get_portal_details(p_portal_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_client public.clients%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_payments jsonb;
BEGIN
  IF p_portal_token IS NULL OR trim(p_portal_token) = '' THEN
    RETURN jsonb_build_object('error', 'Token is required');
  END IF;

  SELECT * INTO v_client FROM public.clients
  WHERE portal_token = p_portal_token LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'INVALID_TOKEN');
  END IF;

  SELECT * INTO v_project FROM public.projects WHERE id = v_client.project_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'PROJECT_NOT_FOUND');
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', p.id,
           'invoice_number', p.invoice_number,
           'gross_amount', p.gross_amount,
           'currency', p.currency,
           'status', p.status,
           'paid_at', p.paid_at,
           'created_at', p.created_at,
           'kind', p.kind,
           'milestone_id', p.milestone_id
         ) ORDER BY p.created_at DESC), '[]'::jsonb)
  INTO v_payments
  FROM public.payments p
  WHERE p.client_id = v_client.id;

  RETURN jsonb_build_object(
    'client', public.sanitized_client_json(v_client),
    'project', public.sanitized_project_json(v_project),
    'payments', v_payments,
    'milestones', public.client_milestones_json(v_project.id, v_client.id)
  );
END;
$func$;

CREATE OR REPLACE FUNCTION public.get_payment_checkout_details(p_payment_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_client public.clients%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_dev public.developers%ROWTYPE;
BEGIN
  IF p_payment_token IS NULL OR trim(p_payment_token) = '' THEN
    RETURN jsonb_build_object('error', 'Token is required');
  END IF;

  SELECT * INTO v_client FROM public.clients
  WHERE payment_link_token = p_payment_token LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'INVALID_LINK');
  END IF;

  SELECT * INTO v_project FROM public.projects WHERE id = v_client.project_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'PROJECT_NOT_FOUND');
  END IF;

  SELECT * INTO v_dev FROM public.developers WHERE id = v_project.developer_id;

  RETURN jsonb_build_object(
    'client', public.sanitized_client_json(v_client)
              || jsonb_build_object('project_id', v_client.project_id),
    'project', public.sanitized_project_json(v_project),
    'developer', jsonb_build_object(
      'id', v_dev.id,
      'name', v_dev.name,
      'business_name', v_dev.business_name,
      'logo_url', v_dev.logo_url
    ),
    'milestones', public.client_milestones_json(v_project.id, v_client.id)
  );
END;
$func$;

-- Cancel via portal token, now honoring client_can_cancel and the
-- cancel-lock period measured from subscription_start_date.
CREATE OR REPLACE FUNCTION public.cancel_subscription_by_token(
  p_portal_token TEXT,
  p_client_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_client public.clients%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_unlock_at timestamptz;
BEGIN
  IF p_portal_token IS NULL OR trim(p_portal_token) = '' OR p_client_id IS NULL THEN
    RAISE EXCEPTION 'Invalid parameters: portal token and client id are required';
  END IF;

  SELECT * INTO v_client FROM public.clients WHERE id = p_client_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client not found';
  END IF;
  IF v_client.portal_token IS DISTINCT FROM p_portal_token THEN
    RAISE EXCEPTION 'Invalid portal token';
  END IF;
  IF v_client.status = 'CANCELLED' THEN
    RETURN jsonb_build_object('success', true, 'already_cancelled', true);
  END IF;

  SELECT * INTO v_project FROM public.projects WHERE id = v_client.project_id;
  IF NOT v_project.client_can_cancel THEN
    RAISE EXCEPTION 'Cancellation is not permitted for this project';
  END IF;
  IF v_project.cancel_lock_months > 0 AND v_client.subscription_start_date IS NOT NULL THEN
    v_unlock_at := v_client.subscription_start_date
                   + make_interval(months => v_project.cancel_lock_months);
    IF now() < v_unlock_at THEN
      RAISE EXCEPTION 'Subscription is locked until %', v_unlock_at;
    END IF;
  END IF;

  UPDATE public.clients
  SET status = 'CANCELLED', updated_at = now()
  WHERE id = p_client_id;

  PERFORM public.write_audit('SUBSCRIPTION_CANCELLED_BY_CLIENT', 'client',
    p_client_id, '{}'::jsonb);

  RETURN jsonb_build_object('success', true, 'already_cancelled', false);
END;
$func$;

REVOKE ALL ON FUNCTION public.get_portal_details(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payment_checkout_details(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_subscription_by_token(TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_portal_details(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_payment_checkout_details(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_subscription_by_token(TEXT, UUID) TO anon, authenticated;

-- =========================================================================
-- 9. FINAL GRANT HYGIENE
-- =========================================================================
-- service_role bypasses RLS but still needs table privileges in some setups.
GRANT ALL ON TABLE public.milestones, public.developer_balances, public.audit_log
  TO service_role;
-- Authenticated developers manage their own milestones via RLS above; make
-- sure no stray anon grants remain on the new tables.
REVOKE ALL ON TABLE public.milestones, public.developer_balances, public.audit_log
  FROM PUBLIC, anon;
