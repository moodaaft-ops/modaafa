import { createAdminClient } from '@/lib/supabase/server';
import { decrypt } from '@/lib/crypto';
import { getCustomer, googleAdsRest } from '@/lib/google-ads/client';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { loadBuilderSignals } from '@/lib/ai/builder-signals';
import { campaignLaunchEnabled, campaignLaunchPmaxEnabled } from '@/lib/launch/flag';
import { readOfflineUploadInPlace, readPmaxInventory } from '@/lib/launch/pmax-inventory';
import { proposeLaunch } from '@/lib/launch/propose';
import { launchPreviewModel } from '@/lib/launch/preview';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { McpUserError, resolveAccount } from './context';
import type { McpTool } from './tools';
import { assertAccountCovered } from './plan-seats';

/**
 * plan_campaign: a brand-new campaign from scratch, through the same launch
 * pipeline the in-app builder uses (lib/launch). Claude writes the draft;
 * the server applies the builder gates, checks every line of copy, resolves
 * regions, and stores ONE pending «ابنِ الحملة موقوفة» card. Nothing is
 * created in Google Ads until apply_change, and even then the campaign is
 * built PAUSED: turning it on is a second card the user approves.
 */

const KEYWORD = {
  type: 'object',
  properties: {
    text: { type: 'string', maxLength: 80 },
    match_type: { type: 'string', enum: ['EXACT', 'PHRASE'] },
  },
  required: ['text'],
  additionalProperties: false,
};

const AD_GROUP = {
  type: 'object',
  properties: {
    name: { type: 'string', maxLength: 80, description: 'One tight theme per ad group (one service or product family).' },
    final_url: { type: 'string', description: 'Landing page for this group, on the business site. Defaults to landing_page.' },
    keywords: { type: 'array', items: KEYWORD, minItems: 1, maxItems: 40, description: 'Buyer-intent searches, PHRASE or EXACT. Arabic variants are added by the server.' },
    headlines: { type: 'array', items: { type: 'string', maxLength: 30 }, minItems: 3, maxItems: 15, description: 'RSA headlines, max 30 chars each. Aim for 10 to 15.' },
    descriptions: { type: 'array', items: { type: 'string', maxLength: 90 }, minItems: 2, maxItems: 4, description: 'RSA descriptions, max 90 chars each.' },
    path1: { type: 'string', maxLength: 15 },
    path2: { type: 'string', maxLength: 15 },
  },
  required: ['name', 'keywords', 'headlines', 'descriptions'],
  additionalProperties: false,
};

const DRAFT_KEYS = [
  'name',
  'type',
  'objective',
  'language',
  'daily_budget_sar',
  'bidding_strategy',
  'max_cpc_sar',
  'location_option',
  'target_regions',
  'landing_page',
  'ad_groups',
  'negative_keywords',
  'sitelinks',
  'callouts',
  'structured_snippet',
  'phone',
  'brand_names',
] as const;

export const planCampaignTool: McpTool = {
  name: 'plan_campaign',
  title: 'تخطيط حملة جديدة من الصفر',
  description:
    'Plan a NEW Google Ads campaign from scratch (Search by default; Shopping or Performance Max when it fits). ' +
    'Before calling: read the account (get_campaigns, get_conversion_health), read the playbook chunks on structure and ' +
    'bidding, and agree with the user on the goal, daily budget, regions, landing page and services. Write real Saudi ' +
    'buyer searches and ad copy from what the business actually offers; no prices, promises or claims the user did not give. ' +
    'The server applies Modaafa\'s builder gates (campaign type, bidding ladder, CPC cap, copy policy and length), may ' +
    'change or drop parts and says why, and returns a preview plus a recommendation_id. Show the preview to the user. ' +
    'Only after they approve, call apply_change with that id: the campaign is built PAUSED and spends nothing. A second ' +
    'card «شغّلها» then appears in list_changes; apply it only when the user explicitly says to turn the campaign on.',
  inputSchema: {
    type: 'object',
    properties: {
      brief: { type: 'string', maxLength: 600, description: 'What the user asked for, in their words (Arabic is fine).' },
      name: { type: 'string', maxLength: 100 },
      type: { type: 'string', enum: ['SEARCH', 'SHOPPING', 'PMAX'], description: 'Default SEARCH.' },
      objective: { type: 'string', enum: ['LEADS', 'SALES'] },
      language: { type: 'string', enum: ['ar', 'en'], description: 'Ad language. Default ar.' },
      daily_budget_sar: { type: 'number', minimum: 1, maximum: 5000, description: 'Daily budget in SAR the user agreed to.' },
      bidding_strategy: {
        type: 'string',
        enum: ['MAXIMIZE_CLICKS', 'MANUAL_CPC', 'MAXIMIZE_CONVERSIONS'],
        description: 'Starting point; the server enforces the bidding ladder (clicks until tracking and volume allow more).',
      },
      max_cpc_sar: { type: 'number', minimum: 0.1, description: 'Optional click ceiling; capped by the server.' },
      location_option: { type: 'string', enum: ['PRESENCE', 'PRESENCE_OR_INTEREST'], description: 'Default PRESENCE (people in the area).' },
      target_regions: {
        type: 'array',
        items: { type: 'string', maxLength: 60 },
        maxItems: 10,
        description: 'Cities or regions by name, e.g. ["الرياض", "جدة"]. Empty = all of Saudi Arabia.',
      },
      landing_page: { type: 'string', description: 'Main landing page URL. Defaults to the business website on file.' },
      ad_groups: { type: 'array', items: AD_GROUP, minItems: 1, maxItems: 6 },
      negative_keywords: { type: 'array', items: KEYWORD, maxItems: 100, description: 'Searches to block (jobs, free, competitors the user names...).' },
      sitelinks: {
        type: 'array',
        maxItems: 6,
        items: {
          type: 'object',
          properties: {
            link_text: { type: 'string', maxLength: 25 },
            description1: { type: 'string', maxLength: 35 },
            description2: { type: 'string', maxLength: 35 },
            final_url: { type: 'string' },
          },
          required: ['link_text', 'final_url'],
          additionalProperties: false,
        },
      },
      callouts: { type: 'array', items: { type: 'string', maxLength: 25 }, maxItems: 6 },
      structured_snippet: {
        type: 'object',
        properties: {
          header: { type: 'string', description: 'A Google header such as "Services", "Types", "Brands".' },
          values: { type: 'array', items: { type: 'string', maxLength: 25 }, minItems: 3, maxItems: 10 },
        },
        required: ['header', 'values'],
        additionalProperties: false,
      },
      phone: { type: 'string', description: 'Business phone for the call button, if the user wants calls.' },
      brand_names: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Performance Max only: the brand\'s own names.' },
      ...{
        customer_id: {
          type: 'string',
          description: 'Google Ads customer id (10 digits). Optional: defaults to the selected account.',
        },
      },
    },
    required: ['brief', 'daily_budget_sar'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  paid: true,
  async run(args, ctx) {
    if (!campaignLaunchEnabled()) {
      throw new McpUserError('launch_disabled', 'بناء الحملات الجديدة مقفل حالياً في مُضاعِف. جهّزها كخطوات يدوية بـ prepare_change.');
    }
    try {
      const limit = await checkRateLimit({ req: ctx.req, scope: 'mcp_launch_plan', limit: 10, windowSeconds: 600, identifier: ctx.userId });
      if (!limit.allowed) throw new McpUserError('too_many_requests', 'خططت حملات كثير في وقت قصير. انتظر شوي وجرب.');
    } catch (error) {
      if (error instanceof McpUserError) throw error;
      throw new McpUserError('security_service_unavailable', 'الخدمة مو متاحة الحين، جرّب بعد شوي.');
    }

    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    await assertAccountCovered(ctx.userId, account.id);
    const admin = createAdminClient();
    const { data: business } = await admin
      .from('businesses')
      .select('name, sector, website, monthly_budget')
      .eq('user_id', ctx.userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const draft: Record<string, unknown> = {};
    for (const key of DRAFT_KEYS) if (args[key] !== undefined) draft[key] = args[key];

    const refreshToken = decrypt(account.refresh_token_encrypted);
    let signals = await loadBuilderSignals({ supabase: admin, admin, accountId: account.id });
    let pmaxInventory = null;
    const draftType = String(draft.type ?? '').toUpperCase();
    if (campaignLaunchPmaxEnabled() && draftType === 'PMAX') {
      try {
        const customer = getCustomer(account.customer_id, refreshToken, account.manager_id ?? undefined);
        pmaxInventory = await readPmaxInventory(customer as any);
        signals = { ...signals, offline_upload_in_place: await readOfflineUploadInPlace(customer as any) };
      } catch {
        pmaxInventory = null;
      }
    }

    const monthly = Number(business?.monthly_budget);
    const { plan, cardId } = await proposeLaunch({
      admin,
      accountId: account.id,
      draft,
      context: {
        brief: String(args.brief ?? '').slice(0, 600),
        businessName: business?.name ?? null,
        sector: business?.sector ?? null,
        website: business?.website ?? null,
        phone: typeof args.phone === 'string' ? args.phone : null,
        monthlyBudgetSar: Number.isFinite(monthly) && monthly > 0 ? monthly : null,
        currency: account.currency_code ?? null,
        signals,
        pmaxInventory,
        pmaxEnabled: campaignLaunchPmaxEnabled(),
      },
      suggest: (suggestBody) =>
        googleAdsRest({
          refreshToken,
          path: '/geoTargetConstants:suggest',
          method: 'POST',
          body: suggestBody,
          loginCustomerId: account.manager_id ?? null,
          maxAttempts: 1,
        }),
    });

    const preview = launchPreviewModel(plan);
    return {
      customer_id: normalizeCustomerId(account.customer_id),
      recommendation_id: cardId,
      ready_to_build: plan.executable && Boolean(cardId),
      preview,
      blockers: plan.blockers,
      warnings_ar: plan.warnings_ar,
      removed_ar: plan.removed_ar,
      next_step: plan.executable
        ? 'Show the preview to the user. If they approve building it, call apply_change with recommendation_id: it is built PAUSED. Then list_changes shows the «شغّلها» card to turn it on, only on the user\'s word.'
        : 'Not buildable yet: fix the blockers with the user, then call plan_campaign again.',
    };
  },
};
