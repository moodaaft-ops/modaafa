-- Emails left on /claude ("send me the steps"). Lets a TikTok click be tied to a
-- subscription that later happens in another browser (the Claude app, desktop),
-- by matching the subscriber's email. Nothing here is sent to TikTok.
create table if not exists public.claude_connector_leads (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  ttclid text,
  ttp text,
  ip text,
  user_agent text,
  attribution jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists claude_connector_leads_email_idx
  on public.claude_connector_leads (lower(email), created_at desc);

alter table public.claude_connector_leads enable row level security;
-- No policies: only the service role reads or writes.
