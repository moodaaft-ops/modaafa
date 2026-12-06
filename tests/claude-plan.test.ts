import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCheckoutSessionParams, PLAN_PRICE_IDS } from '../lib/billing/stripe';
import { effectiveLimitPlan, PLAN_LIMITS } from '../lib/billing/entitlements';
import { seatsFromSubscription } from '../lib/mcp/plan-seats';

const base = {
  userId: 'u1',
  email: 'a@x.sa',
  period: 'monthly' as const,
  successUrl: 'https://x/s',
  cancelUrl: 'https://x/c',
};

test('claude plan checkout: base price first, extra accounts as a second item, seats in metadata', () => {
  const before = PLAN_PRICE_IDS.claude;
  const beforeExtra = process.env.STRIPE_PRICE_CLAUDE_EXTRA_ACCOUNT_MONTHLY;
  PLAN_PRICE_IDS.claude = { monthly: 'price_claude' };
  process.env.STRIPE_PRICE_CLAUDE_EXTRA_ACCOUNT_MONTHLY = 'price_extra';
  try {
    const one = buildCheckoutSessionParams({ ...base, plan: 'claude' });
    assert.deepEqual(one.line_items, [{ price: 'price_claude', quantity: 1 }]);
    assert.equal(one.subscription_data?.metadata?.ads_accounts, '1');
    const three = buildCheckoutSessionParams({ ...base, plan: 'claude', extraAccounts: 2 });
    assert.deepEqual(three.line_items, [
      { price: 'price_claude', quantity: 1 },
      { price: 'price_extra', quantity: 2 },
    ]);
    assert.equal(three.subscription_data?.metadata?.ads_accounts, '3');
  } finally {
    PLAN_PRICE_IDS.claude = before;
    process.env.STRIPE_PRICE_CLAUDE_EXTRA_ACCOUNT_MONTHLY = beforeExtra;
  }
});

test('other plans ignore extra accounts', () => {
  const before = PLAN_PRICE_IDS.starter;
  PLAN_PRICE_IDS.starter = { monthly: 'price_starter' };
  try {
    const p = buildCheckoutSessionParams({ ...base, plan: 'starter', extraAccounts: 5 });
    assert.deepEqual(p.line_items, [{ price: 'price_starter', quantity: 1 }]);
    assert.equal(p.subscription_data?.metadata?.ads_accounts, undefined);
  } finally {
    PLAN_PRICE_IDS.starter = before;
  }
});

test('claude trial keeps claude limits; other trials use starter', () => {
  assert.equal(effectiveLimitPlan({ plan: 'claude', status: 'trialing' }), 'claude');
  assert.equal(effectiveLimitPlan({ plan: 'growth', status: 'trialing' }), 'starter');
  assert.ok(PLAN_LIMITS.claude.execute_action.limit > PLAN_LIMITS.starter.execute_action.limit);
  assert.ok(PLAN_LIMITS.claude.assistant.limit < PLAN_LIMITS.starter.assistant.limit);
});

test('seats come from the extra-account item, then metadata, else one', () => {
  assert.equal(seatsFromSubscription({ items: { data: [{ price: { id: 'p' } }, { price: { id: 'x' }, quantity: 4 }] } }, 'x'), 5);
  assert.equal(seatsFromSubscription({ metadata: { ads_accounts: '3' }, items: { data: [] } }, 'x'), 3);
  assert.equal(seatsFromSubscription({}, 'x'), 1);
});
