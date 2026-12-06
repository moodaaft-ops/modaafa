import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  authorizationServerMetadata,
  bearerFrom,
  isAllowedRedirectUri,
  protectedResourceMetadata,
  redirectWith,
  verifyPkceS256,
} from '../lib/mcp/oauth';
import { handleBody, handleMessage, SUPPORTED_PROTOCOL_VERSIONS } from '../lib/mcp/server';
import { McpUserError, replayRegistry } from '../lib/mcp/context';
import type { McpTool } from '../lib/mcp/tools';
import type { EvidenceRow } from '../lib/jarvis/tools';

const ctx = { userId: 'u1', clientId: 'c1', req: new Request('https://ai.modaafa.com/api/mcp') as any };

test('PKCE S256 accepts the matching verifier only', () => {
  const verifier = 'a'.repeat(43) + 'Bc-._~9';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  assert.equal(verifyPkceS256(verifier, challenge), true);
  assert.equal(verifyPkceS256(verifier + 'x', challenge), false);
  assert.equal(verifyPkceS256('short', challenge), false);
});

test('redirect URIs: https and loopback only, no fragments or credentials', () => {
  assert.equal(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(isAllowedRedirectUri('http://localhost:6274/cb'), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:33418/callback'), true);
  assert.equal(isAllowedRedirectUri('http://evil.example/cb'), false);
  assert.equal(isAllowedRedirectUri('https://claude.ai/cb#frag'), false);
  assert.equal(isAllowedRedirectUri('https://user:pw@claude.ai/cb'), false);
  assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false);
});

test('metadata points the resource at /api/mcp and the server at the app origin', () => {
  const as = authorizationServerMetadata('https://ai.modaafa.com');
  assert.equal(as.issuer, 'https://ai.modaafa.com');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.equal(as.registration_endpoint, 'https://ai.modaafa.com/api/oauth/register');
  const pr = protectedResourceMetadata('https://ai.modaafa.com');
  assert.equal(pr.resource, 'https://ai.modaafa.com/api/mcp');
  assert.deepEqual(pr.authorization_servers, ['https://ai.modaafa.com']);
});

test('bearer parsing and redirect building', () => {
  assert.equal(bearerFrom('Bearer mdf_at_x'), 'mdf_at_x');
  assert.equal(bearerFrom('Basic abc'), null);
  assert.equal(bearerFrom(null), null);
  const url = new URL(redirectWith('https://claude.ai/cb?x=1', { code: 'c', state: 's', iss: null }));
  assert.equal(url.searchParams.get('code'), 'c');
  assert.equal(url.searchParams.get('state'), 's');
  assert.equal(url.searchParams.get('x'), '1');
  assert.equal(url.searchParams.has('iss'), false);
});

test('evidence replay gives every row the ref Claude saw', () => {
  const batch1: EvidenceRow[] = [
    { ref: 'st_1', kind: 'search_term', data: { t: 'a' } },
    { ref: 'st_2', kind: 'search_term', data: { t: 'b' } },
  ];
  const batch2: EvidenceRow[] = [{ ref: 'st_1', kind: 'search_term', data: { t: 'c' } }];
  const live = replayRegistry([]);
  live.add({}, batch1);
  const shown = live.add({ rows: [{ ref: 'st_1' }] }, batch2) as any;
  assert.equal(shown.rows[0].ref, 'st_3');
  const replayed = replayRegistry([batch1, batch2]);
  assert.deepEqual(replayed.get('st_3')?.data, { t: 'c' });
  assert.deepEqual(replayed.get('st_1')?.data, { t: 'a' });
});

const calls: string[] = [];
const fakeTools: McpTool[] = [
  {
    name: 'read_thing',
    title: 'read',
    description: 'reads',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async run(args) {
      calls.push('read_thing');
      return { ok: true, args };
    },
  },
  {
    name: 'apply_thing',
    title: 'apply',
    description: 'applies',
    inputSchema: { type: 'object', properties: {} },
    annotations: { destructiveHint: true },
    paid: true,
    async run() {
      calls.push('apply_thing');
      return { applied: true };
    },
  },
  {
    name: 'fails_politely',
    title: 'fails',
    description: 'fails',
    inputSchema: { type: 'object', properties: {} },
    annotations: {},
    async run() {
      throw new McpUserError('no_account', 'ما فيه حساب');
    },
  },
];

const deps = (paid: boolean) => ({
  tools: () => fakeTools,
  instructions: async () => 'rules',
  isPaid: async () => paid,
  log: async () => undefined,
});

test('initialize negotiates a supported protocol version and sends instructions', async () => {
  const res: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, ctx, deps(false));
  assert.equal(res.result.protocolVersion, '2025-06-18');
  assert.equal(res.result.instructions, 'rules');
  assert.ok(res.result.capabilities.tools);
  const unknown: any = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, ctx, deps(false));
  assert.equal(unknown.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
});

test('notifications get no answer; unknown methods get -32601', async () => {
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx, deps(false)), null);
  const res: any = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'nope' }, ctx, deps(false));
  assert.equal(res.error.code, -32601);
});

test('tools/list marks paid tools and keeps annotations', async () => {
  const res: any = await handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, ctx, deps(false));
  const apply = res.result.tools.find((t: any) => t.name === 'apply_thing');
  assert.match(apply.description, /subscription/);
  assert.equal(apply.annotations.destructiveHint, true);
});

test('paid tools are refused without a subscription and never run', async () => {
  calls.length = 0;
  const res: any = await handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'apply_thing', arguments: {} } }, ctx, deps(false));
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /subscription_required/);
  assert.deepEqual(calls, []);
  const ok: any = await handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'apply_thing', arguments: {} } }, ctx, deps(true));
  assert.equal(ok.result.isError, false);
  assert.deepEqual(calls, ['apply_thing']);
});

test('user errors come back as tool errors with the Arabic message; unknown tools are protocol errors', async () => {
  const res: any = await handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'fails_politely' } }, ctx, deps(false));
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /ما فيه حساب/);
  const unknown: any = await handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'ghost' } }, ctx, deps(false));
  assert.equal(unknown.error.code, -32602);
});

test('batches answer only the requests', async () => {
  const res: any = await handleBody(
    [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 9, method: 'ping' },
    ],
    ctx,
    deps(false)
  );
  assert.equal(res.length, 1);
  assert.equal(res[0].id, 9);
});

test('plan_campaign draft shape becomes an executable PAUSED search plan', async () => {
  const { buildLaunchPlan } = await import('../lib/launch/plan');
  const { planCampaignTool } = await import('../lib/mcp/launch-tool');
  const props = (planCampaignTool.inputSchema as any).properties;
  assert.ok(props.ad_groups && props.daily_budget_sar && props.target_regions);
  const draft = {
    type: 'SEARCH',
    objective: 'LEADS',
    daily_budget_sar: 120,
    bidding_strategy: 'MAXIMIZE_CLICKS',
    target_regions: ['الرياض'],
    landing_page: 'https://example-clinic.sa/teeth',
    ad_groups: [
      {
        name: 'تنظيف الأسنان',
        keywords: [
          { text: 'تنظيف اسنان الرياض', match_type: 'PHRASE' },
          { text: 'عيادة تنظيف اسنان', match_type: 'EXACT' },
        ],
        headlines: ['تنظيف أسنان في الرياض', 'عيادة أسنان قريبة منك', 'احجز موعدك اليوم', 'أطباء أسنان بخبرة', 'تنظيف وتلميع الأسنان'],
        descriptions: ['تنظيف أسنان عند أطباء مختصين في الرياض. احجز موعدك بسهولة.', 'عيادة أسنان مجهزة في الرياض، تواصل معنا واحجز.'],
      },
    ],
    negative_keywords: [{ text: 'وظائف', match_type: 'PHRASE' }],
  };
  const plan = buildLaunchPlan(draft, {
    brief: 'حملة تنظيف أسنان في الرياض',
    businessName: 'عيادة مثال',
    sector: 'عيادة أسنان',
    website: 'https://example-clinic.sa',
    currency: 'SAR',
    resolvedRegions: { 'الرياض': 'geoTargetConstants/1012088' },
  });
  assert.equal(plan.settings.status, 'PAUSED');
  assert.equal(plan.type, 'SEARCH');
  assert.equal(plan.budget.daily_sar, 120);
  assert.equal(plan.ad_groups.length, 1);
  assert.ok(plan.ad_groups[0].rsa, JSON.stringify(plan.removed_ar));
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.executable, true);
});

test('connector return path: only our consent page, flags replaced not stacked', async () => {
  const { isConnectorReturnPath, connectorReturnUrl } = await import('../lib/mcp/connector-return');
  assert.equal(isConnectorReturnPath('/oauth/authorize?client_id=x&state=y'), true);
  assert.equal(isConnectorReturnPath('/dashboard'), false);
  assert.equal(isConnectorReturnPath('//evil.example/oauth/authorize?x'), false);
  assert.equal(isConnectorReturnPath('https://evil.example/oauth/authorize?x'), false);
  assert.equal(isConnectorReturnPath('/oauth/authorize?' + 'a'.repeat(4000)), false);
  assert.equal(isConnectorReturnPath(null), false);
  const url = connectorReturnUrl('/oauth/authorize?client_id=x&ads=connecting&ads_error=old', { ads: 'checked', ads_error: null });
  assert.equal(url, '/oauth/authorize?client_id=x&ads=checked');
});
