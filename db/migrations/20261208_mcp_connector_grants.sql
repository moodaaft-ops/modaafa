-- Which ad accounts the user lets AI apps (Claude, ChatGPT) see and work on.
-- No row = connected before this existed, so all linked accounts stay visible
-- until the user saves a choice. A saved row with an empty list means none.
CREATE TABLE IF NOT EXISTS public.mcp_connector_grants (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  customer_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.mcp_connector_grants ENABLE ROW LEVEL SECURITY;
