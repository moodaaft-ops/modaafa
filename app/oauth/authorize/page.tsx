import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getRequestAuthContext } from '@/lib/supabase/server';
import { validateAuthorizeRequest } from '@/lib/mcp/oauth';
import { listAccounts } from '@/lib/mcp/context';
import { loadGrant } from '@/lib/mcp/grants';
import { googleAdsAccountDisplayName, formatGoogleAdsCustomerId } from '@/lib/accounts/display';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { connectorReturnUrl } from '@/lib/mcp/connector-return';
import { AdsProgress } from './ads-progress';
import { LogoLockup } from '@/lib/ui/logo';
import { buttonClasses } from '@/lib/ui/button';

export const metadata: Metadata = { title: 'ربط مُضاعِف مع Claude', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

const FATAL_AR: Record<string, string> = {
  unknown_client: 'رابط الربط ناقص أو قديم. ارجع للتطبيق اللي فتحت منه الربط وابدأ من جديد.',
  invalid_redirect_uri: 'عنوان الرجوع في رابط الربط غير مسجل، فوقفنا الطلب لحمايتك.',
};

const ADS_ERROR_AR: Record<string, string> = {
  access_denied: 'ما تمت الموافقة في صفحة قوقل. تقدر تحاول مرة ثانية.',
  pick_one: 'اختار حساب واحد على الأقل عشان يقدر يشتغل عليه.',
  timeout: 'ربط الحساب أخذ وقت أطول من المتوقع. جرّب مرة ثانية.',
};

const OAUTH_KEYS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope'];

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function AuthorizePage({ searchParams }: Props) {
  const raw = await searchParams;
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) if (typeof value === 'string') params[key] = value;

  if (params.error && !params.client_id) return <Shell>{FATAL_AR[params.error] ?? 'ما قدرنا نكمل الربط.'}</Shell>;

  const checked = await validateAuthorizeRequest(params);
  if (!checked.ok && (checked.fatal || !checked.request?.redirectUri)) {
    return <Shell>{FATAL_AR[checked.error] ?? 'ما قدرنا نكمل الربط.'}</Shell>;
  }

  const { user } = await getRequestAuthContext();
  if (!user) redirect(`/login?next=${encodeURIComponent('/oauth/authorize?' + new URLSearchParams(params))}`);

  const clientName = checked.ok ? checked.request.client.client_name : checked.request?.client?.client_name;
  const redirectHost = new URL(checked.ok ? checked.request.redirectUri : checked.request!.redirectUri!).host;

  const oauthParams: Record<string, string> = {};
  for (const key of OAUTH_KEYS) if (params[key]) oauthParams[key] = params[key];
  const selfPath = '/oauth/authorize?' + new URLSearchParams(oauthParams);

  const listed = await listAccounts(user!.id, { ignoreGrant: true }).catch(() => ({ accounts: [] as Awaited<ReturnType<typeof listAccounts>>['accounts'] }));
  const accounts = listed.accounts;
  const previous = await loadGrant(user!.id).catch(() => null);
  const hasAccount = accounts.length > 0;
  const connecting = !hasAccount && params.ads === 'connecting';
  const checkedNone = !hasAccount && params.ads === 'checked';
  const adsError = params.ads_error ? ADS_ERROR_AR[params.ads_error] ?? 'ما اكتمل ربط حساب قوقل أدس. جرّب مرة ثانية.' : null;
  const connectHref = `/api/oauth/connect-ads?return_to=${encodeURIComponent(selfPath)}`;

  return (
    <Shell>
      <h1 className="text-xl font-bold text-foreground">{clientName || 'تطبيق'} يبي يدخل على مُضاعِف</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        داخل بحساب <span dir="ltr">{user!.email}</span>
      </p>

      {!hasAccount ? (
        <section className="mt-5 rounded-xl border border-border p-4">
          <p className="text-xs font-semibold text-muted-foreground">الخطوة ١ من ٢</p>
          <h2 className="mt-1 text-base font-bold text-foreground">اربط حساب قوقل أدس</h2>
          {connecting ? (
            <AdsProgress doneHref={connectorReturnUrl(selfPath, { ads: 'checked' })} />
          ) : (
            <>
              <p className="mt-2 text-sm leading-7 text-muted-foreground">
                {checkedNone && !adsError
                  ? 'حساب قوقل اللي اخترته ما فيه حساب إعلانات. جرّب بحساب قوقل ثاني، أو كمّل الحين وتقدر تربطه بعدين.'
                  : 'عشان يقدر يشوف حملاتك ويشتغل عليها. اختار حساب قوقل اللي فيه إعلاناتك ووافق، وبترجع هنا على طول.'}
              </p>
              {adsError ? <p className="mt-2 text-sm text-danger">{adsError}</p> : null}
              <a href={connectHref} className={`${buttonClasses({ variant: 'primary', size: 'lg', block: true })} mt-4`}>
                اربط حساب قوقل أدس
              </a>
            </>
          )}
        </section>
      ) : (
        <section className="mt-5">
          <h2 className="text-base font-bold text-foreground">اختار الحسابات اللي يشوفها ويشتغل عليها</h2>
          <p className="mt-1 text-xs leading-6 text-muted-foreground">
            الحسابات اللي ما تختارها ما يشوفها ولا يقرأ منها. تقدر تغيّرها بعدين من الإعدادات.
          </p>
          {adsError ? <p className="mt-2 text-sm text-danger">{adsError}</p> : null}
          <div className="mt-3 max-h-64 space-y-2 overflow-y-auto rounded-xl border border-border p-2">
            {accounts.map((account) => {
              const id = normalizeCustomerId(account.customer_id);
              return (
                <label key={account.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm hover:bg-surface">
                  <input type="checkbox" form="consent" name="account" value={id} defaultChecked={previous?.has(id) ?? false} className="size-4" />
                  <span className="flex-1">{googleAdsAccountDisplayName(account) || 'حساب بدون اسم'}</span>
                  <span dir="ltr" className="text-xs text-muted-foreground">{formatGoogleAdsCustomerId(account.customer_id)}</span>
                </label>
              );
            })}
          </div>
        </section>
      )}

      {!hasAccount ? <p className="mt-6 text-xs font-semibold text-muted-foreground">الخطوة ٢ من ٢</p> : null}
      <ul className="mt-3 space-y-2 text-sm leading-7 text-foreground">
        <li>يقرأ الحسابات اللي تختارها وأداءها</li>
        <li>يشغّل الفحص ويجهّز تعديلات وحملات تنتظر موافقتك</li>
        <li>ينفّذ اللي توافق عليه، ويتراجع عنه لو طلبت</li>
      </ul>
      <p className="mt-4 rounded-lg border border-border bg-surface p-3 text-xs leading-6 text-muted-foreground">
        ما يقدر يغيّر شي في حسابك بدون ما توافق عليه في المحادثة، وتقدر تلغي الربط من إعدادات Claude متى ما بغيت. بعد
        الموافقة بنرجعك إلى <span dir="ltr">{redirectHost}</span>
      </p>
      <form id="consent" method="post" action="/api/oauth/authorize" className="mt-6 flex gap-3">
        {Object.entries(oauthParams).map(([key, value]) => (
          <input key={key} type="hidden" name={key} value={value} />
        ))}
        <button
          name="decision"
          value="approve"
          disabled={connecting}
          className={buttonClasses({ variant: hasAccount ? 'primary' : 'outline', size: 'lg', block: true })}
        >
          {hasAccount ? 'اربط الحين' : 'كمّل بدون حساب إعلانات'}
        </button>
        <button name="decision" value="deny" className={buttonClasses({ variant: 'outline', size: 'lg' })}>
          إلغاء
        </button>
      </form>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main dir="rtl" className="flex min-h-dvh items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-sm">
        <LogoLockup height={28} className="mb-6" />
        <div className="text-sm leading-7 text-foreground">{children}</div>
      </div>
    </main>
  );
}
