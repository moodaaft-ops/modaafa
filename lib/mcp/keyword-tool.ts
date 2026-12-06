import { decrypt } from '@/lib/crypto';
import { googleAdsRest } from '@/lib/google-ads/client';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { resolveRegionConstants } from '@/lib/launch/geo';
import { McpUserError, resolveAccount } from './context';
import type { McpTool } from './tools';

/**
 * get_keyword_ideas: Google's Keyword Planner through the user's own account.
 * Real monthly searches, competition and top-of-page bid ranges, so a new
 * campaign starts from what people actually search, not from guesses.
 */

export const COUNTRY_GEO: Record<string, string> = {
  SA: 'geoTargetConstants/2682',
  AE: 'geoTargetConstants/2784',
  KW: 'geoTargetConstants/2414',
  QA: 'geoTargetConstants/2634',
  BH: 'geoTargetConstants/2048',
  OM: 'geoTargetConstants/2512',
  EG: 'geoTargetConstants/2818',
  JO: 'geoTargetConstants/2400',
};

export const LANGUAGE_CONSTANT: Record<string, string> = {
  ar: 'languageConstants/1019',
  en: 'languageConstants/1000',
};

export type KeywordIdea = {
  keyword: string;
  avg_monthly_searches: number | null;
  competition: string | null;
  competition_index: number | null;
  top_of_page_bid_low: number | null;
  top_of_page_bid_high: number | null;
  trend_last_12_months: number[];
};

function money(micros: unknown) {
  const value = Number(micros);
  return Number.isFinite(value) && value > 0 ? Math.round((value / 1_000_000) * 100) / 100 : null;
}

function int(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** Pure: Google's generateKeywordIdeas response to compact rows, most searched first. */
export function parseKeywordIdeas(response: any, limit = 50): KeywordIdea[] {
  const results: any[] = Array.isArray(response?.results) ? response.results : [];
  const rows = results
    .map((r) => {
      const m = r.keywordIdeaMetrics ?? r.keyword_idea_metrics ?? {};
      const volumes: any[] = m.monthlySearchVolumes ?? m.monthly_search_volumes ?? [];
      return {
        keyword: String(r.text ?? '').trim(),
        avg_monthly_searches: int(m.avgMonthlySearches ?? m.avg_monthly_searches),
        competition: (m.competition as string) ?? null,
        competition_index: int(m.competitionIndex ?? m.competition_index),
        top_of_page_bid_low: money(m.lowTopOfPageBidMicros ?? m.low_top_of_page_bid_micros),
        top_of_page_bid_high: money(m.highTopOfPageBidMicros ?? m.high_top_of_page_bid_micros),
        trend_last_12_months: volumes.slice(-12).map((v) => int(v.monthlySearches ?? v.monthly_searches) ?? 0),
      } satisfies KeywordIdea;
    })
    .filter((r) => r.keyword.length > 0);
  rows.sort((a, b) => (b.avg_monthly_searches ?? -1) - (a.avg_monthly_searches ?? -1));
  return rows.slice(0, limit);
}

function cleanSeeds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v ?? '').trim()).filter((v) => v.length > 0 && v.length <= 80))].slice(0, 20);
}

export const keywordIdeasTool: McpTool = {
  name: 'get_keyword_ideas',
  title: 'بحث الكلمات من قوقل',
  description:
    "Google Keyword Planner through the user's own account: real average monthly searches, competition and " +
    'top-of-page bid range (in the account currency) for seed words and/or a website, in Saudi Arabia or another ' +
    'Gulf country or Saudi cities. Use it before plan_campaign and when choosing new keywords. Numbers are Google estimates; ' +
    'say so. Accounts with little history may get ranges or nothing for small searches.',
  inputSchema: {
    type: 'object',
    properties: {
      seed_keywords: {
        type: 'array',
        items: { type: 'string', maxLength: 80 },
        maxItems: 20,
        description: 'What the business sells, in the words buyers use, e.g. ["تنظيف مكيفات", "صيانة مكيفات الرياض"].',
      },
      url: { type: 'string', description: 'Optional business website or page to pull ideas from.' },
      country: { type: 'string', enum: Object.keys(COUNTRY_GEO), description: 'Default SA.' },
      cities: {
        type: 'array',
        items: { type: 'string', maxLength: 60 },
        maxItems: 5,
        description: 'Saudi cities or regions by name, e.g. ["الرياض"]. Overrides country.',
      },
      language: { type: 'string', enum: ['ar', 'en'], description: 'Default ar.' },
      limit: { type: 'integer', minimum: 5, maximum: 100, description: 'How many ideas to return, default 40.' },
      customer_id: { type: 'string', description: 'Google Ads customer id. Optional: defaults to the selected account.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
  async run(args, ctx) {
    const seeds = cleanSeeds(args.seed_keywords);
    const url = typeof args.url === 'string' && /^https?:\/\//i.test(args.url.trim()) ? args.url.trim().slice(0, 500) : null;
    if (seeds.length === 0 && !url) throw new McpUserError('seed_required', 'أعطني كلمات بداية أو رابط الموقع عشان أبحث.');

    const { account } = await resolveAccount(ctx.userId, args.customer_id);
    const refreshToken = decrypt(account.refresh_token_encrypted);
    const loginCustomerId = account.manager_id ?? null;
    const country = typeof args.country === 'string' && COUNTRY_GEO[args.country] ? args.country : 'SA';

    let geo = [COUNTRY_GEO[country]];
    let unresolved: string[] = [];
    const cities = cleanSeeds(args.cities).slice(0, 5);
    if (cities.length && country === 'SA') {
      const resolved = await resolveRegionConstants(cities, (body) =>
        googleAdsRest({ refreshToken, path: '/geoTargetConstants:suggest', method: 'POST', body, loginCustomerId, maxAttempts: 1 })
      ).catch(() => ({}) as Record<string, string>);
      const found = Object.values(resolved);
      unresolved = cities.filter((c) => !resolved[c]);
      if (found.length) geo = found;
    }

    const language = args.language === 'en' ? 'en' : 'ar';
    const body: Record<string, unknown> = {
      language: LANGUAGE_CONSTANT[language],
      geoTargetConstants: geo,
      keywordPlanNetwork: 'GOOGLE_SEARCH',
      includeAdultKeywords: false,
      pageSize: 200,
      historicalMetricsOptions: { includeAverageCpc: true },
    };
    if (seeds.length && url) body.keywordAndUrlSeed = { url, keywords: seeds };
    else if (seeds.length) body.keywordSeed = { keywords: seeds };
    else body.urlSeed = { url };

    const customerId = normalizeCustomerId(account.customer_id);
    let response: any;
    try {
      response = await googleAdsRest({
        refreshToken,
        path: `/customers/${customerId}:generateKeywordIdeas`,
        method: 'POST',
        body,
        loginCustomerId,
      });
    } catch (error) {
      console.error('[mcp] keyword ideas failed', error instanceof Error ? error.message.slice(0, 300) : error);
      throw new McpUserError('keyword_planner_failed', 'قوقل ما رجعت أفكار كلمات الحين. جرّب كلمات بداية ثانية أو بعد شوي.');
    }

    const limit = Math.min(100, Math.max(5, Number(args.limit) || 40));
    const ideas = parseKeywordIdeas(response, limit);
    return {
      customer_id: customerId,
      currency: account.currency_code || 'SAR',
      location: cities.length && geo[0] !== COUNTRY_GEO.SA ? cities.filter((c) => !unresolved.includes(c)) : [country],
      unresolved_cities: unresolved,
      language,
      ideas,
      note_ar: 'الأرقام تقديرات من مخطط الكلمات في قوقل، وأسعار أعلى الصفحة نطاق تقريبي مو سعر ثابت.',
    };
  },
};
