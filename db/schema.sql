-- =====================================================
-- Modaafa Database Schema
-- PostgreSQL 15+ (Supabase)
-- =====================================================

-- Required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- =====================================================
-- USERS & BUSINESSES
-- =====================================================

CREATE TABLE IF NOT EXISTS users (
  -- Mirrors auth.users. The FK guarantees an out-of-band auth deletion
  -- cascades through the whole tenant tree (see 20260722 migration).
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  phone TEXT,
  preferred_lang TEXT DEFAULT 'ar' CHECK (preferred_lang IN ('ar', 'en')),
  avatar_url TEXT,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One workspace per user. Without this a double submit created a second
  -- business row and every reader (which takes the newest) stopped seeing
  -- the linked ad accounts — the "returning user sent back to onboarding" bug.
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sector TEXT,
  website TEXT,
  target_regions TEXT[] DEFAULT '{}',
  primary_goal TEXT CHECK (primary_goal IN ('conversions', 'leads', 'traffic', 'awareness')),
  monthly_budget INT,
  context_summary TEXT,
  scraped_products JSONB,
  brand_voice JSONB,
  -- Server-validated per-user preference. The browser cookie is still
  -- cleared on sign-out, while this value restores the same account after
  -- the owner signs in again or moves to another device.
  selected_google_ads_customer_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_businesses_user ON businesses(user_id);

-- =====================================================
-- GOOGLE ADS ACCOUNTS
-- =====================================================

CREATE TABLE IF NOT EXISTS google_ads_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  customer_name TEXT,
  manager_id TEXT,
  refresh_token_encrypted TEXT NOT NULL,
  -- `status` is the LINK state inside Modaafa. `google_status` is what
  -- Google reports for the account itself (ENABLED / SUSPENDED / CLOSED …).
  status TEXT DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked', 'invitation_pending')),
  -- Manager (MCC) accounts must never receive a metrics query, otherwise
  -- Google answers REQUESTED_METRICS_FOR_MANAGER.
  is_manager BOOLEAN NOT NULL DEFAULT FALSE,
  google_status TEXT,
  name_repair_attempted_at TIMESTAMPTZ,
  permissions_scope TEXT[],
  currency_code TEXT,
  time_zone TEXT,
  linked_at TIMESTAMPTZ DEFAULT NOW(),
  last_synced_at TIMESTAMPTZ,
  last_sync_attempt_at TIMESTAMPTZ,
  last_optimized_at TIMESTAMPTZ,
  -- Validate-only probe result (PR-J6): can Modaafa write to this account at all?
  write_access TEXT NOT NULL DEFAULT 'unknown' CHECK (write_access IN ('full', 'read_only', 'unknown')),
  write_access_checked_at TIMESTAMPTZ,
  UNIQUE(business_id, customer_id)
);

CREATE INDEX idx_gads_business ON google_ads_accounts(business_id);
CREATE INDEX idx_gads_status ON google_ads_accounts(status);
CREATE INDEX idx_gads_business_selectable ON google_ads_accounts(business_id, is_manager, status);
CREATE INDEX idx_gads_sync_queue ON google_ads_accounts(last_sync_attempt_at ASC NULLS FIRST)
  WHERE status = 'active' AND is_manager IS NOT TRUE;
CREATE INDEX idx_gads_optimize_queue ON google_ads_accounts(last_optimized_at ASC NULLS FIRST)
  WHERE status = 'active' AND is_manager IS NOT TRUE;

-- Legacy OAuth sessions are no longer created by the current one-consent
-- linking flow. Keep the table until an owner-approved, backed-up destructive
-- migration removes it; browser roles are denied all table privileges below.
CREATE TABLE IF NOT EXISTS pending_oauth_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_encrypted TEXT NOT NULL,
  accessible_customers JSONB NOT NULL DEFAULT '[]'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_pending_oauth_user ON pending_oauth_sessions(user_id, expires_at);

-- =====================================================
-- AUDITS & RECOMMENDATIONS
-- =====================================================

CREATE TABLE IF NOT EXISTS audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  health_score INT CHECK (health_score BETWEEN 0 AND 100),
  category_scores JSONB,
  findings JSONB NOT NULL,
  metrics_snapshot JSONB,
  estimated_monthly_waste NUMERIC(10,2),
  ran_at TIMESTAMPTZ DEFAULT NOW(),
  duration_ms INT
);

CREATE INDEX idx_audits_account ON audits(account_id, ran_at DESC);

CREATE TABLE IF NOT EXISTS recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id UUID REFERENCES audits(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  category TEXT CHECK (category IN ('bidding', 'keywords', 'ads', 'structure', 'budget', 'targeting', 'extensions')),
  severity TEXT CHECK (severity IN ('critical', 'medium', 'growth')),
  title TEXT NOT NULL,
  description TEXT,
  expected_impact JSONB,
  action_payload JSONB,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'executing', 'applied', 'dismissed', 'failed')),
  fingerprint TEXT,
  execution_key UUID UNIQUE,
  execution_started_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ,
  applied_by TEXT,
  applied_result JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_recs_account_status ON recommendations(account_id, status);
CREATE INDEX idx_recs_audit ON recommendations(audit_id, created_at DESC);

-- =====================================================
-- AI ACTIONS LOG
-- =====================================================

CREATE TABLE IF NOT EXISTS ai_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  description_ar TEXT NOT NULL,
  description_en TEXT,
  reason TEXT,
  payload JSONB,
  result JSONB,
  expected_impact JSONB,
  observed_impact JSONB,
  recommendation_id UUID REFERENCES recommendations(id) ON DELETE SET NULL,
  execution_key UUID UNIQUE,
  rollback_payload JSONB,
  rollback_status TEXT CHECK (rollback_status IS NULL OR rollback_status IN ('executing', 'reverted', 'failed')),
  rollback_key UUID UNIQUE,
  rollback_started_at TIMESTAMPTZ,
  rollback_result JSONB,
  reverted_at TIMESTAMPTZ,
  reverted_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_ai_actions_account_date ON ai_actions(account_id, created_at DESC);
CREATE INDEX idx_ai_actions_type ON ai_actions(action_type);

-- =====================================================
-- OPT-IN AUTOPILOT
-- =====================================================

CREATE TABLE IF NOT EXISTS autopilot_settings (
  account_id UUID PRIMARY KEY REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'observe', 'conservative')),
  allowed_actions TEXT[] NOT NULL DEFAULT ARRAY['add_negative_keyword']::TEXT[],
  max_daily_changes INTEGER NOT NULL DEFAULT 3 CHECK (max_daily_changes BETWEEN 1 AND 3),
  min_confidence NUMERIC(4, 3) NOT NULL DEFAULT 0.950 CHECK (min_confidence BETWEEN 0.950 AND 1.000),
  cooldown_hours INTEGER NOT NULL DEFAULT 48 CHECK (cooldown_hours BETWEEN 24 AND 168),
  require_healthy_tracking BOOLEAN NOT NULL DEFAULT TRUE,
  anomaly_pause_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version > 0),
  terms_accepted_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  pause_reason TEXT,
  last_run_at TIMESTAMPTZ,
  -- The customer's answer to the one permission question (PR-J6). A record of
  -- consent only: it never changes `mode` by itself.
  consent JSONB CONSTRAINT autopilot_settings_consent_shape CHECK (
    consent IS NULL OR (
      jsonb_typeof(consent) = 'object'
      AND consent->>'answer' IN ('auto_small', 'always_ask')
      AND consent->>'channel' IN ('chat', 'voice', 'settings')
    )
  ),
  small_spend_cap NUMERIC(10, 2) CONSTRAINT autopilot_settings_small_spend_cap_range
    CHECK (small_spend_cap IS NULL OR (small_spend_cap >= 0 AND small_spend_cap <= 100000)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS autopilot_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  job_run_id UUID,
  recommendation_id UUID REFERENCES recommendations(id) ON DELETE SET NULL,
  ai_action_id UUID REFERENCES ai_actions(id) ON DELETE SET NULL,
  mode TEXT NOT NULL CHECK (mode IN ('off', 'observe', 'conservative')),
  action_type TEXT,
  target_id TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('settings_changed', 'observed', 'queued', 'executed', 'unverified', 'blocked', 'failed', 'no_action')),
  policy_version TEXT NOT NULL,
  confidence NUMERIC(4, 3),
  reason_ar TEXT,
  action_snapshot JSONB NOT NULL DEFAULT '{}'::JSONB,
  policy_checks JSONB NOT NULL DEFAULT '{}'::JSONB,
  google_validation JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_autopilot_decisions_account_date ON autopilot_decisions(account_id, created_at DESC);
CREATE INDEX idx_autopilot_decisions_outcome_date ON autopilot_decisions(decision, created_at DESC);
CREATE INDEX idx_autopilot_decisions_cooldown
  ON autopilot_decisions(account_id, action_type, target_id, created_at DESC)
  WHERE decision = 'executed';

CREATE OR REPLACE FUNCTION public.save_autopilot_settings(
  p_account_id UUID,
  p_settings JSONB,
  p_previous JSONB,
  p_policy_version TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode TEXT := COALESCE(p_settings->>'mode', 'off');
  v_reason_ar TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.google_ads_accounts
    WHERE id = p_account_id AND status = 'active' AND COALESCE(is_manager, FALSE) = FALSE
  ) THEN
    RAISE EXCEPTION 'active non-manager account required';
  END IF;

  INSERT INTO public.autopilot_settings AS settings (
    account_id, mode, allowed_actions, max_daily_changes, min_confidence,
    cooldown_hours, require_healthy_tracking, anomaly_pause_enabled,
    config_version, terms_accepted_at, paused_at, pause_reason, updated_at
  ) VALUES (
    p_account_id,
    v_mode,
    ARRAY['add_negative_keyword']::TEXT[],
    (p_settings->>'max_daily_changes')::INTEGER,
    (p_settings->>'min_confidence')::NUMERIC,
    (p_settings->>'cooldown_hours')::INTEGER,
    TRUE,
    TRUE,
    (p_settings->>'config_version')::INTEGER,
    NULLIF(p_settings->>'terms_accepted_at', '')::TIMESTAMPTZ,
    NULLIF(p_settings->>'paused_at', '')::TIMESTAMPTZ,
    NULLIF(p_settings->>'pause_reason', ''),
    COALESCE(NULLIF(p_settings->>'updated_at', '')::TIMESTAMPTZ, NOW())
  )
  ON CONFLICT (account_id) DO UPDATE SET
    mode = EXCLUDED.mode,
    allowed_actions = EXCLUDED.allowed_actions,
    max_daily_changes = EXCLUDED.max_daily_changes,
    min_confidence = EXCLUDED.min_confidence,
    cooldown_hours = EXCLUDED.cooldown_hours,
    require_healthy_tracking = EXCLUDED.require_healthy_tracking,
    anomaly_pause_enabled = EXCLUDED.anomaly_pause_enabled,
    config_version = EXCLUDED.config_version,
    terms_accepted_at = EXCLUDED.terms_accepted_at,
    paused_at = EXCLUDED.paused_at,
    pause_reason = EXCLUDED.pause_reason,
    updated_at = EXCLUDED.updated_at;

  v_reason_ar := CASE v_mode
    WHEN 'off' THEN 'أوقف المستخدم الطيار الآلي لهذا الحساب.'
    WHEN 'observe' THEN 'فعّل المستخدم وضع المراقبة دون تنفيذ تلقائي.'
    WHEN 'conservative' THEN 'فعّل المستخدم التنفيذ المحافظ ضمن الحدود المعتمدة.'
    ELSE 'غيّر المستخدم إعدادات الطيار الآلي.'
  END;

  INSERT INTO public.autopilot_decisions (
    account_id, mode, decision, policy_version, reason_ar, action_snapshot
  ) VALUES (
    p_account_id,
    v_mode,
    'settings_changed',
    p_policy_version,
    v_reason_ar,
    JSONB_BUILD_OBJECT(
      'previous', COALESCE(p_previous, '{}'::JSONB),
      'next', p_settings
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_autopilot_settings(UUID, JSONB, JSONB, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_autopilot_settings(UUID, JSONB, JSONB, TEXT)
  TO service_role;

-- =====================================================
-- CAMPAIGNS CACHE (mirror of Google Ads data)
-- =====================================================

CREATE TABLE IF NOT EXISTS campaigns_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  google_campaign_id BIGINT NOT NULL,
  name TEXT,
  type TEXT CHECK (type IN ('SEARCH', 'DISPLAY', 'PMAX', 'SHOPPING', 'VIDEO', 'APP', 'LOCAL', 'DEMAND_GEN')),
  status TEXT,
  daily_budget NUMERIC(10,2),
  bidding_strategy TEXT,
  metrics_30d JSONB,
  metrics_7d JSONB,
  metrics_today JSONB,
  last_synced_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(account_id, google_campaign_id)
);

CREATE INDEX idx_campaigns_account ON campaigns_cache(account_id);
CREATE INDEX idx_campaigns_account_synced ON campaigns_cache(account_id, last_synced_at DESC);

-- =====================================================
-- CHAT (Campaign Builder)
-- =====================================================

CREATE TABLE IF NOT EXISTS chat_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id UUID REFERENCES google_ads_accounts(id) ON DELETE SET NULL,
  title TEXT,
  draft_campaign JSONB,
  launched_campaign_id BIGINT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Monotonic ordering. Both turns of an exchange are inserted in one
  -- statement and therefore share the same transaction now(), so created_at
  -- cannot order them.
  seq BIGSERIAL,
  session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content TEXT,
  tool_calls JSONB,
  tool_results JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_chat_messages_session ON chat_messages(session_id, created_at);
CREATE INDEX idx_chat_messages_session_seq ON chat_messages(session_id, seq);
CREATE INDEX idx_chat_sessions_user ON chat_sessions(user_id, updated_at DESC);
CREATE INDEX idx_chat_sessions_account ON chat_sessions(account_id);

-- =====================================================
-- SUBSCRIPTIONS & BILLING
-- =====================================================

CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('starter', 'growth', 'pro', 'claude')),
  billing_period TEXT NOT NULL CHECK (billing_period IN ('monthly', 'yearly')),
  status TEXT DEFAULT 'trialing' CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'paused')),
  trial_ends_at TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  stripe_subscription_id TEXT UNIQUE,
  stripe_customer_id TEXT,
  -- moyasar_subscription_id: retained for existing rows; the Moyasar
  -- integration was removed (dead code, never written to).
  moyasar_subscription_id TEXT,
  -- Stripe does not guarantee webhook ordering. Every lifecycle write is
  -- guarded on this so a late `updated` cannot resurrect a cancelled row.
  last_event_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  canceled_at TIMESTAMPTZ
);

CREATE INDEX idx_subs_user ON subscriptions(user_id);
CREATE INDEX idx_subs_status ON subscriptions(status);

CREATE TABLE IF NOT EXISTS billing_trial_grants (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_subscription_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('checkout_complete', 'stripe_webhook')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- billing_trial_grants cascades away when an account is deleted, which
-- would let the same person re-register for unlimited free trials. This
-- ledger is keyed on a hash of the email and is never deleted.
-- Service role only: RLS enabled with no policy.
CREATE TABLE IF NOT EXISTS billing_trial_ledger (
  email_hash TEXT PRIMARY KEY,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT
);

-- The same one-trial rule, keyed on what the abuser cannot change as easily as
-- an email address: the Google Ads customer id and the card fingerprint
-- (db/migrations/20261013_trial_abuse_guards.sql). No foreign keys, so they
-- survive user deletion. Service role only: RLS enabled with no policy, and the
-- service role can append and read but never rewrite them.
CREATE TABLE IF NOT EXISTS trial_customer_ledger (
  customer_id TEXT PRIMARY KEY CHECK (customer_id ~ '^[0-9]{3,20}$'),
  first_user_id UUID NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT
);

CREATE TABLE IF NOT EXISTS trial_card_ledger (
  fingerprint TEXT PRIMARY KEY,
  first_user_id UUID NOT NULL,
  stripe_subscription_id TEXT,
  granted_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_sar NUMERIC(10,2) NOT NULL,
  -- What Stripe actually billed. `amount_sar` is kept for history; new rows
  -- carry the real currency so a USD invoice is not rendered as riyals.
  currency TEXT NOT NULL DEFAULT 'SAR',
  status TEXT CHECK (status IN ('draft', 'pending', 'paid', 'failed', 'refunded')),
  invoice_number TEXT,
  invoice_url TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_invoices_user ON invoices(user_id, created_at DESC);
CREATE INDEX idx_invoices_subscription ON invoices(subscription_id);
CREATE UNIQUE INDEX invoices_user_number_uniq ON invoices (user_id, invoice_number)
  WHERE invoice_number IS NOT NULL;

-- =====================================================
-- REPORTS
-- =====================================================

CREATE TABLE IF NOT EXISTS reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES google_ads_accounts(id) ON DELETE CASCADE,
  period_type TEXT CHECK (period_type IN ('daily', 'weekly', 'monthly', 'custom')),
  period_start DATE,
  period_end DATE,
  summary_ar TEXT,
  summary_en TEXT,
  metrics JSONB,
  forecast JSONB,
  pdf_url TEXT,
  sent_via TEXT[],
  generated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_reports_account ON reports(account_id, generated_at DESC);

-- =====================================================
-- USAGE METERING AND BACKGROUND JOBS
-- =====================================================

CREATE TABLE IF NOT EXISTS usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id UUID REFERENCES google_ads_accounts(id) ON DELETE SET NULL,
  feature TEXT NOT NULL CHECK (feature IN ('assistant', 'campaign_builder', 'audit', 'manual_sync', 'execute_action')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_usage_user_feature ON usage_events(user_id, feature, created_at DESC);
CREATE INDEX idx_usage_account ON usage_events(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS job_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  processed INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'autopilot_decisions_job_run_id_fkey'
  ) THEN
    ALTER TABLE autopilot_decisions
      ADD CONSTRAINT autopilot_decisions_job_run_id_fkey
      FOREIGN KEY (job_run_id) REFERENCES job_runs(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS processed_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 1,
  last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  error_message TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_job_runs_name ON job_runs(job_name, started_at DESC);

-- Anonymous per-(sector, currency) medians, recomputed nightly. Rows only
-- exist while at least three distinct businesses back the aggregate.
CREATE TABLE IF NOT EXISTS sector_benchmarks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sector TEXT NOT NULL,
  currency_code TEXT NOT NULL DEFAULT 'SAR',
  window_days INT NOT NULL DEFAULT 30,
  businesses_count INT NOT NULL,
  accounts_count INT NOT NULL,
  median_cpa NUMERIC(12, 2),
  median_ctr NUMERIC(8, 6),
  median_roas NUMERIC(10, 2),
  median_cpc NUMERIC(12, 2),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sector_benchmarks_businesses_k_check CHECK (businesses_count >= 3),
  CONSTRAINT sector_benchmarks_accounts_check CHECK (accounts_count >= businesses_count),
  CONSTRAINT sector_benchmarks_window_check CHECK (window_days > 0),
  UNIQUE (sector, currency_code, window_days)
);

-- LLM usage and cost ledger: one row per successful Anthropic call, written
-- from createMessageForAgent. Service role only: RLS enabled with no policy.
CREATE TABLE IF NOT EXISTS llm_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  account_id UUID REFERENCES google_ads_accounts(id) ON DELETE SET NULL,
  feature TEXT NOT NULL CHECK (char_length(feature) <= 60),
  channel TEXT CHECK (channel IN ('text', 'voice', 'cron')),
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  priced BOOLEAN NOT NULL DEFAULT TRUE,
  tool_rounds SMALLINT NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  pricing_version TEXT,
  playbook_version TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_llm_usage_user_created ON llm_usage(user_id, created_at DESC);
CREATE INDEX idx_llm_usage_created ON llm_usage(created_at DESC);

COMMENT ON TABLE llm_usage IS
  'Append-only ledger of Anthropic calls with token counts and computed USD cost. Service role only; no browser access.';

CREATE OR REPLACE FUNCTION public.llm_usage_cost_since(p_user_id UUID, p_since TIMESTAMPTZ)
RETURNS NUMERIC
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(SUM(cost_usd), 0)::NUMERIC
  FROM public.llm_usage
  WHERE user_id = p_user_id
    AND created_at >= p_since;
$$;

REVOKE ALL ON FUNCTION public.llm_usage_cost_since(UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.llm_usage_cost_since(UUID, TIMESTAMPTZ)
  TO service_role;

-- Jarvis playbook: the Google Ads knowledge the assistant reads on demand, one
-- chunk per row, loaded manually by scripts/jarvis/import-playbook.ts. Service
-- role only: RLS enabled with no policy.
CREATE TABLE IF NOT EXISTS jarvis_playbook_chunks (
  id TEXT PRIMARY KEY CHECK (id ~ '^[a-z]{2,6}-[0-9]{2,3}$'),
  version TEXT NOT NULL CHECK (char_length(version) BETWEEN 1 AND 64),
  file TEXT NOT NULL,
  section TEXT,
  title_ar TEXT NOT NULL,
  summary_ar TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  campaign_types TEXT[] NOT NULL DEFAULT '{}',
  volatile BOOLEAN NOT NULL DEFAULT FALSE,
  tokens INTEGER NOT NULL CHECK (tokens > 0),
  body_ar TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_jarvis_playbook_chunks_version ON jarvis_playbook_chunks(version);

COMMENT ON TABLE jarvis_playbook_chunks IS
  'Chunked Google Ads playbook for the Jarvis assistant. Service role only; no browser access. Loaded manually by scripts/jarvis/import-playbook.ts.';

-- Facts about the business for the Jarvis brain (PR-J7). Owner reads; the
-- server writes with the service role after proving ownership.
CREATE TABLE IF NOT EXISTS business_memory (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  account_id UUID REFERENCES google_ads_accounts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('margin', 'product', 'season', 'schedule', 'geo', 'goal',
    'capacity', 'constraint', 'preference', 'agency', 'outcome', 'other')),
  fact_ar TEXT NOT NULL CHECK (char_length(fact_ar) BETWEEN 1 AND 300),
  data JSONB NOT NULL DEFAULT '{}'::JSONB,
  source TEXT NOT NULL CHECK (source IN ('chat', 'voice', 'onboarding', 'action_outcome', 'weekly_review', 'settings')),
  source_ref TEXT,
  basis TEXT NOT NULL CHECK (basis IN ('stated', 'measured', 'inferred')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  superseded_by UUID REFERENCES business_memory(id),
  valid_from DATE,
  valid_until DATE,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_business_memory_active ON business_memory(business_id, status, kind);
CREATE UNIQUE INDEX business_memory_outcome_ref_idx ON business_memory(source_ref)
  WHERE source = 'action_outcome' AND source_ref IS NOT NULL;

-- =====================================================
-- ROW LEVEL SECURITY (RLS)
-- =====================================================

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE google_ads_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_oauth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE autopilot_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE autopilot_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_trial_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sector_benchmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE jarvis_playbook_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_memory ENABLE ROW LEVEL SECURITY;

CREATE POLICY sector_benchmarks_read ON sector_benchmarks
  FOR SELECT TO authenticated USING (true);
REVOKE INSERT, UPDATE, DELETE ON sector_benchmarks FROM anon, authenticated;

-- Users can only see their own row
CREATE POLICY users_self_only ON users
  FOR ALL USING (id = auth.uid());

-- Businesses scoped to owner
CREATE POLICY businesses_owner_only ON businesses
  FOR ALL USING (user_id = auth.uid());

-- All other tables scoped via business → user
CREATE POLICY gads_owner_only ON google_ads_accounts
  FOR ALL USING (business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid()));

CREATE POLICY pending_oauth_owner_only ON pending_oauth_sessions
  FOR ALL USING (user_id = auth.uid());

CREATE POLICY audits_owner_only ON audits
  FOR ALL USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid())
  ));

CREATE POLICY recs_owner_only ON recommendations
  FOR ALL USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid())
  ));

CREATE POLICY business_memory_owner_read ON business_memory
  FOR SELECT USING (business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid()));

CREATE POLICY actions_owner_only ON ai_actions
  FOR ALL USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid())
  ));

CREATE POLICY autopilot_settings_owner_select ON autopilot_settings
  FOR SELECT TO authenticated USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = (SELECT auth.uid()))
  ));

CREATE POLICY autopilot_decisions_owner_select ON autopilot_decisions
  FOR SELECT TO authenticated USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = (SELECT auth.uid()))
  ));

CREATE POLICY campaigns_owner_only ON campaigns_cache
  FOR SELECT USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid())
  ));

CREATE POLICY chat_sessions_owner_only ON chat_sessions
  FOR ALL USING (user_id = auth.uid());

CREATE POLICY chat_messages_owner_only ON chat_messages
  FOR ALL USING (session_id IN (SELECT id FROM chat_sessions WHERE user_id = auth.uid()));

-- Billing state is written exclusively by the Stripe webhook and the
-- checkout-completion handler, both of which use the service role.
-- A `FOR ALL` policy here would let any authenticated user INSERT their
-- own `plan: 'pro', status: 'active'` row and unlock every paid feature.
CREATE POLICY subs_owner_select ON subscriptions
  FOR SELECT USING (user_id = (SELECT auth.uid()));

CREATE POLICY invoices_owner_select ON invoices
  FOR SELECT USING (user_id = (SELECT auth.uid()));

CREATE POLICY reports_owner_only ON reports
  FOR ALL USING (account_id IN (
    SELECT id FROM google_ads_accounts
    WHERE business_id IN (SELECT id FROM businesses WHERE user_id = auth.uid())
  ));

CREATE POLICY usage_events_owner_select ON usage_events
  FOR SELECT USING (user_id = auth.uid());

CREATE POLICY billing_trial_grants_owner_select ON billing_trial_grants
  FOR SELECT USING (user_id = (SELECT auth.uid()));

ALTER TABLE billing_trial_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE trial_customer_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE trial_card_ledger ENABLE ROW LEVEL SECURITY;

-- =====================================================
-- WRITE PRIVILEGES
-- RLS decides *which rows*; these REVOKEs decide *which verbs*.
-- Supabase grants ALL on public tables to anon/authenticated by default,
-- so a table that is only ever written by the service role must say so.
-- =====================================================

REVOKE INSERT, UPDATE, DELETE ON subscriptions FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON invoices FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON billing_trial_grants FROM anon, authenticated;
REVOKE ALL ON TABLE billing_trial_ledger FROM anon, authenticated;
REVOKE ALL ON TABLE trial_customer_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE trial_customer_ledger TO service_role;
REVOKE ALL ON TABLE trial_card_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE trial_card_ledger TO service_role;
REVOKE ALL ON TABLE llm_usage FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE llm_usage TO service_role;
REVOKE ALL ON TABLE jarvis_playbook_chunks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE jarvis_playbook_chunks TO service_role;
REVOKE ALL ON TABLE business_memory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE business_memory TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE business_memory TO service_role;

-- Metering rows are created through consume_feature_usage() only and refunded
-- by the service role only.
REVOKE INSERT, UPDATE, DELETE ON usage_events FROM anon, authenticated;

-- Append-only execution history AND executable rollback payloads. ai_actions
-- is written exclusively by the service role (recommendation execution, the
-- rollback state machine, the nightly cron), so the browser gets no write verb
-- at all — its rollback_payload is executed verbatim as a live Google Ads
-- mutation and must never be client-forgeable. SELECT stays for RLS reads.
REVOKE INSERT, UPDATE, DELETE ON ai_actions FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON recommendations FROM anon, authenticated;
REVOKE ALL ON TABLE autopilot_settings FROM anon, authenticated;
REVOKE ALL ON TABLE autopilot_decisions FROM anon, authenticated;
GRANT SELECT ON TABLE autopilot_settings TO authenticated;
GRANT SELECT ON TABLE autopilot_decisions TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON audits FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON reports FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON campaigns_cache FROM anon, authenticated;

-- Identity/profile writes are service-owned. A column-level REVOKE does not
-- override Supabase's default table-level UPDATE grant.
REVOKE INSERT, UPDATE, DELETE ON users FROM anon, authenticated;

-- Remove all default write verbs, then grant authenticated RLS-scoped routes
-- only harmless display/sync metadata. OAuth credentials, tenancy, link status,
-- insertion and deletion remain service-role-only.
REVOKE INSERT, UPDATE, DELETE ON google_ads_accounts FROM anon, authenticated;
GRANT UPDATE (
  customer_name,
  manager_id,
  is_manager,
  google_status,
  currency_code,
  time_zone,
  last_synced_at,
  name_repair_attempted_at
) ON google_ads_accounts TO authenticated;

-- Retained only for backward compatibility and encryption-key rotation.
REVOKE ALL PRIVILEGES ON pending_oauth_sessions FROM anon, authenticated;

CREATE OR REPLACE FUNCTION modaafa_security_posture()
RETURNS JSONB
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'ok', NOT (
      has_table_privilege('anon', 'public.recommendations', 'INSERT') OR
      has_table_privilege('anon', 'public.recommendations', 'UPDATE') OR
      has_table_privilege('anon', 'public.recommendations', 'DELETE') OR
      has_table_privilege('authenticated', 'public.recommendations', 'INSERT') OR
      has_table_privilege('authenticated', 'public.recommendations', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.recommendations', 'DELETE') OR
      has_table_privilege('authenticated', 'public.ai_actions', 'INSERT') OR
      has_table_privilege('authenticated', 'public.ai_actions', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.ai_actions', 'DELETE') OR
      has_table_privilege('authenticated', 'public.audits', 'INSERT') OR
      has_table_privilege('authenticated', 'public.audits', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.audits', 'DELETE') OR
      has_table_privilege('authenticated', 'public.reports', 'INSERT') OR
      has_table_privilege('authenticated', 'public.reports', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.reports', 'DELETE') OR
      has_table_privilege('authenticated', 'public.campaigns_cache', 'INSERT') OR
      has_table_privilege('authenticated', 'public.campaigns_cache', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.campaigns_cache', 'DELETE') OR
      has_table_privilege('authenticated', 'public.users', 'INSERT') OR
      has_table_privilege('authenticated', 'public.users', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.users', 'DELETE') OR
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'refresh_token_encrypted', 'UPDATE') OR
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'business_id', 'UPDATE') OR
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'status', 'UPDATE') OR
      has_function_privilege('authenticated', 'public.refund_feature_usage(uuid,uuid)', 'EXECUTE') OR
      to_regprocedure('public.consume_feature_usage(uuid,text,uuid,integer,timestamptz,timestamptz,jsonb)') IS NULL OR
      to_regprocedure('public.consume_rate_limit(text,integer,integer)') IS NULL OR
      to_regprocedure('public.refund_feature_usage(uuid,uuid)') IS NULL OR
      NOT has_function_privilege('authenticated', 'public.consume_feature_usage(uuid,text,uuid,integer,timestamptz,timestamptz,jsonb)', 'EXECUTE') OR
      NOT has_function_privilege('service_role', 'public.consume_rate_limit(text,integer,integer)', 'EXECUTE') OR
      NOT has_function_privilege('service_role', 'public.refund_feature_usage(uuid,uuid)', 'EXECUTE')
    ),
    'recommendations_browser_write',
      has_table_privilege('authenticated', 'public.recommendations', 'INSERT') OR
      has_table_privilege('authenticated', 'public.recommendations', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.recommendations', 'DELETE'),
    'ai_actions_browser_write',
      has_table_privilege('authenticated', 'public.ai_actions', 'INSERT') OR
      has_table_privilege('authenticated', 'public.ai_actions', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.ai_actions', 'DELETE'),
    'evidence_browser_write',
      has_table_privilege('authenticated', 'public.audits', 'INSERT') OR
      has_table_privilege('authenticated', 'public.audits', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.audits', 'DELETE') OR
      has_table_privilege('authenticated', 'public.reports', 'INSERT') OR
      has_table_privilege('authenticated', 'public.reports', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.reports', 'DELETE'),
    'campaign_cache_browser_write',
      has_table_privilege('authenticated', 'public.campaigns_cache', 'INSERT') OR
      has_table_privilege('authenticated', 'public.campaigns_cache', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.campaigns_cache', 'DELETE'),
    'identity_browser_write',
      has_table_privilege('authenticated', 'public.users', 'INSERT') OR
      has_table_privilege('authenticated', 'public.users', 'UPDATE') OR
      has_table_privilege('authenticated', 'public.users', 'DELETE'),
    'google_credentials_browser_write',
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'refresh_token_encrypted', 'UPDATE') OR
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'business_id', 'UPDATE') OR
      has_column_privilege('authenticated', 'public.google_ads_accounts', 'status', 'UPDATE'),
    'usage_refund_browser_execute',
      has_function_privilege('authenticated', 'public.refund_feature_usage(uuid,uuid)', 'EXECUTE'),
    'usage_rpc_exists',
      to_regprocedure('public.consume_feature_usage(uuid,text,uuid,integer,timestamptz,timestamptz,jsonb)') IS NOT NULL,
    'usage_rpc_authenticated_execute',
      has_function_privilege('authenticated', 'public.consume_feature_usage(uuid,text,uuid,integer,timestamptz,timestamptz,jsonb)', 'EXECUTE'),
    'rate_limit_rpc_exists',
      to_regprocedure('public.consume_rate_limit(text,integer,integer)') IS NOT NULL,
    'rate_limit_rpc_service_execute',
      has_function_privilege('service_role', 'public.consume_rate_limit(text,integer,integer)', 'EXECUTE'),
    'refund_rpc_exists',
      to_regprocedure('public.refund_feature_usage(uuid,uuid)') IS NOT NULL,
    'refund_rpc_service_execute',
      has_function_privilege('service_role', 'public.refund_feature_usage(uuid,uuid)', 'EXECUTE')
  );
$$;
REVOKE ALL ON FUNCTION modaafa_security_posture() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION modaafa_security_posture() TO service_role;

-- =====================================================
-- TRIGGERS
-- =====================================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_businesses_updated_at BEFORE UPDATE ON businesses
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_chat_sessions_updated_at BEFORE UPDATE ON chat_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Keep public.users aligned with Supabase Auth users.
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.users (id, email, name, avatar_url)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name'),
    NEW.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    name = COALESCE(EXCLUDED.name, public.users.name),
    avatar_url = COALESCE(EXCLUDED.avatar_url, public.users.avatar_url),
    last_login_at = NOW(),
    updated_at = NOW();

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT OR UPDATE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

-- ============================================================
-- Server-side OAuth state storage (single-use, 60-min TTL).
-- Service-role only: RLS enabled with no policies.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.oauth_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash TEXT NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  purpose TEXT NOT NULL DEFAULT 'google_ads_connect',
  return_to TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS oauth_states_expires_at_idx ON public.oauth_states (expires_at);
CREATE INDEX IF NOT EXISTS oauth_states_user_id_idx ON public.oauth_states (user_id);

ALTER TABLE public.oauth_states ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- Rate limiting (fixed windows). Service-role only:
-- RLS enabled, privileges revoked, access via consume_rate_limit().
-- (Kept in sync with db/migrations/20260721_rate_limits.sql.)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.rate_limit_windows (
  key TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.rate_limit_windows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_limit_windows FROM anon, authenticated;

CREATE INDEX IF NOT EXISTS rate_limit_windows_updated_idx
  ON public.rate_limit_windows (updated_at);

CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_key TEXT,
  p_limit INTEGER,
  p_window_seconds INTEGER
)
RETURNS TABLE (allowed BOOLEAN, remaining INTEGER, reset_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_window_start TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  IF p_limit < 1 OR p_window_seconds < 1 THEN
    RAISE EXCEPTION 'invalid rate limit configuration';
  END IF;

  INSERT INTO public.rate_limit_windows AS limits (key, window_start, request_count, updated_at)
  VALUES (p_key, v_now, 1, v_now)
  ON CONFLICT (key) DO UPDATE
    SET window_start = CASE
          WHEN limits.window_start + MAKE_INTERVAL(secs => p_window_seconds) <= v_now THEN v_now
          ELSE limits.window_start
        END,
        request_count = CASE
          WHEN limits.window_start + MAKE_INTERVAL(secs => p_window_seconds) <= v_now THEN 1
          ELSE limits.request_count + 1
        END,
        updated_at = v_now
  RETURNING limits.window_start, limits.request_count
    INTO v_window_start, v_count;

  RETURN QUERY SELECT
    v_count <= p_limit,
    GREATEST(0, p_limit - v_count),
    v_window_start + MAKE_INTERVAL(secs => p_window_seconds);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_rate_limit(TEXT, INTEGER, INTEGER) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

-- ============================================================
-- Metered feature usage (assistant / audit / execute_action).
-- Callable only by the authenticated user for their own id.
-- (Kept in sync with db/migrations/20260721_billing_usage_safety.sql.)
-- ============================================================
CREATE OR REPLACE FUNCTION public.consume_feature_usage(
  p_user_id UUID,
  p_feature TEXT,
  p_account_id UUID,
  p_limit INTEGER,
  p_window_start TIMESTAMPTZ,
  p_window_end TIMESTAMPTZ,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (allowed BOOLEAN, used INTEGER, event_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_used INTEGER;
  v_event_id UUID;
BEGIN
  IF auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_limit < 1 OR p_window_end <= p_window_start THEN
    RAISE EXCEPTION 'invalid usage window';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || ':' || p_feature || ':' || p_window_start::text, 0)
  );

  SELECT COUNT(*)::integer INTO v_used
  FROM public.usage_events
  WHERE user_id = p_user_id
    AND feature = p_feature
    AND created_at >= p_window_start
    AND created_at < p_window_end;

  IF v_used >= p_limit THEN
    RETURN QUERY SELECT false, v_used, NULL::uuid;
    RETURN;
  END IF;

  INSERT INTO public.usage_events (user_id, account_id, feature, metadata)
  VALUES (p_user_id, p_account_id, p_feature, COALESCE(p_metadata, '{}'::jsonb))
  RETURNING id INTO v_event_id;

  RETURN QUERY SELECT true, v_used + 1, v_event_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.refund_feature_usage(
  p_user_id UUID,
  p_event_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  DELETE FROM public.usage_events
  WHERE id = p_event_id AND user_id = p_user_id
  RETURNING id INTO v_deleted;

  RETURN v_deleted IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_feature_usage(UUID, TEXT, UUID, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, JSONB) FROM public;
GRANT EXECUTE ON FUNCTION public.consume_feature_usage(UUID, TEXT, UUID, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.refund_feature_usage(UUID, UUID) FROM public;
REVOKE ALL ON FUNCTION public.refund_feature_usage(UUID, UUID) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_feature_usage(UUID, UUID) TO service_role;

-- =====================================================
-- OPERATOR CONSOLE (db/migrations/20261012_operator_console.sql)
-- =====================================================

create table if not exists public.account_access_overrides (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('suspension', 'plan_grant')),
  plan text check (plan is null or plan in ('starter', 'growth', 'pro')),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  constraint account_access_overrides_plan_matches_kind check (
    (kind = 'plan_grant' and plan is not null)
    or (kind = 'suspension' and plan is null)
  )
);

create unique index if not exists account_access_overrides_one_live
  on public.account_access_overrides (user_id, kind)
  where revoked_at is null;

create index if not exists account_access_overrides_user_idx
  on public.account_access_overrides (user_id, created_at desc);

alter table public.account_access_overrides enable row level security;
revoke all on table public.account_access_overrides from public, anon, authenticated, service_role;
grant select on table public.account_access_overrides to authenticated;
grant select, insert, update on table public.account_access_overrides to service_role;

drop policy if exists account_access_overrides_owner_read on public.account_access_overrides;
create policy account_access_overrides_owner_read
  on public.account_access_overrides
  for select
  to authenticated
  using (user_id = auth.uid());

-- Replace a customer's free plan in ONE transaction: revoke the live grant and
-- insert the new one together, so a failed insert can never leave the customer
-- without the grant they already had. Service role only (the operator API).
create or replace function public.operator_replace_plan_grant(
  p_user_id uuid,
  p_plan text,
  p_expires_at timestamptz
)
returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.account_access_overrides
  set revoked_at = now()
  where user_id = p_user_id and kind = 'plan_grant' and revoked_at is null;

  insert into public.account_access_overrides (user_id, kind, plan, expires_at)
  values (p_user_id, 'plan_grant', p_plan, p_expires_at)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.operator_replace_plan_grant(uuid, text, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.operator_replace_plan_grant(uuid, text, timestamptz) to service_role;

create table if not exists public.operator_audit_log (
  id uuid primary key default gen_random_uuid(),
  operator_user_id uuid not null,
  operator_email text not null,
  action text not null check (
    action in ('extend_trial', 'grant_plan', 'revoke_plan', 'suspend', 'unsuspend')
  ),
  target_user_id uuid,
  status text not null default 'started' check (status in ('started', 'succeeded', 'failed')),
  reason text check (reason is null or char_length(reason) <= 500),
  details jsonb not null default '{}'::jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists operator_audit_log_target_idx
  on public.operator_audit_log (target_user_id, created_at desc);

create index if not exists operator_audit_log_created_idx
  on public.operator_audit_log (created_at desc);

alter table public.operator_audit_log enable row level security;
revoke all on table public.operator_audit_log from public, anon, authenticated, service_role;
grant select, insert, update on table public.operator_audit_log to service_role;

-- =====================================================
-- ACCOUNT PROVISIONING (db/migrations/20261015_account_provisioning.sql)
-- =====================================================


create table if not exists public.ads_account_provisions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.users(id) on delete cascade,
  invited_email text not null,
  account_name text not null,
  customer_id text check (customer_id is null or customer_id ~ '^[0-9]{3,20}$'),
  status text not null default 'creating'
    check (status in ('creating', 'invited', 'accepted', 'unlinked', 'expired', 'failed')),
  error_code text,
  attempts integer not null default 1,
  created_at timestamptz not null default now(),
  invited_at timestamptz,
  accepted_at timestamptz,
  unlinked_at timestamptz,
  last_checked_at timestamptz,
  updated_at timestamptz not null default now()
);

-- A Google account belongs to at most one user.
create unique index if not exists ads_account_provisions_customer_uidx
  on public.ads_account_provisions (customer_id)
  where customer_id is not null;

-- The hourly job walks the open rows oldest-check first.
create index if not exists ads_account_provisions_open_idx
  on public.ads_account_provisions (status, last_checked_at nulls first)
  where status in ('creating', 'invited', 'accepted');

alter table public.ads_account_provisions enable row level security;
revoke all on table public.ads_account_provisions from public, anon, authenticated, service_role;
-- The owner may read only what the screen shows: never the Google customer id, error codes or attempts.
grant select (id, user_id, invited_email, status, created_at, invited_at, accepted_at, unlinked_at)
  on table public.ads_account_provisions to authenticated;
grant select, insert, update on table public.ads_account_provisions to service_role;

drop policy if exists ads_account_provisions_owner_read on public.ads_account_provisions;
create policy ads_account_provisions_owner_read
  on public.ads_account_provisions
  for select
  to authenticated
  using (user_id = auth.uid());

create table if not exists public.provisioning_credentials (
  id smallint primary key default 1 check (id = 1),
  mcc_id text not null check (mcc_id ~ '^[0-9]{10}$'),
  google_email text,
  refresh_token_encrypted text not null,
  connected_by uuid,
  connected_at timestamptz not null default now()
);

alter table public.provisioning_credentials enable row level security;
revoke all on table public.provisioning_credentials from public, anon, authenticated, service_role;
grant select, insert, update on table public.provisioning_credentials to service_role;
-- No policy on purpose: RLS on with no policy means no browser role sees a row.


CREATE TABLE IF NOT EXISTS public.mcp_connector_grants (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  customer_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.mcp_connector_grants ENABLE ROW LEVEL SECURITY;

-- 20261209_mcp_dashboard: account and change type per connector call
ALTER TABLE public.mcp_tool_calls ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE public.mcp_tool_calls ADD COLUMN IF NOT EXISTS action_type TEXT;
CREATE INDEX IF NOT EXISTS mcp_tool_calls_created_idx ON public.mcp_tool_calls (created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_tool_calls_customer_idx ON public.mcp_tool_calls (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
