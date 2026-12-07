import { createAdminClient } from '@/lib/supabase/server';
import { listAccounts } from '@/lib/mcp/context';
import { loadGrant } from '@/lib/mcp/grants';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { formatGoogleAdsCustomerId, googleAdsAccountDisplayName } from '@/lib/accounts/display';
import { CARD, CalmHeading, CalmNote, pill } from '../calm-page';

/** Which ad accounts Claude and other AI apps may see. Shown only once an app is connected. */
export async function ConnectorAccountsSection({ userId, outcome }: { userId: string; outcome?: string }) {
  const { count } = await createAdminClient()
    .from('mcp_oauth_tokens')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('revoked_at', null);
  if (!count) return null;
  const [{ accounts }, grant] = await Promise.all([listAccounts(userId, { ignoreGrant: true }), loadGrant(userId)]);
  if (accounts.length === 0) return null;
  return (
    <section className="mt-8" dir="rtl">
      <CalmHeading title="حسابات التطبيقات الذكية" hint="الحسابات اللي يشوفها Claude ويشتغل عليها، والباقي ما ينكشف له" />
      {outcome ? (
        <CalmNote tone={outcome === 'saved' ? 'success' : 'danger'}>
          {outcome === 'saved' ? 'حفظنا اختيارك' : 'ما قدرنا نحفظ الاختيار، جرّب مرة ثانية'}
        </CalmNote>
      ) : null}
      <form action="/api/settings/connector-accounts" method="post" className={`${CARD} mt-3 flex max-w-xl flex-col gap-3 p-5`}>
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {accounts.map((account) => {
            const id = normalizeCustomerId(account.customer_id);
            return (
              <label key={account.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm">
                <input type="checkbox" name="account" value={id} defaultChecked={grant ? grant.has(id) : true} className="size-4" />
                <span className="flex-1">{googleAdsAccountDisplayName(account)}</span>
                <span dir="ltr" className="text-xs text-muted-foreground">{formatGoogleAdsCustomerId(account.customer_id)}</span>
              </label>
            );
          })}
        </div>
        <button className={`${pill.primary} self-start`} type="submit">احفظ الاختيار</button>
      </form>
    </section>
  );
}
