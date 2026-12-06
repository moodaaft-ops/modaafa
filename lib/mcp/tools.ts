import { NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { decrypt } from '@/lib/crypto';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { queryCampaignRangePerformanceWithLoginFallback } from '@/lib/google-ads/range-performance';
import { executeAudit } from '@/lib/audit/execute';
import { auditAccessMessage, completeAuditAccess, releaseAuditAccess, reserveAuditAccess } from '@/lib/billing/free-audit';
import { featureAccessMessage } from '@/lib/billing/entitlements';
import { claimTrialAccountIfTrialing } from '@/lib/billing/trial-account-claim';
import { createRecommendationActionHandler } from '@/lib/recommendations/action-handler';
import { JARVIS_READ_TOOLS, runReadTool } from '@/lib/jarvis/tools';
import { prepareChange, prepareChangeToolFor } from '@/lib/jarvis/prepare-change';
import { isExtendedActionsEnabled } from '@/lib/ai/extended-actions/flag';
import { isAdsStudioActive } from '@/lib/ads/flag';
import { formatPlaybookResult, readPlaybook } from '@/lib/jarvis/playbook';
import { getPlatformHistory, GET_PLATFORM_HISTORY_TOOL } from '@/lib/jarvis/db-tools';
import {
  appendEvidence,
  listAccounts,
  loadEvidence,
  MAX_EVIDENCE_BATCHES,
  McpUserError,
  replayRegistry,
  resolveAccount,
  selectAccount,
  subscriptionFor,
  toolContextFor,
} from './context';
import { getUserScopedClient } from './user-session';
import { undoAction } from './rollback';
import { assertAccountCovered } from './plan-seats';
import { planCampaignTool } from './launch-tool';
import { keywordIdeasTool } from './keyword-tool';
import { accountsOverviewTool, weeklyReportTool } from './overview-tool';
import { startSubscriptionTool } from './billing-tool';

export type McpCallContext = { userId: string; clientId: string; req: NextRequest };

export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  /** Needs an active subscription or trial. */
  paid?: boolean;
  run(args: Record<string, unknown>, ctx: McpCallContext): Promise<unknown>;
};

const CUSTOMER_ID_PROP = {
  customer_id: {
    type: 'string',
    description: 'Google Ads customer id (10 digits). Optional: defaults to the selected account (see list_accounts).',
  },
};

const BILLING_URL = () => `${(process.env.NEXT_PUBLIC_APP_URL || 'https://ai.modaafa.com').replace(/\/$/, '')}/billing`;

function withCustomerId(schema: Record<string, unknown>) {
  const properties = { ...((schema.properties as Record<string, unknown>) ?? {}), ...CUSTOMER_ID_PROP };
  return { ...schema, type: 'object', properties };
}

function withoutCustomerId(args: Record<string, unknown>) {
  const { customer_id: _ignored, ...rest } = args;
  return rest;
}

function isoDate(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function riyadhDate(offsetDays: number) {
  const now = new Date(Date.now() + 3 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

async function emailFor(userId: string) {
  const { data } = await createAdminClient().auth.admin.getUserById(userId);
  return data?.user?.email ?? null;
}

// ---------------------------------------------------------------------------
// Account tools
// ---------------------------------------------------------------------------

const listAccountsTool: McpTool = {
  name: 'list_accounts',
  title: 'حسابات قوقل أدس المربوطة',
  description:
    'List the Google Ads accounts linked to this Modaafa user and which one is selected. Call this first in a new conversation.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(_args, ctx) {
    const { business, accounts, selected } = await listAccounts(ctx.userId);
    const email = await emailFor(ctx.userId);
    const { access, paid } = await subscriptionFor(ctx.userId, email);
    return {
      business: business ? { name: business.name, sector: business.sector } : null,
      selected_customer_id: selected ? normalizeCustomerId(selected.customer_id) : null,
      accounts: accounts.map((a) => ({
        customer_id: normalizeCustomerId(a.customer_id),
        name: a.customer_name,
        currency: a.currency_code,
        write_access: a.write_access ?? 'unknown',
      })),
      subscription: { active: paid, plan: access.plan, status: access.status, trial_ends_at: access.trialEndsAt },
      ...(accounts.length === 0
        ? { next_step_ar: 'ما فيه حساب مربوط. اربط حساب قوقل أدس من ai.modaafa.com/onboarding وبعدها ارجع.' }
        : {}),
    };
  },
};

const selectAccountTool: McpTool = {
  name: 'select_account',
  title: 'اختيار الحساب',
  description: 'Make one linked Google Ads account the default for later calls (same choice as in the Modaafa dashboard).',
  inputSchema: {
    type: 'object',
    properties: { customer_id: CUSTOMER_ID_PROP.customer_id },
    required: ['customer_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const account = await selectAccount(ctx.userId, String(args.customer_id ?? ''));
    return { selected_customer_id: normalizeCustomerId(account.customer_id), name: account.customer_name };
  },
};

const subscriptionTool: McpTool = {
  name: 'get_subscription',
  title: 'حالة الاشتراك',
  description:
    'The user\'s Modaafa plan, trial and what it unlocks. Free users can read and audit; preparing and applying changes needs a subscription.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(_args, ctx) {
    const email = await emailFor(ctx.userId);
    const { access, paid } = await subscriptionFor(ctx.userId, email);
    return {
      active: paid,
      plan: access.plan,
      status: access.status,
      trial_ends_at: access.trialEndsAt,
      current_period_end: access.currentPeriodEnd,
      free_includes_ar: 'القراءة الكاملة للحساب، الفحص المجاني (فحصين لكل حساب)، الكتيّب، والتراجع عن أي تعديل سابق',
      paid_includes_ar: 'تجهيز التعديلات وتنفيذها على الحساب بعد موافقتك',
      billing_url: BILLING_URL(),
    };
  },
};

// ---------------------------------------------------------------------------
// Read tools (the same ones Modaafa's own assistant uses)
// ---------------------------------------------------------------------------

function wrapReadTool(tool: (typeof JARVIS_READ_TOOLS)[number]): McpTool {
  return {
    name: tool.name,
    title: tool.name,
    description:
      tool.description +
      ' Rows carry short refs (cmp_1, st_3, kw_2...). Keep them: prepare_change points at these refs.',
    inputSchema: withCustomerId(tool.input_schema),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const { business, account } = await resolveAccount(ctx.userId, args.customer_id);
      const email = await emailFor(ctx.userId);
      const result = await runReadTool(tool.name, withoutCustomerId(args), toolContextFor(account, business, email));
      if (!result.ok) throw new McpUserError(result.error, result.message_ar);
      let { batches, registry } = await loadEvidence(ctx.userId, account.id);
      if (batches.length >= MAX_EVIDENCE_BATCHES) {
        batches = [];
        registry = replayRegistry([]);
      }
      const summary = registry.add(result.summary, result.rows);
      await appendEvidence(ctx.userId, account.id, batches, result.rows);
      return { customer_id: normalizeCustomerId(account.customer_id), currency: account.currency_code || 'SAR', ...summary };
    },
  };
}

const performanceTool: McpTool = {
  name: 'get_campaign_performance',
  title: 'أداء الحملات لفترة',
  description:
    'Campaign metrics (cost, clicks, impressions, conversions, value) for any date range. Dates YYYY-MM-DD, Riyadh time. Defaults to the last 30 days.',
  inputSchema: {
    type: 'object',
    properties: {
      from: { type: 'string', description: 'Start date YYYY-MM-DD' },
      to: { type: 'string', description: 'End date YYYY-MM-DD' },
      ...CUSTOMER_ID_PROP,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const to = isoDate(args.to) ?? riyadhDate(-1);
    const from = isoDate(args.from) ?? riyadhDate(-30);
    if (from > to) throw new McpUserError('invalid_range', 'تاريخ البداية بعد تاريخ النهاية.');
    const rows = await queryCampaignRangePerformanceWithLoginFallback({
      customerId: account.customer_id,
      refreshToken: decrypt(account.refresh_token_encrypted),
      loginCustomerId: account.manager_id,
      currencyCode: account.currency_code,
      from,
      to,
    });
    return {
      customer_id: normalizeCustomerId(account.customer_id),
      currency: account.currency_code || 'SAR',
      from,
      to,
      campaigns: rows.slice(0, 100),
    };
  },
};

const historyTool: McpTool = {
  name: GET_PLATFORM_HISTORY_TOOL.name,
  title: 'سجل مُضاعِف على الحساب',
  description: GET_PLATFORM_HISTORY_TOOL.description,
  inputSchema: withCustomerId(GET_PLATFORM_HISTORY_TOOL.input_schema as Record<string, unknown>),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    return getPlatformHistory(createAdminClient(), account.id, withoutCustomerId(args), new Date());
  },
};

const playbookTool: McpTool = {
  name: 'read_playbook',
  title: 'كتيّب خبرة إعلانات قوقل',
  description:
    'Read chunks of Modaafa\'s Google Ads playbook (Saudi and Gulf market) by id, from the index in the server instructions. ' +
    'Read the relevant chunk before advising on bidding, budgets, tracking, structure, diagnosis or policy. Max 2 ids per call.',
  inputSchema: {
    type: 'object',
    properties: {
      ids: { type: 'array', items: { type: 'string', pattern: '^[a-z]{2,6}-[0-9]{2,3}$' }, minItems: 1, maxItems: 2 },
    },
    required: ['ids'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args) {
    const result = await readPlaybook(createAdminClient(), args.ids);
    return formatPlaybookResult(result);
  },
};

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

const latestAuditTool: McpTool = {
  name: 'get_latest_audit',
  title: 'آخر فحص للحساب',
  description: 'The latest saved Modaafa audit for the account: health score, category scores, findings and estimated monthly waste.',
  inputSchema: withCustomerId({ type: 'object', properties: {}, additionalProperties: false }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const { data } = await createAdminClient()
      .from('audits')
      .select('id, health_score, category_scores, findings, estimated_monthly_waste, ran_at')
      .eq('account_id', account.id)
      .order('ran_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!data) return { audit: null, next_step_ar: 'ما فيه فحص محفوظ لهذا الحساب. شغّل run_audit.' };
    return { customer_id: normalizeCustomerId(account.customer_id), audit: data };
  },
};

const runAuditTool: McpTool = {
  name: 'run_audit',
  title: 'فحص الحساب',
  description:
    'Run a full Modaafa audit on the account (takes up to a few minutes). It only reads Google Ads and saves the report and ' +
    'pending recommendations in Modaafa. Free: 2 audits per account. Then call get_latest_audit and list_changes.',
  inputSchema: withCustomerId({ type: 'object', properties: {}, additionalProperties: false }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const { client, email } = await getUserScopedClient(ctx.userId);
    const admin = createAdminClient();
    const usage = await reserveAuditAccess({
      supabase: client,
      userId: ctx.userId,
      userEmail: email,
      accountId: account.id,
      customerId: account.customer_id,
    });
    if (!usage.ok) {
      throw new McpUserError(usage.reason, auditAccessMessage(usage.reason) ?? featureAccessMessage(usage.reason) ?? 'ما قدرنا نبدأ الفحص.');
    }
    await claimTrialAccountIfTrialing({ admin, userId: ctx.userId, customerId: account.customer_id, source: 'audit_during_trial' });
    try {
      const outcome = await executeAudit({ supabase: admin, admin, userId: ctx.userId, account, onProgress: () => undefined });
      await completeAuditAccess({ admin, userId: ctx.userId, accountId: account.id, access: usage });
      return {
        audit_id: outcome.auditId,
        health_score: outcome.healthScore,
        findings_count: outcome.findingsCount,
        sync_error: outcome.syncError,
        free_audits_left: usage.source === 'subscription' ? null : usage.remaining,
        next_step: 'Call get_latest_audit for the findings and list_changes for the pending recommendations.',
      };
    } catch (error) {
      await releaseAuditAccess(ctx.userId, usage);
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// Changes: prepare, list, apply, dismiss, undo
// ---------------------------------------------------------------------------

function prepareChangeSchema() {
  const tool = isExtendedActionsEnabled() ? prepareChangeToolFor(true, isAdsStudioActive()) : prepareChangeToolFor(false);
  return { description: tool.description ?? '', schema: withCustomerId(tool.input_schema as Record<string, unknown>) };
}

const prepareChangeTool: McpTool = {
  name: 'prepare_change',
  title: 'تجهيز تعديل للاعتماد',
  get description() {
    return (
      prepareChangeSchema().description.replace('in THIS turn', 'earlier in this conversation (the last few hours)') +
      ' It returns a recommendation_id. Nothing changes in Google Ads until apply_change.'
    );
  },
  get inputSchema() {
    return prepareChangeSchema().schema;
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  paid: true,
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    await assertAccountCovered(ctx.userId, account.id);
    const { registry } = await loadEvidence(ctx.userId, account.id);
    const outcome = await prepareChange(withoutCustomerId(args), {
      registry,
      accountId: account.id,
      customerId: normalizeCustomerId(account.customer_id),
      currencyCode: account.currency_code || 'SAR',
      sessionId: null,
      subscriptionActive: true,
      admin: createAdminClient(),
      proposalsThisTurn: 0,
      now: new Date(),
      writeAccess: account.write_access === 'full' || account.write_access === 'read_only' ? account.write_access : 'unknown',
    });
    if (!outcome.ok) throw new McpUserError(outcome.code, outcome.modelText);
    return { recommendation_id: outcome.recommendationId, created: outcome.created, card: outcome.card, note: outcome.modelText };
  },
};

const CHANGE_STATUSES = ['pending', 'approved', 'applied', 'failed', 'dismissed', 'open', 'all'] as const;

const listChangesTool: McpTool = {
  name: 'list_changes',
  title: 'التعديلات والتوصيات',
  description:
    'Recommendations for the account from audits, the nightly optimizer and prepare_change. status "open" (default) = pending or approved.',
  inputSchema: withCustomerId({
    type: 'object',
    properties: { status: { type: 'string', enum: [...CHANGE_STATUSES] }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
    additionalProperties: false,
  }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const status = (CHANGE_STATUSES as readonly string[]).includes(String(args.status)) ? String(args.status) : 'open';
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
    let query = createAdminClient()
      .from('recommendations')
      .select('id, status, severity, category, title, description, expected_impact, action_payload, created_at, applied_at')
      .eq('account_id', account.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status === 'open') query = query.in('status', ['pending', 'approved']);
    else if (status !== 'all') query = query.eq('status', status);
    const { data } = await query;
    return {
      customer_id: normalizeCustomerId(account.customer_id),
      changes: (data ?? []).map((r: any) => ({
        recommendation_id: r.id,
        status: r.status,
        severity: r.severity,
        category: r.category,
        title: r.title,
        description: r.description,
        operation: r.action_payload?.operation ?? null,
        expected_impact: r.expected_impact,
        created_at: r.created_at,
        applied_at: r.applied_at,
      })),
    };
  },
};

async function runRecommendationIntent(ctx: McpCallContext, recommendationId: string, intent: 'approve_execute' | 'dismiss') {
  if (!/^[0-9a-f-]{36}$/i.test(recommendationId)) throw new McpUserError('invalid_id', 'رقم التوصية غير صحيح.');
  const { client } = await getUserScopedClient(ctx.userId);
  const handler = createRecommendationActionHandler({ createServerClient: (async () => client) as any });
  const form = new FormData();
  form.set('recommendation_id', recommendationId);
  form.set('intent', intent);
  form.set('next', '/optimizer');
  const origin = new URL(ctx.req.url).origin;
  const res = await handler(
    new NextRequest(`${origin}/api/recommendations/action`, {
      method: 'POST',
      body: form,
      headers: { 'x-forwarded-for': ctx.req.headers.get('x-forwarded-for') ?? '' },
    })
  );
  const location = res.headers.get('location');
  const params = location ? new URL(location, origin).searchParams : new URLSearchParams();
  const error = params.get('error');
  if (error) throw new McpUserError(error, RECOMMENDATION_ERRORS_AR[error] ?? `ما تم التنفيذ (${error}).`);
  return { executed: params.get('executed') === '1', updated: params.get('updated') === '1', approved: params.get('approved') === '1' };
}

const RECOMMENDATION_ERRORS_AR: Record<string, string> = {
  subscription_required: 'التنفيذ يحتاج اشتراك مُضاعِف أو تجربة مفعّلة. رابط التفعيل في get_subscription.',
  recommendation_not_found: 'التوصية مو موجودة أو مو لحسابك.',
  recommendation_locked: 'التوصية تغيرت حالتها، اعرض list_changes من جديد.',
  manual_review_required: 'هذي التوصية خطوات يدوية، ما تتنفذ آلياً. اعرض خطواتها للعميل.',
  recommendation_expired: 'التوصية قديمة وبياناتها تغيرت. اقرأ الحساب من جديد وجهّز تعديل جديد.',
  blocked_by_guardrails: 'حدود الأمان في مُضاعِف رفضت التعديل (حجم التغيير أو تكراره). لا تحاول تتجاوزها.',
  already_executing: 'التعديل جاري تنفيذه الحين.',
  account_not_found: 'الحساب مو مربوط أو مفصول.',
  execution_failed: 'قوقل رفضت التعديل. ما تغير شي في الحساب.',
  quota_exceeded: 'وصلت حد التنفيذ في خطتك هذا الشهر.',
};

const applyChangeTool: McpTool = {
  name: 'apply_change',
  title: 'اعتماد وتنفيذ تعديل',
  description:
    'Approve AND apply one pending recommendation to the live Google Ads account. ONLY call this after the user explicitly ' +
    'approved this exact change in the conversation. Modaafa runs a validate-only check and its guardrails first, and saves ' +
    'an undo record (see list_applied_changes / undo_change).',
  inputSchema: {
    type: 'object',
    properties: { recommendation_id: { type: 'string', description: 'From prepare_change or list_changes.' } },
    required: ['recommendation_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  paid: true,
  async run(args, ctx) {
    const recommendationId = String(args.recommendation_id ?? '');
    if (/^[0-9a-f-]{36}$/i.test(recommendationId)) {
      const { data: rec } = await createAdminClient().from('recommendations').select('account_id').eq('id', recommendationId).maybeSingle();
      if (rec?.account_id) await assertAccountCovered(ctx.userId, rec.account_id);
    }
    const result = await runRecommendationIntent(ctx, recommendationId, 'approve_execute');
    return {
      ...result,
      message_ar: result.executed ? 'تم التنفيذ على الحساب، وتقدر تتراجع عنه خلال 30 يوم.' : 'انعتمد التعديل وما انفذ بعد.',
    };
  },
};

const dismissChangeTool: McpTool = {
  name: 'dismiss_change',
  title: 'تجاهل توصية',
  description: 'Dismiss one pending recommendation the user does not want.',
  inputSchema: {
    type: 'object',
    properties: { recommendation_id: { type: 'string' } },
    required: ['recommendation_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    await runRecommendationIntent(ctx, String(args.recommendation_id ?? ''), 'dismiss');
    return { dismissed: true };
  },
};

const appliedChangesTool: McpTool = {
  name: 'list_applied_changes',
  title: 'التعديلات المنفذة',
  description: 'Changes Modaafa applied to the account, newest first, with whether each can still be undone (30 days).',
  inputSchema: withCustomerId({
    type: 'object',
    properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } },
    additionalProperties: false,
  }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
    const { data } = await createAdminClient()
      .from('ai_actions')
      .select('id, action_type, description_ar, reason, rollback_payload, rollback_status, reverted_at, observed_impact, created_at')
      .eq('account_id', account.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    const now = Date.now();
    return {
      customer_id: normalizeCustomerId(account.customer_id),
      actions: (data ?? []).map((a: any) => ({
        action_id: a.id,
        type: a.action_type,
        description_ar: a.description_ar,
        reason: a.reason,
        created_at: a.created_at,
        reverted_at: a.reverted_at,
        observed_impact: a.observed_impact,
        can_undo:
          Boolean(a.rollback_payload?.reversible) &&
          !a.reverted_at &&
          a.rollback_status !== 'executing' &&
          now - new Date(a.created_at).getTime() <= 30 * 24 * 60 * 60 * 1000,
      })),
    };
  },
};

const undoChangeTool: McpTool = {
  name: 'undo_change',
  title: 'التراجع عن تعديل',
  description:
    'Undo one change Modaafa applied (action_id from list_applied_changes), within 30 days. Ask the user first. Always allowed, even without a subscription.',
  inputSchema: {
    type: 'object',
    properties: { action_id: { type: 'string' } },
    required: ['action_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async run(args, ctx) {
    return undoAction(ctx.userId, String(args.action_id ?? ''));
  },
};

export function buildTools(): McpTool[] {
  return [
    listAccountsTool,
    selectAccountTool,
    accountsOverviewTool,
    weeklyReportTool,
    subscriptionTool,
    startSubscriptionTool,
    performanceTool,
    keywordIdeasTool,
    ...JARVIS_READ_TOOLS.map(wrapReadTool),
    historyTool,
    playbookTool,
    latestAuditTool,
    runAuditTool,
    listChangesTool,
    prepareChangeTool,
    planCampaignTool,
    applyChangeTool,
    dismissChangeTool,
    appliedChangesTool,
    undoChangeTool,
  ];
}

export { BILLING_URL };
