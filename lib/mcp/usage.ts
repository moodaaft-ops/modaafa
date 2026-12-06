import { createAdminClient } from '@/lib/supabase/server';

/**
 * Numbers for /operations/connector: who connected the Claude connector,
 * who uses it, which tools, which errors, and how far each user got.
 */

export type ConnectorUser = {
  userId: string;
  email: string | null;
  connectedAt: string;
  lastCallAt: string | null;
  calls30d: number;
  audited: boolean;
  prepared: boolean;
  applied: boolean;
  plannedCampaign: boolean;
  plan: string | null;
  subscriptionStatus: string | null;
};

export type ConnectorUsage = {
  connectedUsers: number;
  active7d: number;
  calls30d: number;
  errorRate30d: number;
  funnel: Array<{ label: string; count: number }>;
  tools: Array<{ tool: string; calls: number; errors: number }>;
  errors: Array<{ code: string; count: number }>;
  users: ConnectorUser[];
  truncated: boolean;
};

const DAY = 86_400_000;
const MAX_ROWS = 20_000;

export function summarizeUsage(input: {
  tokens: Array<{ user_id: string; created_at: string }>;
  calls: Array<{ user_id: string; tool: string; ok: boolean; error_code: string | null; created_at: string }>;
  emails: Map<string, string | null>;
  subscriptions: Map<string, { plan: string | null; status: string | null }>;
  now: number;
}): Omit<ConnectorUsage, 'truncated'> {
  const firstConnect = new Map<string, string>();
  for (const t of input.tokens) {
    const prev = firstConnect.get(t.user_id);
    if (!prev || t.created_at < prev) firstConnect.set(t.user_id, t.created_at);
  }
  const perUser = new Map<string, { last: string | null; calls: number; tools: Set<string> }>();
  const tools = new Map<string, { calls: number; errors: number }>();
  const errors = new Map<string, number>();
  let calls30d = 0;
  let errors30d = 0;
  const active = new Set<string>();
  for (const c of input.calls) {
    const t = new Date(c.created_at).getTime();
    const u = perUser.get(c.user_id) ?? { last: null, calls: 0, tools: new Set<string>() };
    if (!u.last || c.created_at > u.last) u.last = c.created_at;
    if (c.ok) u.tools.add(c.tool);
    if (input.now - t <= 30 * DAY) {
      u.calls += 1;
      calls30d += 1;
      const tool = tools.get(c.tool) ?? { calls: 0, errors: 0 };
      tool.calls += 1;
      if (!c.ok) {
        tool.errors += 1;
        errors30d += 1;
        errors.set(c.error_code ?? 'unknown', (errors.get(c.error_code ?? 'unknown') ?? 0) + 1);
      }
      tools.set(c.tool, tool);
    }
    if (input.now - t <= 7 * DAY) active.add(c.user_id);
    perUser.set(c.user_id, u);
  }
  const users: ConnectorUser[] = [...firstConnect.entries()].map(([userId, connectedAt]) => {
    const u = perUser.get(userId);
    const sub = input.subscriptions.get(userId);
    return {
      userId,
      email: input.emails.get(userId) ?? null,
      connectedAt,
      lastCallAt: u?.last ?? null,
      calls30d: u?.calls ?? 0,
      audited: Boolean(u?.tools.has('run_audit') || u?.tools.has('get_latest_audit')),
      prepared: Boolean(u?.tools.has('prepare_change') || u?.tools.has('plan_campaign')),
      applied: Boolean(u?.tools.has('apply_change')),
      plannedCampaign: Boolean(u?.tools.has('plan_campaign')),
      plan: sub?.plan ?? null,
      subscriptionStatus: sub?.status ?? null,
    };
  });
  users.sort((a, b) => (b.lastCallAt ?? b.connectedAt).localeCompare(a.lastCallAt ?? a.connectedAt));
  const paying = users.filter((u) => u.subscriptionStatus === 'active' || u.subscriptionStatus === 'trialing').length;
  return {
    connectedUsers: users.length,
    active7d: active.size,
    calls30d,
    errorRate30d: calls30d ? Math.round((errors30d / calls30d) * 1000) / 10 : 0,
    funnel: [
      { label: 'ربطوا التطبيق', count: users.length },
      { label: 'استخدموه', count: users.filter((u) => u.lastCallAt).length },
      { label: 'شافوا فحص', count: users.filter((u) => u.audited).length },
      { label: 'جهزوا تعديل أو حملة', count: users.filter((u) => u.prepared).length },
      { label: 'نفذوا تعديل', count: users.filter((u) => u.applied).length },
      { label: 'مشتركين أو في التجربة', count: paying },
    ],
    tools: [...tools.entries()].map(([tool, v]) => ({ tool, ...v })).sort((a, b) => b.calls - a.calls),
    errors: [...errors.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
    users,
  };
}

export async function loadConnectorUsage(now = Date.now()): Promise<ConnectorUsage> {
  const admin = createAdminClient();
  const since = new Date(now - 60 * DAY).toISOString();
  const [{ data: tokens }, { data: calls }] = await Promise.all([
    admin.from('mcp_oauth_tokens').select('user_id, created_at').order('created_at', { ascending: true }).limit(MAX_ROWS),
    admin.from('mcp_tool_calls').select('user_id, tool, ok, error_code, created_at').gte('created_at', since).order('created_at', { ascending: false }).limit(MAX_ROWS),
  ]);
  const userIds = [...new Set((tokens ?? []).map((t) => t.user_id))];
  const emails = new Map<string, string | null>();
  const subscriptions = new Map<string, { plan: string | null; status: string | null }>();
  if (userIds.length) {
    const [{ data: users }, { data: subs }] = await Promise.all([
      admin.from('users').select('id, email').in('id', userIds.slice(0, 1000)),
      admin.from('subscriptions').select('user_id, plan, status, created_at').in('user_id', userIds.slice(0, 1000)).order('created_at', { ascending: false }),
    ]);
    for (const u of users ?? []) emails.set(u.id, u.email ?? null);
    for (const s of subs ?? []) if (!subscriptions.has(s.user_id)) subscriptions.set(s.user_id, { plan: s.plan ?? null, status: s.status ?? null });
  }
  const summary = summarizeUsage({ tokens: tokens ?? [], calls: calls ?? [], emails, subscriptions, now });
  return { ...summary, truncated: (calls?.length ?? 0) >= MAX_ROWS };
}
