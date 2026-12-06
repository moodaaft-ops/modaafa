import { createAdminClient } from '@/lib/supabase/server';
import { decrypt } from '@/lib/crypto';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import {
  queryCampaignRangePerformanceWithLoginFallback,
  type CampaignRangePerformance,
} from '@/lib/google-ads/range-performance';
import { listAccounts, resolveAccount, type McpAccount } from './context';
import type { McpTool } from './tools';

/**
 * accounts_overview (agencies: which account needs me today?) and
 * weekly_report (one account, this week against last week). Both read
 * Google Ads only; nothing changes.
 */

const MAX_ACCOUNTS = 25;
const CONCURRENCY = 4;

export type PeriodTotals = { cost: number; clicks: number; impressions: number; conversions: number; conversion_value: number };

export function totals(rows: CampaignRangePerformance[]): PeriodTotals {
  const t = { cost: 0, clicks: 0, impressions: 0, conversions: 0, conversion_value: 0 };
  for (const r of rows) {
    t.cost += r.metrics.cost || 0;
    t.clicks += r.metrics.clicks || 0;
    t.impressions += r.metrics.impressions || 0;
    t.conversions += r.metrics.conversions || 0;
    t.conversion_value += r.metrics.conversion_value || 0;
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    cost: round(t.cost),
    clicks: Math.round(t.clicks),
    impressions: Math.round(t.impressions),
    conversions: round(t.conversions),
    conversion_value: round(t.conversion_value),
  };
}

export function pctChange(now: number, before: number) {
  if (!before) return now ? null : 0;
  return Math.round(((now - before) / before) * 1000) / 10;
}

export type AccountFlag = { code: string; weight: number; text_ar: string };

/** Pure: what deserves attention in one account, heaviest first. */
export function flagsFor(input: {
  thisWeek: PeriodTotals;
  lastWeek: PeriodTotals;
  enabledCampaigns: number;
  pendingChanges: number;
  healthScore: number | null;
}): AccountFlag[] {
  const { thisWeek: a, lastWeek: b } = input;
  const flags: AccountFlag[] = [];
  if (a.cost > 0 && a.conversions === 0) flags.push({ code: 'spend_no_conversions', weight: 50, text_ar: 'صرف هذا الأسبوع بدون أي تحويل' });
  const costUp = pctChange(a.cost, b.cost);
  const convDown = pctChange(a.conversions, b.conversions);
  if (b.conversions >= 3 && convDown !== null && convDown <= -30) flags.push({ code: 'conversions_dropped', weight: 40, text_ar: `التحويلات نزلت ${Math.abs(convDown)}% عن الأسبوع اللي قبل` });
  if (b.cost > 0 && costUp !== null && costUp >= 30) flags.push({ code: 'cost_jumped', weight: 30, text_ar: `الصرف زاد ${costUp}% عن الأسبوع اللي قبل` });
  const cpaNow = a.conversions ? a.cost / a.conversions : null;
  const cpaBefore = b.conversions ? b.cost / b.conversions : null;
  if (cpaNow && cpaBefore && b.conversions >= 3 && cpaNow >= cpaBefore * 1.3) flags.push({ code: 'cpa_up', weight: 30, text_ar: `تكلفة التحويل زادت ${Math.round(((cpaNow - cpaBefore) / cpaBefore) * 100)}%` });
  if (input.enabledCampaigns === 0) flags.push({ code: 'nothing_running', weight: 20, text_ar: 'ما فيه حملة شغالة' });
  if (input.healthScore !== null && input.healthScore < 60) flags.push({ code: 'low_health', weight: 15, text_ar: `درجة الحساب في آخر فحص ${input.healthScore}` });
  if (input.pendingChanges > 0) flags.push({ code: 'pending_changes', weight: 10, text_ar: `${input.pendingChanges} تعديل جاهز ينتظر موافقتك` });
  return flags.sort((x, y) => y.weight - x.weight);
}

function riyadhDay(offset: number) {
  return new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
}

export function weekRanges() {
  return {
    thisWeek: { from: riyadhDay(-7), to: riyadhDay(-1) },
    lastWeek: { from: riyadhDay(-14), to: riyadhDay(-8) },
  };
}

async function readRange(account: McpAccount, from: string, to: string) {
  return queryCampaignRangePerformanceWithLoginFallback({
    customerId: account.customer_id,
    refreshToken: decrypt(account.refresh_token_encrypted),
    loginCustomerId: account.manager_id,
    currencyCode: account.currency_code,
    from,
    to,
  });
}

async function accountDbSignals(accountIds: string[]) {
  const admin = createAdminClient();
  const [{ data: pending }, { data: audits }] = await Promise.all([
    admin.from('recommendations').select('account_id').in('account_id', accountIds).in('status', ['pending', 'approved']).limit(2000),
    admin.from('audits').select('account_id, health_score, ran_at').in('account_id', accountIds).order('ran_at', { ascending: false }).limit(500),
  ]);
  const pendingBy = new Map<string, number>();
  for (const row of pending ?? []) pendingBy.set(row.account_id, (pendingBy.get(row.account_id) ?? 0) + 1);
  const healthBy = new Map<string, number | null>();
  for (const row of audits ?? []) if (!healthBy.has(row.account_id)) healthBy.set(row.account_id, row.health_score ?? null);
  return { pendingBy, healthBy };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

export const accountsOverviewTool: McpTool = {
  name: 'accounts_overview',
  title: 'كل الحسابات في نظرة',
  description:
    'For users with several Google Ads accounts (agencies, freelancers): every linked account this week against last week ' +
    '(cost, conversions, cost per conversion) with flags, ranked by what needs attention first. Read-only. Up to 25 accounts.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(_args, ctx) {
    const { accounts } = await listAccounts(ctx.userId);
    if (accounts.length === 0) return { accounts: [], next_step_ar: 'ما فيه حساب مربوط. شوف list_accounts.' };
    const list = accounts.slice(0, MAX_ACCOUNTS);
    const { thisWeek, lastWeek } = weekRanges();
    const { pendingBy, healthBy } = await accountDbSignals(list.map((a) => a.id));

    const rows = await mapLimit(list, CONCURRENCY, async (account) => {
      try {
        const [now, before] = await Promise.all([
          readRange(account, thisWeek.from, thisWeek.to),
          readRange(account, lastWeek.from, lastWeek.to),
        ]);
        const a = totals(now);
        const b = totals(before);
        const enabledCampaigns = now.filter((c) => String(c.status).toUpperCase() === 'ENABLED').length;
        const flags = flagsFor({
          thisWeek: a,
          lastWeek: b,
          enabledCampaigns,
          pendingChanges: pendingBy.get(account.id) ?? 0,
          healthScore: healthBy.get(account.id) ?? null,
        });
        return {
          customer_id: normalizeCustomerId(account.customer_id),
          name: account.customer_name,
          currency: account.currency_code || 'SAR',
          this_week: a,
          last_week: b,
          cost_change_pct: pctChange(a.cost, b.cost),
          conversions_change_pct: pctChange(a.conversions, b.conversions),
          cost_per_conversion: a.conversions ? Math.round((a.cost / a.conversions) * 100) / 100 : null,
          enabled_campaigns: enabledCampaigns,
          flags,
          attention: flags.reduce((s, f) => s + f.weight, 0),
        };
      } catch {
        return {
          customer_id: normalizeCustomerId(account.customer_id),
          name: account.customer_name,
          error_ar: 'ما قدرنا نقرأ الحساب (الصلاحية أو الربط). شيك الربط من مُضاعِف.',
          flags: [{ code: 'read_failed', weight: 45, text_ar: 'تعذرت القراءة' }],
          attention: 45,
        };
      }
    });
    rows.sort((x, y) => y.attention - x.attention);
    return {
      period: { this_week: thisWeek, last_week: lastWeek },
      accounts: rows,
      skipped_accounts: Math.max(0, accounts.length - MAX_ACCOUNTS),
    };
  },
};

export const weeklyReportTool: McpTool = {
  name: 'weekly_report',
  title: 'تقرير الأسبوع',
  description:
    'One account\'s week in one call: last 7 days against the 7 before, top campaigns, what Modaafa applied this week and ' +
    'what is waiting for approval. Use it for a weekly check-in or when the user asks "how did we do this week". ' +
    'Write the answer as: what happened to the business, why, what we do next.',
  inputSchema: {
    type: 'object',
    properties: { customer_id: { type: 'string', description: 'Optional: defaults to the selected account.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const { thisWeek, lastWeek } = weekRanges();
    const [now, before] = await Promise.all([
      readRange(account, thisWeek.from, thisWeek.to),
      readRange(account, lastWeek.from, lastWeek.to),
    ]);
    const a = totals(now);
    const b = totals(before);
    const admin = createAdminClient();
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const [{ data: applied }, { data: pending }, { data: audit }] = await Promise.all([
      admin.from('ai_actions').select('id, action_type, description_ar, created_at, reverted_at').eq('account_id', account.id).gte('created_at', since).order('created_at', { ascending: false }).limit(20),
      admin.from('recommendations').select('id, title, severity, created_at').eq('account_id', account.id).in('status', ['pending', 'approved']).order('created_at', { ascending: false }).limit(10),
      admin.from('audits').select('health_score, ran_at').eq('account_id', account.id).order('ran_at', { ascending: false }).limit(1).maybeSingle(),
    ]);
    const enabledCampaigns = now.filter((c) => String(c.status).toUpperCase() === 'ENABLED').length;
    const flags = flagsFor({ thisWeek: a, lastWeek: b, enabledCampaigns, pendingChanges: pending?.length ?? 0, healthScore: audit?.health_score ?? null });
    const byCost = [...now].sort((x, y) => (y.metrics.cost || 0) - (x.metrics.cost || 0)).slice(0, 8);
    return {
      customer_id: normalizeCustomerId(account.customer_id),
      name: account.customer_name,
      currency: account.currency_code || 'SAR',
      period: { this_week: thisWeek, last_week: lastWeek },
      this_week: a,
      last_week: b,
      cost_change_pct: pctChange(a.cost, b.cost),
      conversions_change_pct: pctChange(a.conversions, b.conversions),
      cost_per_conversion: { this_week: a.conversions ? Math.round((a.cost / a.conversions) * 100) / 100 : null, last_week: b.conversions ? Math.round((b.cost / b.conversions) * 100) / 100 : null },
      top_campaigns: byCost.map((c) => ({ name: c.name, status: c.status, type: c.type, cost: c.metrics.cost, clicks: c.metrics.clicks, conversions: c.metrics.conversions, cpa: c.metrics.cpa })),
      flags,
      applied_this_week: (applied ?? []).map((x: any) => ({ action_id: x.id, type: x.action_type, description_ar: x.description_ar, at: x.created_at, reverted: Boolean(x.reverted_at) })),
      waiting_for_approval: (pending ?? []).map((x: any) => ({ recommendation_id: x.id, title: x.title, severity: x.severity })),
      health_score: audit?.health_score ?? null,
    };
  },
};
