import { createAdminClient } from '@/lib/supabase/server';

/**
 * Extra numbers for /operations/connector beyond usage.ts: health, change
 * outcomes, revenue and a per-user view. Everything here comes from our own
 * tables (mcp_tool_calls, subscriptions, mcp_connector_grants). Stripe stays the
 * source of truth for money; these are estimates for fast reading.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const CLAUDE_PLAN_PRICE_SAR = 149;
/** Errors the customer's own flow causes. They are not platform faults. */
export const NON_FAULT_CODES = new Set(['subscription_required', 'invalid_id', 'no_account', 'recommendation_not_found', 'recommendation_locked', 'recommendation_expired', 'account_not_found', 'quota_exceeded', 'manual_review_required']);

export type CallRow = {
  user_id: string;
  tool: string;
  ok: boolean;
  error_code: string | null;
  duration_ms: number | null;
  customer_id: string | null;
  action_type: string | null;
  created_at: string;
};

export type HealthSummary = {
  calls24h: number;
  faults24h: number;
  faultRate24h: number;
  p50Ms: number | null;
  p95Ms: number | null;
  slowTools: Array<{ tool: string; p95Ms: number; calls: number }>;
  daily: Array<{ day: string; calls: number; errors: number; faults: number; newUsers: number }>;
};

export type ChangesSummary = {
  prepared30d: number;
  applied30d: number;
  applyFailed30d: number;
  undone30d: number;
  byType: Array<{ type: string; applied: number; failed: number }>;
  byAccount: Array<{ customerId: string; calls: number; users: number; applied: number }>;
};

export type RevenueSummary = {
  paying: number;
  trialing: number;
  pastDue: number;
  canceled30d: number;
  trialToPaidPct: number | null;
  claudeMrrSar: number;
  otherPlans: Array<{ plan: string; count: number }>;
};

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function isFault(row: Pick<CallRow, 'ok' | 'error_code'>) {
  return !row.ok && !NON_FAULT_CODES.has(row.error_code ?? 'unknown');
}

function riyadhDay(ms: number) {
  return new Date(ms + 3 * HOUR).toISOString().slice(0, 10);
}

export function summarizeHealth(calls: CallRow[], firstConnect: Map<string, string>, now: number): HealthSummary {
  const recent = calls.filter((c) => now - new Date(c.created_at).getTime() <= DAY);
  const faults = recent.filter(isFault);
  const durations = recent.map((c) => c.duration_ms).filter((d): d is number => typeof d === 'number');
  const perTool = new Map<string, number[]>();
  for (const c of calls) {
    if (typeof c.duration_ms !== 'number' || now - new Date(c.created_at).getTime() > 7 * DAY) continue;
    perTool.set(c.tool, [...(perTool.get(c.tool) ?? []), c.duration_ms]);
  }
  const slowTools = [...perTool.entries()]
    .filter(([, v]) => v.length >= 3)
    .map(([tool, v]) => ({ tool, p95Ms: percentile(v, 95) ?? 0, calls: v.length }))
    .sort((a, b) => b.p95Ms - a.p95Ms)
    .slice(0, 6);
  const days = new Map<string, { calls: number; errors: number; faults: number; newUsers: number }>();
  for (let i = 29; i >= 0; i -= 1) days.set(riyadhDay(now - i * DAY), { calls: 0, errors: 0, faults: 0, newUsers: 0 });
  for (const c of calls) {
    const d = days.get(riyadhDay(new Date(c.created_at).getTime()));
    if (!d) continue;
    d.calls += 1;
    if (!c.ok) d.errors += 1;
    if (isFault(c)) d.faults += 1;
  }
  for (const at of firstConnect.values()) {
    const d = days.get(riyadhDay(new Date(at).getTime()));
    if (d) d.newUsers += 1;
  }
  return {
    calls24h: recent.length,
    faults24h: faults.length,
    faultRate24h: recent.length ? Math.round((faults.length / recent.length) * 1000) / 10 : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    slowTools,
    daily: [...days.entries()].map(([day, v]) => ({ day, ...v })),
  };
}

export function summarizeChanges(calls: CallRow[], now: number): ChangesSummary {
  const month = calls.filter((c) => now - new Date(c.created_at).getTime() <= 30 * DAY);
  const byType = new Map<string, { applied: number; failed: number }>();
  const byAccount = new Map<string, { calls: number; users: Set<string>; applied: number }>();
  let prepared = 0;
  let applied = 0;
  let failed = 0;
  let undone = 0;
  for (const c of month) {
    if (c.tool === 'prepare_change' && c.ok) prepared += 1;
    if (c.tool === 'undo_change' && c.ok) undone += 1;
    if (c.tool === 'apply_change') {
      const type = c.action_type ?? 'غير محدد';
      const t = byType.get(type) ?? { applied: 0, failed: 0 };
      if (c.ok) {
        applied += 1;
        t.applied += 1;
      } else {
        failed += 1;
        t.failed += 1;
      }
      byType.set(type, t);
    }
    if (c.customer_id) {
      const a = byAccount.get(c.customer_id) ?? { calls: 0, users: new Set<string>(), applied: 0 };
      a.calls += 1;
      a.users.add(c.user_id);
      if (c.tool === 'apply_change' && c.ok) a.applied += 1;
      byAccount.set(c.customer_id, a);
    }
  }
  return {
    prepared30d: prepared,
    applied30d: applied,
    applyFailed30d: failed,
    undone30d: undone,
    byType: [...byType.entries()].map(([type, v]) => ({ type, ...v })).sort((a, b) => b.applied + b.failed - (a.applied + a.failed)),
    byAccount: [...byAccount.entries()]
      .map(([customerId, v]) => ({ customerId, calls: v.calls, users: v.users.size, applied: v.applied }))
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 15),
  };
}

export type SubRow = { user_id: string; plan: string; status: string | null; created_at: string; canceled_at: string | null };

export function summarizeRevenue(subs: SubRow[], now: number): RevenueSummary {
  const latest = new Map<string, SubRow>();
  for (const s of subs) {
    const prev = latest.get(s.user_id);
    if (!prev || s.created_at > prev.created_at) latest.set(s.user_id, s);
  }
  const rows = [...latest.values()];
  const paying = rows.filter((r) => r.status === 'active');
  const trialing = rows.filter((r) => r.status === 'trialing');
  const canceled30d = rows.filter((r) => r.status === 'canceled' && r.canceled_at && now - new Date(r.canceled_at).getTime() <= 30 * DAY).length;
  const decided = paying.length + canceled30d;
  const others = new Map<string, number>();
  for (const r of paying) if (r.plan !== 'claude') others.set(r.plan, (others.get(r.plan) ?? 0) + 1);
  return {
    paying: paying.length,
    trialing: trialing.length,
    pastDue: rows.filter((r) => r.status === 'past_due').length,
    canceled30d,
    trialToPaidPct: decided ? Math.round((paying.length / decided) * 100) : null,
    claudeMrrSar: paying.filter((r) => r.plan === 'claude').length * CLAUDE_PLAN_PRICE_SAR,
    otherPlans: [...others.entries()].map(([plan, count]) => ({ plan, count })),
  };
}

export type ConnectorDashboard = {
  health: HealthSummary;
  changes: ChangesSummary;
  revenue: RevenueSummary;
  accountNames: Record<string, string>;
};

export async function loadConnectorDashboard(now = Date.now()): Promise<ConnectorDashboard> {
  const admin = createAdminClient();
  const since = new Date(now - 30 * DAY).toISOString();
  const [{ data: calls }, { data: tokens }] = await Promise.all([
    admin
      .from('mcp_tool_calls')
      .select('user_id, tool, ok, error_code, duration_ms, customer_id, action_type, created_at')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(20_000),
    admin.from('mcp_oauth_tokens').select('user_id, created_at').order('created_at', { ascending: true }).limit(20_000),
  ]);
  const firstConnect = new Map<string, string>();
  for (const t of tokens ?? []) if (!firstConnect.has(t.user_id)) firstConnect.set(t.user_id, t.created_at);
  const userIds = [...firstConnect.keys()].slice(0, 1000);
  const { data: subs } = userIds.length
    ? await admin.from('subscriptions').select('user_id, plan, status, created_at, canceled_at').in('user_id', userIds)
    : { data: [] as SubRow[] };
  const rows = (calls ?? []) as CallRow[];
  const changes = summarizeChanges(rows, now);
  const ids = changes.byAccount.map((a) => a.customerId);
  const accountNames: Record<string, string> = {};
  if (ids.length) {
    const { data: accounts } = await admin.from('google_ads_accounts').select('customer_id, customer_name').limit(5000);
    for (const a of accounts ?? []) {
      const key = String(a.customer_id ?? '').replace(/\D/g, '');
      if (ids.includes(key) && a.customer_name) accountNames[key] = a.customer_name;
    }
  }
  return {
    health: summarizeHealth(rows, firstConnect, now),
    changes,
    revenue: summarizeRevenue((subs ?? []) as SubRow[], now),
    accountNames,
  };
}

export type ConnectorUserDetail = {
  userId: string;
  email: string | null;
  connectedAt: string | null;
  subscription: { plan: string | null; status: string | null; trialEndsAt: string | null } | null;
  grantedAccounts: Array<{ customerId: string; name: string | null }> | null;
  tools: Array<{ tool: string; calls: number; errors: number }>;
  accounts: Array<{ customerId: string; name: string | null; calls: number }>;
  recent: Array<{ at: string; tool: string; ok: boolean; errorCode: string | null; durationMs: number | null; customerId: string | null; actionType: string | null }>;
};

export async function loadConnectorUser(userId: string): Promise<ConnectorUserDetail | null> {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return null;
  const admin = createAdminClient();
  const [{ data: user }, { data: token }, { data: sub }, { data: calls }, { data: grant }, { data: accounts }] = await Promise.all([
    admin.from('users').select('id, email').eq('id', userId).maybeSingle(),
    admin.from('mcp_oauth_tokens').select('created_at').eq('user_id', userId).order('created_at', { ascending: true }).limit(1).maybeSingle(),
    admin.from('subscriptions').select('plan, status, trial_ends_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    admin
      .from('mcp_tool_calls')
      .select('tool, ok, error_code, duration_ms, customer_id, action_type, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(500),
    admin.from('mcp_connector_grants').select('customer_ids').eq('user_id', userId).maybeSingle(),
    admin.from('google_ads_accounts').select('customer_id, customer_name').eq('user_id', userId).limit(200),
  ]);
  if (!user && !token) return null;
  const names = new Map<string, string | null>();
  for (const a of accounts ?? []) names.set(String(a.customer_id ?? '').replace(/\D/g, ''), a.customer_name ?? null);
  const rows = calls ?? [];
  const tools = new Map<string, { calls: number; errors: number }>();
  const touched = new Map<string, number>();
  for (const c of rows) {
    const t = tools.get(c.tool) ?? { calls: 0, errors: 0 };
    t.calls += 1;
    if (!c.ok) t.errors += 1;
    tools.set(c.tool, t);
    if (c.customer_id) touched.set(c.customer_id, (touched.get(c.customer_id) ?? 0) + 1);
  }
  const grantIds = grant ? ((grant.customer_ids as string[] | null) ?? []).map((id) => String(id).replace(/\D/g, '')) : null;
  return {
    userId,
    email: user?.email ?? null,
    connectedAt: token?.created_at ?? null,
    subscription: sub ? { plan: sub.plan ?? null, status: sub.status ?? null, trialEndsAt: sub.trial_ends_at ?? null } : null,
    grantedAccounts: grantIds ? grantIds.map((customerId) => ({ customerId, name: names.get(customerId) ?? null })) : null,
    tools: [...tools.entries()].map(([tool, v]) => ({ tool, ...v })).sort((a, b) => b.calls - a.calls),
    accounts: [...touched.entries()].map(([customerId, count]) => ({ customerId, name: names.get(customerId) ?? null, calls: count })).sort((a, b) => b.calls - a.calls),
    recent: rows.slice(0, 100).map((c) => ({ at: c.created_at, tool: c.tool, ok: c.ok, errorCode: c.error_code, durationMs: c.duration_ms, customerId: c.customer_id, actionType: c.action_type })),
  };
}
