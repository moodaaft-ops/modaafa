import Stripe from 'stripe';
import { computeExtendedTrialEnd } from '@/lib/billing/trial-extension';
import { isConfiguredEnv } from '@/lib/platform/env';
import { minorUnitsToAmount } from '@/lib/billing/invoices';

/**
 * Stripe billing utilities. Stripe is the ONLY payment provider in production.
 *
 * The Moyasar module was removed: nothing imported it, no webhook route
 * existed, `subscriptions.moyasar_subscription_id` was never read or written,
 * and its unverified HMAC scheme was a liability sitting in the repo waiting
 * for someone to wire it up. Reintroduce from current provider docs if needed.
 */

/**
 * NOTE: there is deliberately no `STRIPE_PRICE_ID` catch-all fallback.
 * A single default silently made every plan check out at the same price when
 * one of the six per-plan variables was missing, and `missing_price_slots` in
 * the health check tested the *resolved* value so it reported nothing wrong.
 * A missing slot must fail loudly instead.
 */
export const PLAN_PRICE_IDS: Record<string, Record<string, string | undefined>> = {
  starter: {
    monthly: process.env.STRIPE_PRICE_STARTER_MONTHLY,
    yearly: process.env.STRIPE_PRICE_STARTER_YEARLY,
  },
  growth: {
    monthly: process.env.STRIPE_PRICE_GROWTH_MONTHLY,
    yearly: process.env.STRIPE_PRICE_GROWTH_YEARLY,
  },
  pro: {
    monthly: process.env.STRIPE_PRICE_PRO_MONTHLY,
    yearly: process.env.STRIPE_PRICE_PRO_YEARLY,
  },
  // Claude connector plan: monthly only (no yearly price exists).
  claude: {
    monthly: process.env.STRIPE_PRICE_CLAUDE_MONTHLY,
  },
};

/** Each Google Ads account beyond the first on the Claude plan (49 SAR/month). */
export const CLAUDE_EXTRA_ACCOUNT_PRICE_ID = () => process.env.STRIPE_PRICE_CLAUDE_EXTRA_ACCOUNT_MONTHLY;

export type PlanKey = 'starter' | 'growth' | 'pro' | 'claude';
export type PeriodKey = 'monthly' | 'yearly';

/**
 * Reverse map price id → (plan, period).
 *
 * The local `plan` used to be read from `subscription.metadata`, a snapshot
 * written once at creation that Stripe never updates. A customer who
 * downgraded pro → starter through the Customer Portal kept `plan: 'pro'`
 * locally — paying the starter price while keeping pro quotas — and an
 * upgrade had the mirror-image problem.
 */
export function resolvePlanFromPriceId(priceId?: string | null): { plan: PlanKey; period: PeriodKey } | null {
  const normalized = priceId?.trim();
  if (!normalized) return null;

  for (const [plan, periods] of Object.entries(PLAN_PRICE_IDS)) {
    for (const [period, configured] of Object.entries(periods)) {
      if (configured?.trim() && configured.trim() === normalized) {
        return { plan: plan as PlanKey, period: period as PeriodKey };
      }
    }
  }
  return null;
}

/**
 * Look up the plan for a live subscription, preferring the price it is
 * actually billed on and falling back to creation metadata only when the
 * price is not one we recognise.
 */
export function planFromSubscription(subscription: Stripe.Subscription) {
  const priceId = subscription.items?.data?.[0]?.price?.id ?? null;
  const fromPrice = resolvePlanFromPriceId(priceId);
  if (fromPrice) return { ...fromPrice, source: 'price' as const };

  const metaPlan = subscription.metadata?.plan;
  const metaPeriod = subscription.metadata?.period;
  if (priceId) {
    console.warn(`Stripe price ${priceId} is not mapped to a Modaafa plan; falling back to metadata`);
  }

  return {
    plan: (['starter', 'growth', 'pro', 'claude'].includes(String(metaPlan)) ? metaPlan : 'starter') as PlanKey,
    period: (['monthly', 'yearly'].includes(String(metaPeriod)) ? metaPeriod : 'monthly') as PeriodKey,
    source: 'metadata' as const,
  };
}

export function getStripe() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!isConfiguredEnv(secretKey)) throw new Error('Missing STRIPE_SECRET_KEY');

  return new Stripe(secretKey.trim(), {
    apiVersion: '2025-02-24.acacia',
    typescript: true,
  });
}

export interface CheckoutParams {
  userId: string;
  email: string;
  plan: 'starter' | 'growth' | 'pro' | 'claude';
  period: 'monthly' | 'yearly';
  /** Claude plan only: Google Ads accounts beyond the first, billed per account. */
  extraAccounts?: number;
  successUrl: string;
  cancelUrl: string;
  trialDays?: number;
  customerId?: string | null;
  idempotencyKey?: string;
  /** A Stripe promotion code id applied up front (the partner welcome discount). */
  promotionCodeId?: string | null;
}

/**
 * Stripe's hosted Checkout has no Arabic (34 languages, none of them Arabic), so
 * the labels and the pay button stay English. `custom_text` is the one place we
 * can put our own Arabic on that page: it sits right under the pay button, so it
 * says in plain words what pressing it does. Kept short and exact, because a
 * wrong promise here is a billing dispute.
 */
export function hostedCheckoutSubmitMessage(trialDays?: number) {
  if (trialDays && trialDays > 0) {
    return `تجربتك المجانية ${trialDays} يوم، وما ينخصم منك شي قبل نهايتها. بعدها يتجدد اشتراكك تلقائياً، وتقدر تلغيه قبل نهاية التجربة من داخل مُضاعِف.`;
  }
  return 'بالضغط على الزر يبدأ اشتراكك وينخصم المبلغ مباشرة. يتجدد تلقائياً، وتقدر تلغيه في أي وقت من داخل مُضاعِف.';
}

/** The Checkout Session parameters for a plan. Pure, so the discount rules can be tested without Stripe. */
export function buildCheckoutSessionParams(params: CheckoutParams): Stripe.Checkout.SessionCreateParams {
  const priceId = PLAN_PRICE_IDS[params.plan]?.[params.period];
  if (!isConfiguredEnv(priceId)) {
    throw new Error(`Missing Stripe price for plan/period: ${params.plan}/${params.period}`);
  }

  const extraAccounts = params.plan === 'claude' ? Math.max(0, Math.min(99, Math.floor(params.extraAccounts ?? 0))) : 0;
  const extraPriceId = CLAUDE_EXTRA_ACCOUNT_PRICE_ID();
  if (extraAccounts > 0 && !isConfiguredEnv(extraPriceId)) {
    throw new Error('Missing Stripe price for Claude extra accounts');
  }
  const subscriptionData: Stripe.Checkout.SessionCreateParams.SubscriptionData = {
    metadata: {
      userId: params.userId,
      plan: params.plan,
      period: params.period,
      ...(params.plan === 'claude' ? { ads_accounts: String(1 + extraAccounts) } : {}),
    },
  };
  // Omitting `trial_period_days` does NOT mean "no trial": Stripe then applies
  // whatever default trial the Price carries (`recurring.trial_period_days`).
  // A user who had already used their one free trial could get a second one
  // purely from a dashboard setting. Checkout has no "zero days" value, so the
  // invariant is asserted in checkStripeConfiguration() instead — a price with
  // a built-in trial makes the readiness check fail.
  if (params.trialDays && params.trialDays > 0) {
    subscriptionData.trial_period_days = params.trialDays;
  }

  const session: Stripe.Checkout.SessionCreateParams = {
    mode: 'subscription',
    payment_method_types: ['card'],
    // The plan price stays first: planFromSubscription reads items[0].
    line_items: [
      { price: priceId.trim(), quantity: 1 },
      ...(extraAccounts > 0 ? [{ price: extraPriceId!.trim(), quantity: extraAccounts }] : []),
    ],
    subscription_data: subscriptionData,
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    metadata: {
      userId: params.userId,
      plan: params.plan,
      period: params.period,
    },
    // Stripe's canonical user-linkage field; makes the Dashboard and every
    // reporting export able to answer "who is this?" without metadata.
    client_reference_id: params.userId,
    // Stripe refuses `discounts` together with `allow_promotion_codes`: a customer
    // who arrives with the partner welcome discount cannot also type another code.
    ...(params.promotionCodeId
      ? { discounts: [{ promotion_code: params.promotionCodeId }] }
      : { allow_promotion_codes: true }),
    custom_text: { submit: { message: hostedCheckoutSubmitMessage(params.trialDays) } },
  };

  // Always pass an explicit customer id when we have one. `customer_email` in
  // subscription mode makes Stripe mint a BRAND NEW Customer per completed
  // session — it never looks one up by email — so two concurrent checkouts
  // produced two customers, two live subscriptions and two charges.
  if (params.customerId) session.customer = params.customerId;
  else session.customer_email = params.email;

  return session;
}

export async function createCheckoutSession(params: CheckoutParams) {
  const session = buildCheckoutSessionParams(params);
  return getStripe().checkout.sessions.create(
    session,
    params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined
  );
}

export async function createBillingPortalSession(customerId: string, returnUrl: string) {
  return getStripe().billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });
}

export async function cancelStripeSubscription(subscriptionId: string) {
  return getStripe().subscriptions.cancel(subscriptionId);
}

/**
 * Immediate cancellation for abuse and dispute handling: no proration and no
 * final invoice. Both are Stripe's defaults, spelled out so a future default
 * change cannot turn a fraud cancellation into a surprise charge or credit.
 */
export async function cancelStripeSubscriptionImmediately(subscriptionId: string) {
  return getStripe().subscriptions.cancel(subscriptionId, { invoice_now: false, prorate: false });
}

/**
 * The Stripe calls the trial card guard needs (lib/billing/trial-card-guard.ts),
 * bound to the real client. The guard itself takes these as injected
 * dependencies so it can be tested without Stripe.
 */
export const trialCardStripe = {
  retrievePaymentMethod: (id: string) => getStripe().paymentMethods.retrieve(id),
  retrieveCustomer: (id: string) => getStripe().customers.retrieve(id),
  retrieveSubscription: (id: string) => getStripe().subscriptions.retrieve(id),
  cancelSubscription: (id: string) => cancelStripeSubscriptionImmediately(id),
};

/**
 * Schedules (or undoes) a cancellation at the end of the current period.
 * During a trial the "period" is the trial itself, so a scheduled cancel ends
 * the subscription on the trial end date without ever charging the card.
 */
export async function setStripeCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
  return getStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: cancel });
}

/**
 * Statuses where the subscription already owes an unpaid invoice. Scheduling a
 * cancel "at period end" on these is the bug customers reported: the period
 * is not over, so Stripe keeps retrying the open invoice (Smart Retries, up to
 * eight attempts) and the bank texts a declined charge after every attempt,
 * long after the customer pressed «إلغاء الاشتراك». They end now instead.
 */
export const UNPAID_STRIPE_STATUSES = new Set(['past_due', 'unpaid', 'incomplete']);

export type CustomerCancelResult = 'scheduled' | 'ended';

/** The Stripe calls the cancellation rules need, injectable for tests. */
export type CancelStripeOps = {
  retrieveSubscription: (id: string) => Promise<{ id: string; status: string }>;
  scheduleCancel: (id: string, cancel: boolean) => Promise<unknown>;
  cancelNow: (id: string) => Promise<unknown>;
  listOpenInvoiceIds: (subscriptionId: string) => Promise<string[]>;
  voidInvoice: (id: string) => Promise<unknown>;
};

/**
 * Voids every open invoice of one subscription so nothing keeps retrying it.
 * Cancelling already pauses automatic collection on open invoices, but a
 * voided invoice also disappears from "amount due" and can never be retried
 * by a dashboard click or a later setting change. Errors on one invoice are
 * logged and skipped: the cancellation itself has already happened.
 */
export async function voidOpenInvoicesForSubscription(ops: CancelStripeOps, subscriptionId: string) {
  const voided: string[] = [];
  let ids: string[] = [];
  try {
    ids = await ops.listOpenInvoiceIds(subscriptionId);
  } catch (error) {
    console.error('Could not list open invoices after cancellation', { subscriptionId, error });
    return voided;
  }
  for (const id of ids) {
    try {
      await ops.voidInvoice(id);
      voided.push(id);
    } catch (error) {
      console.error('Could not void open invoice after cancellation', { subscriptionId, invoiceId: id, error });
    }
  }
  return voided;
}

/**
 * What the customer's «إلغاء الاشتراك» button does. Reads the LIVE status
 * (our table can lag the webhook): a healthy trial or paid period is
 * scheduled to end at period end as before; a subscription that already owes
 * money ends now and its open invoices are voided, so the retries stop today.
 * "Resume" only ever undoes a schedule.
 */
export async function applyCustomerCancellation(
  ops: CancelStripeOps,
  subscriptionId: string,
  cancel: boolean
): Promise<CustomerCancelResult> {
  if (!cancel) {
    await ops.scheduleCancel(subscriptionId, false);
    return 'scheduled';
  }
  const live = await ops.retrieveSubscription(subscriptionId);
  if (UNPAID_STRIPE_STATUSES.has(live.status)) {
    await ops.cancelNow(subscriptionId);
    await voidOpenInvoicesForSubscription(ops, subscriptionId);
    return 'ended';
  }
  await ops.scheduleCancel(subscriptionId, true);
  return 'scheduled';
}

/**
 * Webhook safety net for cancellations that did not go through our button
 * (Stripe's customer portal, the dashboard, an old scheduled cancel that the
 * card later failed under). A subscription that owes money AND is set to end
 * would otherwise retry the card until the period runs out. Ends it now and
 * voids its open invoices. Returns true when it acted.
 */
export async function endUnpaidScheduledCancellation(
  subscription: { id: string; status: string; cancel_at_period_end?: boolean | null; cancel_at?: number | null },
  ops: CancelStripeOps = cancelStripeOps
) {
  const scheduled = Boolean(subscription.cancel_at_period_end || subscription.cancel_at);
  if (!scheduled || !UNPAID_STRIPE_STATUSES.has(subscription.status)) return false;
  await ops.cancelNow(subscription.id);
  await voidOpenInvoicesForSubscription(ops, subscription.id);
  return true;
}

export const cancelStripeOps: CancelStripeOps = {
  retrieveSubscription: (id) => getStripe().subscriptions.retrieve(id),
  scheduleCancel: (id, cancel) => setStripeCancelAtPeriodEnd(id, cancel),
  cancelNow: (id) => cancelStripeSubscriptionImmediately(id),
  listOpenInvoiceIds: async (subscriptionId) => {
    const invoices = await getStripe().invoices.list({ subscription: subscriptionId, status: 'open', limit: 100 });
    return invoices.data.map((invoice) => invoice.id).filter((id): id is string => Boolean(id));
  },
  voidInvoice: (id) => getStripe().invoices.voidInvoice(id),
};

/**
 * Operator "extend trial". Reads the LIVE subscription first and refuses
 * anything that is not trialing in Stripe right now: Stripe would accept a
 * trial_end on an active subscription too, which would hand a paying customer
 * an unpaid trial on top of the period they already paid for. The new end
 * counts from the live trial end (never from our table, which can lag the
 * webhook), so a stale row can never shorten a trial. The idempotency key is
 * derived from (subscription, live trial end, days): a double submit or a
 * retry of the same extension is one extension, not two.
 */
export async function extendStripeTrial(params: { subscriptionId: string; days: number; now?: number }) {
  const stripe = getStripe();
  const live = await stripe.subscriptions.retrieve(params.subscriptionId);
  if (live.status !== 'trialing' || !live.trial_end) {
    throw Object.assign(new Error(`subscription is ${live.status}, not trialing`), {
      code: 'not_trialing',
      stripeStatus: live.status,
    });
  }
  const newEnd = computeExtendedTrialEnd(new Date(live.trial_end * 1000).toISOString(), params.days, params.now);
  const updated = await stripe.subscriptions.update(
    params.subscriptionId,
    { trial_end: Math.floor(newEnd.getTime() / 1000), proration_behavior: 'none' },
    { idempotencyKey: `operator-extend-trial:${params.subscriptionId}:${live.trial_end}:${params.days}` }
  );
  return {
    status: updated.status,
    previousTrialEnd: new Date(live.trial_end * 1000).toISOString(),
    trialEnd: updated.trial_end ? new Date(updated.trial_end * 1000).toISOString() : newEnd.toISOString(),
  };
}

const CANCELLABLE_STRIPE_STATUSES = new Set(['trialing', 'active', 'past_due', 'unpaid', 'incomplete', 'paused']);

/**
 * Cancels every live Stripe subscription that belongs to this user, read from
 * STRIPE rather than our table. Account deletion used to cancel only the rows
 * we had stored, so a subscription whose webhook never landed (or a second one
 * from a double checkout) kept billing a customer who had deleted the account.
 * Returns the ids it cancelled. Throws only when a cancellation itself fails.
 */
export async function cancelAllLiveStripeSubscriptionsForUser(params: {
  userId: string;
  knownCustomerIds?: Array<string | null | undefined>;
}) {
  const stripe = getStripe();
  const customerIds = new Set(
    (params.knownCustomerIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  try {
    const found = await stripe.customers.search({
      query: `metadata['modaafaUserId']:'${params.userId}'`,
      limit: 10,
    });
    for (const customer of found.data) customerIds.add(customer.id);
  } catch (error) {
    // Search is best-effort; the ids we stored are still checked below.
    console.warn('Stripe customer search unavailable during account deletion', error);
  }

  const cancelled: string[] = [];
  for (const customerId of customerIds) {
    const subscriptions = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
    for (const subscription of subscriptions.data) {
      if (CANCELLABLE_STRIPE_STATUSES.has(subscription.status)) {
        await stripe.subscriptions.cancel(subscription.id);
        cancelled.push(subscription.id);
      }
      // Also already-cancelled ones: a subscription that ended earlier can
      // still carry an open invoice, and a deleted customer must never get
      // another charge attempt or "payment failed" message from us.
      await voidOpenInvoicesForSubscription(cancelStripeOps, subscription.id);
    }
  }
  return cancelled;
}

export async function retrieveStripeSubscription(subscriptionId: string) {
  return getStripe().subscriptions.retrieve(subscriptionId);
}

export async function retrieveStripeCharge(chargeId: string) {
  return getStripe().charges.retrieve(chargeId);
}

export async function retrieveStripeInvoice(invoiceId: string) {
  return getStripe().invoices.retrieve(invoiceId);
}

export async function retrieveCheckoutSession(sessionId: string) {
  return getStripe().checkout.sessions.retrieve(sessionId, {
    expand: ['subscription'],
  });
}

export function constructWebhookEvent(payload: string | Buffer, signature: string): Stripe.Event {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!isConfiguredEnv(webhookSecret)) throw new Error('Missing STRIPE_WEBHOOK_SECRET');

  return getStripe().webhooks.constructEvent(payload, signature, webhookSecret.trim());
}

export const REQUIRED_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  // The single highest-value billing notification: three days before a
  // trialing user's first real charge.
  'customer.subscription.trial_will_end',
] as const;

/**
 * Events the app handles but does not need to be launch-ready. A missing one is
 * REPORTED (`webhook.missing_recommended_events`) and never fails readiness:
 * adding an event here must not flip /api/health to launch_ready false on a
 * deploy that happens before someone ticks the box in the Stripe dashboard.
 *
 * `charge.dispute.created` cancels the subscription of a customer who disputes a
 * payment (stripe-webhook-handler.ts). If the endpoint does not send it,
 * disputes go unhandled silently, so enable it in the Stripe dashboard.
 *
 * `charge.refunded` voids the partner commission on a refunded invoice (only used
 * once PARTNERS_ENABLED=true; harmless to enable before).
 */
export const RECOMMENDED_WEBHOOK_EVENTS = ['charge.dispute.created', 'charge.refunded'] as const;

/** The events in `wanted` that an endpoint with `enabledEvents` does not send. `*` sends everything. */
export function missingWebhookEvents<T extends string>(
  wanted: readonly T[],
  enabledEvents: Iterable<string>
): T[] {
  const enabled = new Set(enabledEvents);
  return wanted.filter((event) => !enabled.has('*') && !enabled.has(event));
}

/**
 * Resolve (or create) the one Stripe Customer for a user.
 *
 * Called before checkout so the session always carries an explicit customer
 * id. Without this, two concurrent checkouts each fell back to
 * `customer_email` and Stripe created two Customers, two subscriptions, and
 * charged the user twice.
 */
export async function ensureStripeCustomer(params: {
  userId: string;
  email: string;
  existingCustomerId?: string | null;
}) {
  const stripe = getStripe();

  if (params.existingCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(params.existingCustomerId);
      if (!('deleted' in existing) || !existing.deleted) return params.existingCustomerId;
    } catch {
      // Falls through to search/create — the stored id no longer resolves.
    }
  }

  // Look for a customer we previously created for this user before making a
  // new one, so a retry after a crash does not duplicate.
  try {
    const found = await stripe.customers.search({
      query: `metadata['modaafaUserId']:'${params.userId}'`,
      limit: 1,
    });
    const match = found.data[0];
    if (match && !match.deleted) return match.id;
  } catch (error) {
    console.warn('Stripe customer search unavailable; creating a new customer', error);
  }

  const created = await stripe.customers.create(
    {
      email: params.email,
      metadata: { modaafaUserId: params.userId },
    },
    // Same user → same key → Stripe returns the first customer instead of a
    // second one, even under a genuine double submit.
    { idempotencyKey: `modaafa-customer:${params.userId}` }
  );

  return created.id;
}

/**
 * The Stripe calls the in-platform (Arabic) checkout makes, bound to the real
 * client. lib/billing/arabic-checkout/flow.ts takes them as an injected object so
 * its rules are tested without Stripe.
 */
export const arabicCheckoutStripe = {
  createSetupIntent: (params: Stripe.SetupIntentCreateParams) => getStripe().setupIntents.create(params),
  retrieveSetupIntent: (id: string) => getStripe().setupIntents.retrieve(id),
  createSubscription: (params: Stripe.SubscriptionCreateParams, idempotencyKey: string) =>
    getStripe().subscriptions.create(params, { idempotencyKey }),
  retrieveSubscription: (id: string) =>
    getStripe().subscriptions.retrieve(id, { expand: ['latest_invoice.payment_intent'] }),
  // Every subscription of the customer (not just the first page), with the first
  // payment attempt attached so a payment still in motion can be recognised.
  listCustomerSubscriptions: (customerId: string) =>
    getStripe()
      .subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
        expand: ['data.latest_invoice.payment_intent'],
      })
      .autoPagingToArray({ limit: 500 }),
  voidInvoice: (id: string) => getStripe().invoices.voidInvoice(id),
  // No proration and no final invoice: the same spelled-out defaults as the
  // abuse cancellation above.
  cancelSubscription: (id: string) => getStripe().subscriptions.cancel(id, { invoice_now: false, prorate: false }),
  findPromotionCode: async (code: string) => {
    const found = await getStripe().promotionCodes.list({ code, active: true, limit: 1 });
    return found.data[0] ?? null;
  },
};

export type PlanPriceAmount = { amount: number; currency: string } | null;
export type PlanPriceAmounts = Record<PlanKey, Record<PeriodKey, PlanPriceAmount>>;

let priceAmountsCache: { at: number; data: PlanPriceAmounts } | null = null;
let priceAmountsFailureAt: number | null = null;
const PRICE_AMOUNTS_TTL_MS = 60 * 60 * 1000;
const PRICE_AMOUNTS_FAILURE_TTL_MS = 5 * 60 * 1000;

/**
 * Live display amounts for the pricing cards, read from the same six Stripe
 * prices checkout actually bills. The yearly amounts were previously
 * unpurchasable AND undisplayable because the UI hardcoded monthly numbers —
 * hardcoding yearly ones too would just create a second copy that drifts from
 * Stripe. Failure here must never break the billing page, so errors degrade to
 * `null` (the page then falls back to its static monthly copy).
 */
export async function getPlanPriceAmounts(): Promise<PlanPriceAmounts | null> {
  const now = Date.now();
  if (priceAmountsCache && now - priceAmountsCache.at < PRICE_AMOUNTS_TTL_MS) {
    return priceAmountsCache.data;
  }
  if (priceAmountsFailureAt && now - priceAmountsFailureAt < PRICE_AMOUNTS_FAILURE_TTL_MS) {
    return priceAmountsCache?.data ?? null;
  }

  try {
    const stripe = getStripe();
    const slots = Object.entries(PLAN_PRICE_IDS).flatMap(([plan, periods]) =>
      Object.entries(periods).map(([period, priceId]) => ({
        plan: plan as PlanKey,
        period: period as PeriodKey,
        priceId: isConfiguredEnv(priceId) ? priceId.trim() : null,
      })),
    );

    const resolved = await Promise.all(
      slots.map(async (slot): Promise<[PlanKey, PeriodKey, PlanPriceAmount]> => {
        if (!slot.priceId) return [slot.plan, slot.period, null];
        try {
          const price = await stripe.prices.retrieve(slot.priceId);
          if (!price.active || typeof price.unit_amount !== 'number') {
            return [slot.plan, slot.period, null];
          }
          return [
            slot.plan,
            slot.period,
            { amount: minorUnitsToAmount(price.unit_amount, price.currency), currency: price.currency },
          ];
        } catch {
          return [slot.plan, slot.period, null];
        }
      }),
    );

    const data = { starter: {}, growth: {}, pro: {} } as PlanPriceAmounts;
    for (const [plan, period, amount] of resolved) data[plan][period] = amount;
    priceAmountsCache = { at: now, data };
    priceAmountsFailureAt = null;
    return data;
  } catch (error) {
    priceAmountsFailureAt = now;
    console.error('Failed to load Stripe price amounts for the billing page', error);
    return priceAmountsCache?.data ?? null;
  }
}

export async function checkStripeConfiguration() {
  if (!isConfiguredEnv(process.env.STRIPE_SECRET_KEY)) {
    return { ok: false, configured: false, status: 'secret_key_missing' };
  }

  try {
    const stripe = getStripe();
    const configuredPrices = Object.entries(PLAN_PRICE_IDS).flatMap(([plan, periods]) =>
      Object.entries(periods).map(([period, priceId]) => ({ plan, period, priceId })),
    );
    const uniquePriceIds = Array.from(
      new Set(configuredPrices.map(({ priceId }) => priceId?.trim()).filter(Boolean) as string[]),
    );
    const expectedWebhookUrl = `${(process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '')}/api/webhooks/stripe`;

    const [account, prices, webhookEndpoints] = await Promise.all([
      stripe.accounts.retrieve(),
      Promise.all(
        uniquePriceIds.map(async (priceId) => {
          try {
            const price = await stripe.prices.retrieve(priceId);
            const slot = configuredPrices.find(({ priceId: id }) => id?.trim() === priceId);
            const expectedInterval = slot?.period === 'yearly' ? 'year' : 'month';
            const interval = price.recurring?.interval ?? null;
            const builtInTrialDays = price.recurring?.trial_period_days ?? null;
            return {
              id: price.id,
              // Interval is asserted so that swapping the monthly and yearly
              // env values — undetectable before — fails the readiness check
              // instead of billing a yearly amount on a "/ شهر" button.
              ok:
                price.active &&
                price.type === 'recurring' &&
                interval === expectedInterval &&
                !builtInTrialDays,
              active: price.active,
              livemode: price.livemode,
              currency: price.currency,
              unit_amount: price.unit_amount,
              interval,
              expected_interval: expectedInterval,
              built_in_trial_days: builtInTrialDays,
            };
          } catch {
            return {
              id: priceId,
              ok: false,
              active: false,
              livemode: null,
              error: 'price_unavailable',
            };
          }
        }),
      ),
      stripe.webhookEndpoints.list({ limit: 100 }),
    ]);

    const endpoint = webhookEndpoints.data.find(
      (candidate) => candidate.url === expectedWebhookUrl && candidate.status === 'enabled',
    );
    const enabledEvents = endpoint?.enabled_events ?? [];
    const missingEvents = missingWebhookEvents(REQUIRED_WEBHOOK_EVENTS, enabledEvents);
    // Reported only; never part of `ok` or `webhookOk`.
    const missingRecommendedEvents = endpoint
      ? missingWebhookEvents(RECOMMENDED_WEBHOOK_EVENTS, enabledEvents)
      : [];
    const missingPriceSlots = configuredPrices
      .filter(({ priceId }) => !isConfiguredEnv(priceId))
      .map(({ plan, period }) => `${plan}/${period}`);
    const pricesOk = prices.length > 0 && prices.every((price) => price.ok);
    const webhookOk = Boolean(endpoint) && missingEvents.length === 0;
    const livemode = prices.length > 0 ? prices.every((price) => price.livemode === true) : null;
    // `livemode` used to be reported but never enforced, so a production
    // deploy carrying a test-mode key and test prices still answered
    // `launch_ready: true`.
    const modeOk = process.env.NODE_ENV === 'production' ? livemode === true : true;

    return {
      ok:
        account.charges_enabled &&
        account.details_submitted &&
        missingPriceSlots.length === 0 &&
        pricesOk &&
        webhookOk &&
        modeOk,
      configured: true,
      status: 'checked',
      livemode,
      mode_ok: modeOk,
      account: {
        charges_enabled: account.charges_enabled,
        payouts_enabled: account.payouts_enabled,
        details_submitted: account.details_submitted,
        country: account.country,
      },
      prices,
      missing_price_slots: missingPriceSlots,
      webhook: {
        ok: webhookOk,
        url: expectedWebhookUrl,
        status: endpoint?.status ?? 'missing',
        missing_events: missingEvents,
        missing_recommended_events: missingRecommendedEvents,
      },
    };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      status: 'request_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
