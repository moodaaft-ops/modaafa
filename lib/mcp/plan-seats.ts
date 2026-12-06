import { createAdminClient } from '@/lib/supabase/server';
import { getStripe } from '@/lib/billing/stripe';
import { listAccounts, McpUserError } from './context';

/**
 * The Claude plan covers one Google Ads account, plus each extra account the
 * customer pays for (49 SAR each). Reading and the free audit stay open on
 * every linked account; preparing and applying changes only on covered ones.
 * Other plans are not limited here.
 *
 * The count comes from the Stripe subscription (metadata ads_accounts, set at
 * checkout, or the extra-account item quantity) and is cached for 10 minutes.
 */

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { seats: number | null; at: number }>();

/** Pure: seats from a Stripe subscription object. */
export function seatsFromSubscription(sub: any, extraPriceId?: string | null): number {
  const meta = Number(sub?.metadata?.ads_accounts);
  const items: any[] = sub?.items?.data ?? [];
  const extra = extraPriceId ? items.find((i) => i?.price?.id === extraPriceId) : null;
  if (extra) return 1 + Math.max(0, Number(extra.quantity) || 0);
  if (Number.isFinite(meta) && meta >= 1) return Math.floor(meta);
  return 1;
}

/** null = this user's plan does not limit accounts. */
export async function claudePlanSeats(userId: string): Promise<number | null> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.seats;
  const { data } = await createAdminClient()
    .from('subscriptions')
    .select('plan, status, stripe_subscription_id, created_at')
    .eq('user_id', userId)
    .in('status', ['trialing', 'active', 'past_due'])
    .order('created_at', { ascending: false })
    .limit(5);
  const rows = data ?? [];
  // Any live non-Claude plan wins: those plans are not limited per account here.
  if (rows.length === 0 || rows.some((r) => r.plan !== 'claude')) {
    cache.set(userId, { seats: null, at: Date.now() });
    return null;
  }
  let seats = 1;
  const subId = rows[0].stripe_subscription_id;
  if (subId) {
    try {
      const sub = await getStripe().subscriptions.retrieve(subId);
      seats = seatsFromSubscription(sub, process.env.STRIPE_PRICE_CLAUDE_EXTRA_ACCOUNT_MONTHLY);
    } catch {
      seats = 1;
    }
  }
  cache.set(userId, { seats, at: Date.now() });
  return seats;
}

/** Throws when a Claude-plan user works on an account beyond what they pay for. */
export async function assertAccountCovered(userId: string, accountId: string) {
  const seats = await claudePlanSeats(userId);
  if (seats === null) return;
  const { accounts } = await listAccounts(userId);
  const covered = [...accounts]
    .sort((a: any, b: any) => String(a.linked_at ?? '').localeCompare(String(b.linked_at ?? '')))
    .slice(0, seats)
    .map((a) => a.id);
  if (!covered.includes(accountId)) {
    throw new McpUserError(
      'account_not_in_plan',
      `باقة كلود عندك تغطي ${seats === 1 ? 'حساب واحد' : `${seats} حسابات`}. هذا الحساب تقدر تقراه وتفحصه، أما التعديل عليه فيحتاج إضافة حساب بـ 49 ريال بالشهر من صفحة الاشتراك.`
    );
  }
}
