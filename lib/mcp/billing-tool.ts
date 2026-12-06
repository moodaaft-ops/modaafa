import { createHash } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { arabicCheckoutStripe, createCheckoutSession, ensureStripeCustomer } from '@/lib/billing/stripe';
import { refereeGiftPromotion } from '@/lib/partners/gift';
import { CLAUDE_CHECKOUT_RETURN, checkoutTrialDecision, getBillingCheckoutContext } from '@/lib/billing/checkout-policy';
import { hasActiveGoogleAdsAccount } from '@/lib/accounts/selection';
import { readAccessOverrides } from '@/lib/billing/access-overrides';
import { isModaafaOperator } from '@/lib/platform/operators';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { appOrigin } from './oauth';
import { listAccounts, McpUserError } from './context';
import { getUserScopedClient } from './user-session';
import type { McpTool } from './tools';

/**
 * start_subscription: the same Stripe Checkout the billing page opens (trial
 * when eligible, gift promotions, one trial per card and per ads account),
 * created for the connector's user and returned as a link. Nothing is charged
 * here: the user pays on Stripe's page, then lands on /claude/subscribed.
 */

const PLANS = ['claude', 'starter', 'growth', 'pro'] as const;

const ERRORS_AR: Record<string, string> = {
  already_subscribed: 'عندك اشتراك فعّال من قبل. لو تبي تغيّر الباقة افتح صفحة الاشتراك في مُضاعِف.',
  google_ads_account_required: 'اربط حساب قوقل أدس أول، وبعدها نبدأ الاشتراك.',
  trial_check_failed: 'ما قدرنا نتحقق من أهلية التجربة الحين، جرّب بعد شوي.',
  internal_access: 'هذا حساب فريق مُضاعِف وما يحتاج اشتراك.',
  account_suspended: 'الحساب موقوف، تواصل مع الدعم.',
};

export const startSubscriptionTool: McpTool = {
  name: 'start_subscription',
  title: 'تفعيل الاشتراك',
  description:
    'Creates a Stripe checkout link for a Modaafa subscription, with the free 14-day trial when the user is eligible. ' +
    'Default plan "claude": 149 SAR/month for one Google Ads account, plus 49 SAR/month per extra account (set accounts). ' +
    'The full platform plans (starter 500, growth 1200, pro 2500 SAR/month) are for teams that also use the web app. ' +
    'Call it when the user wants to subscribe or a tool returned subscription_required. Give the user the link; ' +
    'they pay on Stripe and come back to continue in Claude. Nothing is charged by this call.',
  inputSchema: {
    type: 'object',
    properties: {
      plan: { type: 'string', enum: [...PLANS], description: 'Default claude.' },
      period: { type: 'string', enum: ['monthly', 'yearly'], description: 'Default monthly. The claude plan is monthly only.' },
      accounts: { type: 'integer', minimum: 1, maximum: 50, description: 'Claude plan: how many Google Ads accounts to cover. Default: the linked accounts, at least 1.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async run(args, ctx) {
    const plan = (PLANS as readonly string[]).includes(String(args.plan)) ? (String(args.plan) as (typeof PLANS)[number]) : 'claude';
    const period = plan !== 'claude' && args.period === 'yearly' ? 'yearly' : 'monthly';
    try {
      const limit = await checkRateLimit({ req: ctx.req, scope: 'mcp_checkout', limit: 5, windowSeconds: 3600, identifier: ctx.userId });
      if (!limit.allowed) throw new McpUserError('too_many_requests', 'طلبت روابط اشتراك كثير، انتظر شوي.');
    } catch (error) {
      if (error instanceof McpUserError) throw error;
      throw new McpUserError('security_service_unavailable', 'الخدمة مو متاحة الحين، جرّب بعد شوي.');
    }

    const { client, email } = await getUserScopedClient(ctx.userId);
    if (!email) throw new McpUserError('email_required', 'حسابك ما فيه إيميل، كمّل الاشتراك من الموقع.');
    if (isModaafaOperator(email)) throw new McpUserError('internal_access', ERRORS_AR.internal_access);
    if ((await readAccessOverrides(client, ctx.userId)).suspended) throw new McpUserError('account_suspended', ERRORS_AR.account_suspended);

    const billing = await getBillingCheckoutContext(client, ctx.userId, email);
    if (billing.activeSubscriptionId) throw new McpUserError('already_subscribed', ERRORS_AR.already_subscribed);
    if (!(await hasActiveGoogleAdsAccount(client, ctx.userId))) {
      throw new McpUserError('google_ads_account_required', ERRORS_AR.google_ads_account_required);
    }
    const decision = checkoutTrialDecision(billing);
    if (decision.action === 'blocked') throw new McpUserError(decision.error, ERRORS_AR[decision.error]);

    let accounts = 1;
    if (plan === 'claude') {
      const requested = Number(args.accounts);
      if (Number.isFinite(requested) && requested >= 1) accounts = Math.min(50, Math.floor(requested));
      else accounts = Math.max(1, Math.min(50, (await listAccounts(ctx.userId)).accounts.length));
    }
    const base = appOrigin();
    const customerId = await ensureStripeCustomer({ userId: ctx.userId, email, existingCustomerId: billing.stripeCustomerId });
    const gift = await refereeGiftPromotion({ getDb: createAdminClient, stripe: arabicCheckoutStripe }, { userId: ctx.userId, customerId });
    const bucket = Math.floor(Date.now() / (15 * 60 * 1000));
    const session = await createCheckoutSession({
      userId: ctx.userId,
      email,
      plan,
      period,
      extraAccounts: plan === 'claude' ? accounts - 1 : 0,
      successUrl: `${base}/api/billing/checkout/complete?session_id={CHECKOUT_SESSION_ID}&return_to=${CLAUDE_CHECKOUT_RETURN}`,
      cancelUrl: `${base}/claude/subscribed?canceled=1`,
      trialDays: decision.trialDays,
      customerId,
      promotionCodeId: gift?.id ?? null,
      idempotencyKey: createHash('sha256')
        .update(`modaafa-checkout:${ctx.userId}:${plan}:${period}:${accounts}:${bucket}:claude${gift?.id ? `:${gift.id}` : ''}`)
        .digest('hex'),
    });
    if (!session.url) throw new Error('Stripe checkout session did not return a URL');
    return {
      checkout_url: session.url,
      plan,
      period,
      ...(plan === 'claude' ? { accounts, monthly_total_sar: 149 + (accounts - 1) * 49 } : {}),
      trial_days: decision.trialDays,
      message_ar:
        decision.trialDays > 0
          ? `افتح الرابط وفعّل التجربة المجانية ${decision.trialDays} يوم. ما ينخصم شي لو ألغيت قبل نهايتها، وبعدها ارجع هنا ونكمل.`
          : 'افتح الرابط وكمّل الدفع، وبعدها ارجع هنا ونكمل.',
    };
  },
};
