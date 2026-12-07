import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireOperatorPage } from '@/lib/platform/operator-page';
import { loadConnectorUser } from '@/lib/mcp/dashboard';
import { formatNumberAr, timeAgoAr } from '@/lib/utils';
import { OpsTabs, SectionHead } from '../../ops-ui';
import { riyadhTime } from '../../format';

export const metadata = { title: 'عميل تطبيق كلود' };
export const dynamic = 'force-dynamic';

export default async function ConnectorUserPage({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params;
  await requireOperatorPage(`/operations/connector/${userId}`);
  const detail = await loadConnectorUser(userId);
  if (!detail) notFound();

  return (
    <div dir="rtl" className="pb-16">
      <OpsTabs active="connector" updatedAt={riyadhTime(new Date().toISOString())} />
      <div className="space-y-10 px-4 pt-6 sm:px-6 lg:px-8">
        <div>
          <Link href="/operations/connector" className="text-sm text-muted-foreground hover:text-foreground">← كل المستخدمين</Link>
          <h1 className="mt-2 text-xl font-bold" dir="ltr">{detail.email ?? detail.userId}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {detail.connectedAt ? `ربط التطبيق ${timeAgoAr(detail.connectedAt)}` : 'ما ربط التطبيق'}
            {' · '}
            {detail.subscription ? `${detail.subscription.plan ?? ''} ${detail.subscription.status ?? ''}` : 'بدون اشتراك'}
          </p>
        </div>

        <section>
          <SectionHead title="الحسابات المسموحة للتطبيق" note="اللي اختارها العميل في شاشة الموافقة أو من الإعدادات" />
          {detail.grantedAccounts === null ? (
            <p className="mt-3 text-sm text-muted-foreground">ما حفظ اختيار (ربط قبل ميزة الاختيار)، فكل حساباته ظاهرة للتطبيق.</p>
          ) : detail.grantedAccounts.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">ما سمح بأي حساب.</p>
          ) : (
            <ul className="mt-3 space-y-1 text-sm">
              {detail.grantedAccounts.map((a) => (
                <li key={a.customerId}>{a.name ?? 'بدون اسم'} <span className="text-muted-foreground" dir="ltr">{a.customerId}</span></li>
              ))}
            </ul>
          )}
        </section>

        <section className="grid gap-8 lg:grid-cols-2">
          <div>
            <SectionHead title="الأدوات اللي استخدمها" note="آخر 500 طلب" />
            <table className="mt-3 w-full text-sm">
              <tbody>
                {detail.tools.map((t) => (
                  <tr key={t.tool} className="border-b border-border">
                    <td className="py-2 font-mono text-xs" dir="ltr">{t.tool}</td>
                    <td className="py-2 text-left tabular-nums">{formatNumberAr(t.calls)}</td>
                    <td className="py-2 text-left tabular-nums text-danger">{t.errors ? formatNumberAr(t.errors) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <SectionHead title="الحسابات اللي اشتغل عليها" note="من الطلبات المسجلة" />
            {detail.accounts.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">ما فيه طلبات مرتبطة بحساب بعد.</p>
            ) : (
              <table className="mt-3 w-full text-sm">
                <tbody>
                  {detail.accounts.map((a) => (
                    <tr key={a.customerId} className="border-b border-border">
                      <td className="py-2">{a.name ?? a.customerId}</td>
                      <td className="py-2 text-left tabular-nums">{formatNumberAr(a.calls)} طلب</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section>
          <SectionHead title="آخر الطلبات" note="الأحدث أول، أسماء الأدوات فقط بدون محتوى المحادثة" />
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="text-muted-foreground">
                <tr className="border-b border-border text-right">
                  <th className="py-2 font-medium">الوقت</th>
                  <th className="py-2 font-medium">الأداة</th>
                  <th className="py-2 font-medium">النتيجة</th>
                  <th className="py-2 font-medium">الحساب</th>
                  <th className="py-2 font-medium">نوع التعديل</th>
                  <th className="py-2 font-medium">المدة</th>
                </tr>
              </thead>
              <tbody>
                {detail.recent.map((c, i) => (
                  <tr key={`${c.at}-${i}`} className="border-b border-border">
                    <td className="py-2 text-muted-foreground">{timeAgoAr(c.at)}</td>
                    <td className="py-2 font-mono text-xs" dir="ltr">{c.tool}</td>
                    <td className={c.ok ? 'py-2' : 'py-2 text-danger'}>{c.ok ? 'نجح' : c.errorCode ?? 'فشل'}</td>
                    <td className="py-2" dir="ltr">{c.customerId ?? ''}</td>
                    <td className="py-2 font-mono text-xs" dir="ltr">{c.actionType ?? ''}</td>
                    <td className="py-2 tabular-nums">{c.durationMs === null ? '' : `${formatNumberAr(c.durationMs)} م.ث`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
