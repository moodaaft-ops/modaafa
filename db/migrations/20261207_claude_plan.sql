-- Claude connector plan (149 SAR/month, extra ad accounts 49 SAR each),
-- approved by the owner on 2026-12-07. Only widens the allowed plan keys.
ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_plan_check;
ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_plan_check CHECK (plan IN ('starter', 'growth', 'pro', 'claude'));
