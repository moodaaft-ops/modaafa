import test from 'node:test';
import assert from 'node:assert/strict';
import { callMeta } from '../lib/mcp/call-meta';
import {
  isFault,
  percentile,
  summarizeChanges,
  summarizeHealth,
  summarizeRevenue,
  type CallRow,
  type SubRow,
} from '../lib/mcp/dashboard';
import { evaluateWindow, shouldSend, MIN_FAULTS } from '../lib/mcp/health-alert';

const NOW = new Date('2026-12-09T12:00:00Z').getTime();
const row = (over: Partial<CallRow> = {}): CallRow => ({
  user_id: 'u1',
  tool: 'get_campaigns',
  ok: true,
  error_code: null,
  duration_ms: 100,
  customer_id: null,
  action_type: null,
  created_at: new Date(NOW - 60_000).toISOString(),
  ...over,
});

test('callMeta keeps only a 10-digit account id and a short label', () => {
  const m = callMeta({ customer_id: '123-456-7890', recommendation_id: '3f2b1c4e-1111-4222-8333-444455556666' }, { operation: 'pause_campaign' });
  assert.equal(m.customerId, '1234567890');
  assert.equal(m.actionType, 'pause_campaign');
  assert.equal(m.recommendationId, '3f2b1c4e-1111-4222-8333-444455556666');
  const junk = callMeta({ customer_id: 'hello', recommendation_id: 'x' }, 'not-an-object');
  assert.deepEqual(junk, { customerId: null, actionType: null, recommendationId: null });
});

test('percentile on small and empty sets', () => {
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([5], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
  assert.equal(percentile([1, 2, 3, 4, 100], 50), 3);
});

test('customer-caused errors are not faults, server errors are', () => {
  assert.equal(isFault({ ok: false, error_code: 'subscription_required' }), false);
  assert.equal(isFault({ ok: false, error_code: 'invalid_id' }), false);
  assert.equal(isFault({ ok: false, error_code: 'internal_error' }), true);
  assert.equal(isFault({ ok: false, error_code: null }), true);
  assert.equal(isFault({ ok: true, error_code: null }), false);
});

test('health summary counts only faults and builds 30 daily buckets', () => {
  const calls = [
    row(),
    row({ ok: false, error_code: 'internal_error', duration_ms: 900 }),
    row({ ok: false, error_code: 'subscription_required' }),
    row({ created_at: new Date(NOW - 3 * 86_400_000).toISOString() }),
  ];
  const h = summarizeHealth(calls, new Map([['u1', new Date(NOW - 1000).toISOString()]]), NOW);
  assert.equal(h.calls24h, 3);
  assert.equal(h.faults24h, 1);
  assert.equal(h.faultRate24h, 33.3);
  assert.equal(h.daily.length, 30);
  assert.equal(h.daily.reduce((n, d) => n + d.newUsers, 0), 1);
});

test('changes summary groups apply results by type and ranks accounts', () => {
  const calls = [
    row({ tool: 'prepare_change', customer_id: '1111111111' }),
    row({ tool: 'apply_change', action_type: 'pause_campaign', customer_id: '1111111111' }),
    row({ tool: 'apply_change', action_type: 'pause_campaign', ok: false, error_code: 'execution_failed', customer_id: '1111111111' }),
    row({ tool: 'undo_change', customer_id: '2222222222', user_id: 'u2' }),
    row({ tool: 'apply_change', action_type: 'set_budget', created_at: new Date(NOW - 40 * 86_400_000).toISOString() }),
  ];
  const c = summarizeChanges(calls, NOW);
  assert.equal(c.prepared30d, 1);
  assert.equal(c.applied30d, 1);
  assert.equal(c.applyFailed30d, 1);
  assert.equal(c.undone30d, 1);
  assert.deepEqual(c.byType, [{ type: 'pause_campaign', applied: 1, failed: 1 }]);
  assert.equal(c.byAccount[0].customerId, '1111111111');
  assert.equal(c.byAccount[0].calls, 3);
});

test('revenue uses each user latest subscription only', () => {
  const sub = (user_id: string, status: string, created_at: string, canceled_at: string | null = null): SubRow => ({ user_id, plan: 'claude', status, created_at, canceled_at });
  const subs = [
    sub('a', 'trialing', '2026-11-01T00:00:00Z'),
    sub('a', 'active', '2026-11-10T00:00:00Z'),
    sub('b', 'trialing', '2026-12-01T00:00:00Z'),
    sub('c', 'past_due', '2026-12-02T00:00:00Z'),
    sub('d', 'canceled', '2026-11-20T00:00:00Z', '2026-12-05T00:00:00Z'),
  ];
  const r = summarizeRevenue(subs, NOW);
  assert.equal(r.paying, 1);
  assert.equal(r.trialing, 1);
  assert.equal(r.pastDue, 1);
  assert.equal(r.canceled30d, 1);
  assert.equal(r.claudeMrrSar, 149);
  assert.equal(r.trialToPaidPct, 50);
});

test('alert needs both enough faults and a high rate', () => {
  const faults = Array.from({ length: MIN_FAULTS }, () => ({ tool: 'get_campaigns', ok: false, error_code: 'internal_error' }));
  const fine = Array.from({ length: 100 }, () => ({ tool: 'get_campaigns', ok: true, error_code: null }));
  assert.equal(evaluateWindow([...faults, ...fine]).alert, false);
  assert.equal(evaluateWindow([...faults, ...fine.slice(0, 10)]).alert, true);
  const customerErrors = Array.from({ length: 20 }, () => ({ tool: 'apply_change', ok: false, error_code: 'subscription_required' }));
  assert.equal(evaluateWindow(customerErrors).alert, false);
});

test('same fault family is mailed once per 3 hours', () => {
  const faults = Array.from({ length: 6 }, () => ({ tool: 'get_campaigns', ok: false, error_code: 'internal_error' }));
  const v = evaluateWindow(faults);
  const now = Date.now();
  assert.equal(shouldSend(v, null, now), true);
  assert.equal(shouldSend(v, { at: new Date(now - 60 * 60_000).toISOString(), fingerprint: v.fingerprint }, now), false);
  assert.equal(shouldSend(v, { at: new Date(now - 4 * 3_600_000).toISOString(), fingerprint: v.fingerprint }, now), true);
  assert.equal(shouldSend(v, { at: new Date(now - 60 * 60_000).toISOString(), fingerprint: 'other' }, now), true);
});
