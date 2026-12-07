-- Connector dashboard: which ad account and which kind of change each call touched.
-- Only ids and short labels, never arguments or results.
ALTER TABLE public.mcp_tool_calls ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE public.mcp_tool_calls ADD COLUMN IF NOT EXISTS action_type TEXT;
CREATE INDEX IF NOT EXISTS mcp_tool_calls_created_idx ON public.mcp_tool_calls (created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_tool_calls_customer_idx ON public.mcp_tool_calls (customer_id, created_at DESC) WHERE customer_id IS NOT NULL;
