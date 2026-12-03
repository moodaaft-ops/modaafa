import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isSubscriptionEntitled } from '../lib/billing/entitlements';
import {
  FREE_AUDIT_ACCOUNTS_PER_USER,
  FREE_AUDITS_PER_ACCOUNT,
  auditAccessMessage,
  auditAccessStatus,
  completeAuditAccess,
  isTransientRpcError,
  freeAuditView,
  getFreeAuditStatus,
  summarizeFreeAuditLedger,
  reserveAuditAccess,
} from '../lib/billing/free-audit';

/** In-memory twin of consume_free_audit (db/migrations/20261009_free_audit_quota.sql). */
function fakeSupabase(accountCustomer: Record<string, string> = { acc1: '1234567890', 'brand-new-row': '1234567890', acc9: '9876543210' }) {
  const ledger: { id: string; customer: string; status: string; user?: string; account?: string }[] = [];
  const calls: any[] = [];
  let seq = 0;
  return {
    ledger,
    calls,
    async rpc(name: string, args: any) {
      calls.push({ name, args });
      if (name === 'complete_free_audit') {
        assert.deepEqual(Object.keys(args).sort(), ['p_account_id', 'p_event_id', 'p_user_id']);
        const row = ledger.find((r) => r.id === args.p_event_id && r.user === args.p_user_id && r.account === args.p_account_id);
        if (!row) return { data: 'not_found', error: null };
        if (row.status === 'completed') return { data: 'already_completed', error: null };
        if (row.status === 'abandoned') return { data: 'expired', error: null };
        row.status = 'completed';
        return { data: 'completed', error: null };
      }
      assert.equal(name, 'consume_free_audit');
      assert.deepEqual(Object.keys(args), ['p_account_id'], 'the client sends only the account id');
      const customer = accountCustomer[args.p_account_id] ?? args.p_customer_id;
      const completed = ledger.filter((r) => r.customer === customer && r.status === 'completed').length;
      if (completed >= 2) {
        return { data: [{ allowed: false, reason: 'free_audits_exhausted', used: completed, event_id: null }], error: null };
      }
      if (ledger.some((r) => r.customer === customer && r.status === 'reserved')) {
        return { data: [{ allowed: false, reason: 'audit_in_progress', used: completed, event_id: null }], error: null };
      }
      const id = `evt-${++seq}`;
      ledger.push({ id, customer, status: 'reserved', user: 'u1', account: args.p_account_id });
      return { data: [{ allowed: true, reason: null, used: completed + 1, event_id: id }], error: null };
    },
  };
}

const inactive = { active: false, plan: null, status: null, trialEndsAt: null, currentPeriodEnd: null };
const subscribed = { ...inactive, active: true, plan: 'starter' as const, status: 'active' };

function deps(access: typeof inactive | typeof subscribed, spy: string[] = []) {
  return {
    getSubscriptionAccess: async () => access as any,
    consumeFeatureUsage: async (input: any) => {
      spy.push(input.feature);
      return { ok: true as const, plan: 'starter' as const, limit: 10, used: 1, remaining: 9, resetsAt: 'x', usageEventId: 'sub-1' };
    },
  };
}

const base = { userId: 'u1', userEmail: 'a@b.c', accountId: 'acc1', customerId: '1234567890' };

test('free user gets exactly two audits per Google account, then free_audits_exhausted', async () => {
  const supabase = fakeSupabase();
  const first = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  assert.ok(first.ok && first.source === 'free' && first.remaining === 1);
  supabase.ledger[0].status = 'completed';
  const retry = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  assert.ok(retry.ok && retry.source === 'free' && retry.remaining === 0);
  supabase.ledger[1].status = 'completed';
  const third = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  assert.deepEqual(third, { ok: false, reason: 'free_audits_exhausted' });
  assert.equal(FREE_AUDITS_PER_ACCOUNT, 2);
});

test('retry spam while an audit is running is refused without spending the allowance', async () => {
  const supabase = fakeSupabase();
  await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  const spam = await Promise.all(Array.from({ length: 8 }, () => reserveAuditAccess({ ...base, supabase, deps: deps(inactive) })));
  assert.ok(spam.every((r) => !r.ok && r.reason === 'audit_in_progress'));
  assert.equal(supabase.ledger.length, 1);
});

test('relinking or another login on the same Google account does not reset the allowance', async () => {
  const supabase = fakeSupabase();
  for (let i = 0; i < 2; i++) {
    const r = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
    assert.ok(r.ok);
    supabase.ledger[i].status = 'completed';
  }
  const relinked = await reserveAuditAccess({ ...base, accountId: 'brand-new-row', userId: 'u2', supabase, deps: deps(inactive) });
  assert.equal(relinked.ok, false);
  const other = await reserveAuditAccess({ ...base, accountId: 'acc9', customerId: '9876543210', supabase, deps: deps(inactive) });
  assert.ok(other.ok, 'a different Google account has its own allowance');
});

test('subscribed users use the plan allowance and never touch the free ledger', async () => {
  const supabase = fakeSupabase();
  const spy: string[] = [];
  const r = await reserveAuditAccess({ ...base, supabase, deps: deps(subscribed, spy) });
  assert.ok(r.ok && r.source === 'subscription');
  assert.deepEqual(spy, ['audit']);
  assert.equal(supabase.ledger.length, 0);
});

test('expired and cancelled subscriptions fall back to the free allowance, not to a hard block', () => {
  const now = Date.parse('2026-10-09T00:00:00Z');
  assert.equal(isSubscriptionEntitled({ status: 'canceled' }, now), false);
  assert.equal(isSubscriptionEntitled({ status: 'trialing', trial_ends_at: '2026-10-01T00:00:00Z' }, now), false);
  assert.equal(isSubscriptionEntitled({ status: 'active', current_period_end: '2026-09-01T00:00:00Z' }, now), false);
  // Scheduled cancel (cancel_at_period_end) still entitles until the period ends.
  assert.equal(isSubscriptionEntitled({ status: 'active', current_period_end: '2026-10-20T00:00:00Z' }, now), true);
});

test('completion is server-side (admin client), verified, and errors are reported, never thrown', async () => {
  const supabase = fakeSupabase();
  const access = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  const done = (admin: any, over: any = {}) =>
    completeAuditAccess({ admin, userId: 'u1', accountId: 'acc1', access, ...over });
  assert.equal(await done(supabase, { userId: 'u2' }), 'not_found', 'wrong user');
  assert.equal(await done(supabase, { accountId: 'acc9' }), 'not_found', 'wrong account');
  assert.equal(supabase.ledger[0].status, 'reserved');
  assert.equal(await done(supabase), 'completed');
  assert.equal(await done(supabase), 'already_completed');
  const sent = supabase.calls.filter((c: any) => c.name === 'complete_free_audit').pop().args;
  assert.deepEqual(sent, { p_event_id: access.ok && access.source === 'free' ? access.freeEventId : '', p_user_id: 'u1', p_account_id: 'acc1' });
  const noSleep = async () => undefined;
  const broken = { rpc: async () => ({ data: null, error: { message: 'down' } }) };
  assert.equal(await done(broken, { sleep: noSleep }), 'error');
  const throwing = { rpc: async () => { throw new Error('boom'); } };
  assert.equal(await done(throwing, { sleep: noSleep }), 'error');
  const sub = { ok: true as const, source: 'subscription' as const, remaining: 1, resetsAt: 'x', usageEventId: 'u' };
  assert.equal(await completeAuditAccess({ admin: broken, userId: 'u1', accountId: 'acc1', access: sub }), 'noop');
});

test('only errors that can clear on their own are classified as transient', () => {
  for (const e of [
    { code: '57014', message: 'canceling statement due to statement timeout' },
    { code: '40001' }, { code: '40P01' }, { code: '08006' }, { code: '53300' },
    { status: 503 }, { status: 429 }, { status: 500, code: '42501' },
    { message: 'fetch failed' }, { message: 'Request timed out' },
    'string failure',
  ]) assert.equal(isTransientRpcError(e), true, JSON.stringify(e));
  for (const e of [
    { code: '42501', message: 'permission denied for function complete_free_audit' },
    { code: '42883' }, { code: 'PGRST202' }, { code: '23505' }, { code: '22P02' },
    { status: 401 }, { status: 403 }, { status: 404 },
    { message: 'down' },
  ]) assert.equal(isTransientRpcError(e), false, JSON.stringify(e));
});

test('a transient completion error is retried, so a saved report is still counted', async () => {
  const supabase = fakeSupabase();
  const access = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  let failures = 2;
  const flaky = {
    rpc: async (name: string, args: any) =>
      failures-- > 0 ? { data: null, error: { code: '57014', message: 'statement timeout' } } : supabase.rpc(name, args),
  };
  const waits: number[] = [];
  const result = await completeAuditAccess({
    admin: flaky, userId: 'u1', accountId: 'acc1', access,
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(result, 'completed');
  assert.equal(supabase.ledger[0].status, 'completed');
  assert.deepEqual(waits, [250, 750]);
});

test('a thrown runtime error is retried too, and gives up after 3 attempts', async () => {
  const supabase = fakeSupabase();
  const access = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  let calls = 0;
  const down = { rpc: async () => { calls++; throw new Error('fetch failed'); } };
  const result = await completeAuditAccess({
    admin: down, userId: 'u1', accountId: 'acc1', access, sleep: async () => undefined,
  });
  assert.equal(result, 'error');
  assert.equal(calls, 3);
});

test('permanent errors and final SQL answers are returned on the first attempt, never retried', async () => {
  const supabase = fakeSupabase();
  const access = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  const run = async (reply: any) => {
    let calls = 0;
    const admin = { rpc: async () => { calls++; return reply; } };
    const waits: number[] = [];
    const result = await completeAuditAccess({
      admin, userId: 'u1', accountId: 'acc1', access, sleep: async (ms) => { waits.push(ms); },
    });
    return { result, calls, waits };
  };
  const denied = await run({ data: null, error: { code: '42501', message: 'permission denied' } });
  assert.deepEqual(denied, { result: 'error', calls: 1, waits: [] }, 'permanent: permission denied');
  const missing = await run({ data: null, error: { code: '42883', message: 'function does not exist' } });
  assert.deepEqual(missing, { result: 'error', calls: 1, waits: [] }, 'permanent: missing function');
  const expired = await run({ data: 'expired', error: null });
  assert.deepEqual(expired, { result: 'expired', calls: 1, waits: [] }, 'expired is final');
  const gone = await run({ data: 'not_found', error: null });
  assert.deepEqual(gone, { result: 'not_found', calls: 1, waits: [] }, 'not_found is final');
  const odd = await run({ data: 'something_new', error: null });
  assert.deepEqual(odd, { result: 'error', calls: 1, waits: [] }, 'unknown SQL answer is a contract break');
});

test('the audit route logs a finished audit that was not counted', () => {
  const route = read('app/api/audit/run/route.ts');
  assert.match(route, /FREE_AUDIT_NOT_COUNTED/);
});

test('storage errors fail closed with a retryable reason', async () => {
  const supabase = { rpc: async () => ({ data: null, error: { message: 'down' } }) };
  const r = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  assert.deepEqual(r, { ok: false, reason: 'usage_storage_unavailable' });
  assert.equal(auditAccessStatus('usage_storage_unavailable'), 503);
});

test('exhausted state is a 402 that tells the customer reports stay readable', () => {
  assert.equal(auditAccessStatus('free_audits_exhausted'), 402);
  assert.equal(auditAccessStatus('audit_in_progress'), 409);
  assert.match(auditAccessMessage('free_audits_exhausted')!, /تبقى مفتوحة للقراءة/);
});

test('a fourth distinct account is refused with free_accounts_exhausted, as a 402 with its own message', async () => {
  assert.equal(FREE_AUDIT_ACCOUNTS_PER_USER, 3);
  const calls: string[] = [];
  const supabase = {
    rpc: async (name: string) => {
      calls.push(name);
      return { data: [{ allowed: false, reason: 'free_accounts_exhausted', used: 0, event_id: null }], error: null };
    },
  };
  const r = await reserveAuditAccess({ ...base, accountId: 'acc4', customerId: '4444444444', supabase, deps: deps(inactive) });
  assert.deepEqual(r, { ok: false, reason: 'free_accounts_exhausted' });
  assert.deepEqual(calls, ['consume_free_audit']);
  assert.equal(auditAccessStatus('free_accounts_exhausted'), 402);
  assert.equal(
    auditAccessMessage('free_accounts_exhausted'),
    'استخدمت الفحص المجاني على 3 حسابات إعلانية. الفحص لحسابات أكثر يحتاج اشتراك.'
  );
  // Same family as the per-account refusal, not the retryable 409/503 ones.
  assert.notEqual(auditAccessStatus('free_accounts_exhausted'), auditAccessStatus('audit_in_progress'));
});

test('an unknown refusal reason from the RPC still reads as the per-account exhaustion', async () => {
  const supabase = { rpc: async () => ({ data: [{ allowed: false, reason: 'something_new', used: 0, event_id: null }], error: null }) };
  const r = await reserveAuditAccess({ ...base, supabase, deps: deps(inactive) });
  assert.deepEqual(r, { ok: false, reason: 'free_audits_exhausted' });
});

test('a subscriber is never refused for the free-account cap', async () => {
  const supabase = { rpc: async () => assert.fail('subscribers must not touch the free ledger') };
  const r = await reserveAuditAccess({ ...base, supabase, deps: deps(subscribed) });
  assert.ok(r.ok && r.source === 'subscription');
});

// Direct API / cron / webhook: every write path keeps its server-side gate.
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('apply route checks the subscription before any Google Ads call and reserves execute_action', () => {
  assert.match(read('app/api/recommendations/action/route.ts'), /createRecommendationActionHandler\(\)/);
  const src = read('lib/recommendations/action-handler.ts');
  assert.ok(src.indexOf('getSubscriptionAccess(supabase') < src.indexOf('executeAction(safe, customer'));
  assert.ok(src.includes("feature: 'execute_action'"));
  assert.ok(src.includes('approve_before_execution'), 'customer approval stays required');
});

test('autopilot cron only touches billable businesses and reserves execute_action per action', () => {
  const src = read('app/api/cron/optimize/route.ts');
  assert.ok(src.includes('getBillableBusinessIds'));
  assert.ok(src.indexOf("feature: 'execute_action'") < src.indexOf('executeAutopilotAction({'));
});

test('enabling automatic changes needs an active subscription; monitoring mode does not', () => {
  const src = read('app/api/autopilot/settings/route.ts');
  assert.match(src, /input\.mode === 'conservative' && !access\.active/);
});

test('audit route reads without a plan and rollback stays available after a subscription ends', () => {
  const audit = read('app/api/audit/run/route.ts');
  assert.ok(audit.includes('reserveAuditAccess('));
  assert.ok(!audit.includes("feature: 'audit'"), 'audit no longer demands a subscription directly');
  assert.ok(!read('app/api/actions/rollback/route.ts').includes('consumeFeatureUsage('));
});

test('the audit route completes with the admin client after the report is saved', () => {
  const route = readFileSync(new URL('../app/api/audit/run/route.ts', import.meta.url), 'utf8');
  assert.match(route, /completeAuditAccess\(\{ admin, userId: user\.id, accountId: account\.id, access: usage \}\)/);
  assert.ok(route.indexOf('await executeAudit(') < route.indexOf('await completeAuditAccess('), 'completion runs after executeAudit');
  const migration = readFileSync(new URL('../db/migrations/20261009_free_audit_quota.sql', import.meta.url), 'utf8');
  assert.match(migration, /grant execute on function public\.complete_free_audit\(uuid, uuid, uuid\) to service_role;/);
  assert.doesNotMatch(migration, /grant execute on function public\.complete_free_audit[^;]*authenticated;/);
});

const NOW = Date.parse('2026-10-09T00:00:00Z');
const future = '2026-10-09T00:10:00Z';
const past = '2026-10-08T23:00:00Z';

test('status after a crash: two abandoned reservations do not burn the allowance or lock the page', () => {
  const s = summarizeFreeAuditLedger([{ status: 'abandoned' }, { status: 'abandoned' }], NOW);
  assert.deepEqual(s, { limit: 2, used: 0, remaining: 2, inProgress: false });
  assert.equal(freeAuditView(s), 'available');
});

test('status: a lapsed reserved lease (crash, not yet swept) is not counted and not in progress', () => {
  const s = summarizeFreeAuditLedger([{ status: 'reserved', lease_expires_at: past }, { status: 'reserved', lease_expires_at: past }], NOW);
  assert.deepEqual(s, { limit: 2, used: 0, remaining: 2, inProgress: false });
  assert.equal(freeAuditView(s), 'available');
});

test('status: one completed plus a live reservation is its own state, used stays 1', () => {
  const s = summarizeFreeAuditLedger([{ status: 'completed' }, { status: 'reserved', lease_expires_at: future }], NOW);
  assert.deepEqual(s, { limit: 2, used: 1, remaining: 1, inProgress: true });
  assert.equal(freeAuditView(s), 'in_progress');
});

test('status: real exhaustion is two completed audits, even with abandoned noise around them', () => {
  const s = summarizeFreeAuditLedger([{ status: 'completed' }, { status: 'abandoned' }, { status: 'completed' }, { status: 'completed' }], NOW);
  assert.equal(s.used, 2);
  assert.equal(s.remaining, 0);
  assert.equal(freeAuditView(s), 'exhausted');
});

test('status: a database error is unknown, never exhausted', async () => {
  const failing = { from: () => ({ select: () => ({ eq: () => ({ in: async () => ({ data: null, error: { message: 'down' } }) }) }) }) };
  const s = await getFreeAuditStatus('1234567890', failing);
  assert.equal(s, null);
  assert.equal(freeAuditView(s), 'unknown');
  const ok = { from: () => ({ select: () => ({ eq: () => ({ in: async () => ({ data: [{ status: 'completed' }], error: null }) }) }) }) };
  assert.equal((await getFreeAuditStatus('1234567890', ok))?.remaining, 1);
});

test('the audit page only treats the exhausted view as a lock', () => {
  const page = readFileSync(new URL('../app/(dashboard)/audit/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /freeView !== 'exhausted'/);
  assert.match(page, /freeView === 'unknown'/);
});
