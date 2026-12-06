import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getRequestAuthContext } from '@/lib/supabase/server';
import { validateAuthorizeRequest } from '@/lib/mcp/oauth';
import { LogoLockup } from '@/lib/ui/logo';
import { buttonClasses } from '@/lib/ui/button';

export const metadata: Metadata = { title: 'ربط مُضاعِف مع Claude', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

const FATAL_AR: Record<string, string> = {
  unknown_client: 'رابط الربط ناقص أو قديم. ارجع للتطبيق اللي فتحت منه الربط وابدأ من جديد.',
  invalid_redirect_uri: 'عنوان الرجوع في رابط الربط غير مسجل، فوقفنا الطلب لحمايتك.',
};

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

  return (
    <Shell>
      <h1 className="text-xl font-bold text-foreground">{clientName || 'تطبيق'} يبي يدخل على مُضاعِف</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        داخل بحساب <span dir="ltr">{user!.email}</span>
      </p>
      <ul className="mt-5 space-y-2 text-sm leading-7 text-foreground">
        <li>يقرأ حسابات قوقل أدس المربوطة في مُضاعِف وأداءها</li>
        <li>يشغّل الفحص ويجهّز تعديلات تنتظر موافقتك</li>
        <li>ينفّذ التعديل اللي توافق عليه، ويتراجع عنه لو طلبت</li>
      </ul>
      <p className="mt-4 rounded-lg border border-border bg-surface p-3 text-xs leading-6 text-muted-foreground">
        ما يقدر يغيّر شي في حسابك بدون ما توافق عليه في المحادثة، وتقدر تلغي الربط من إعدادات Claude متى ما بغيت. بعد
        الموافقة بنرجعك إلى <span dir="ltr">{redirectHost}</span>
      </p>
      <form method="post" action="/api/oauth/authorize" className="mt-6 flex gap-3">
        {Object.entries(params).map(([key, value]) => (
          <input key={key} type="hidden" name={key} value={value} />
        ))}
        <button name="decision" value="approve" className={buttonClasses({ variant: 'primary', size: 'lg', block: true })}>
          اربط الحين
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
