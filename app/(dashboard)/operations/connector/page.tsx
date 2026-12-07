import { requireOperatorPage } from '@/lib/platform/operator-page';
import Link from 'next/link';
import { loadConnectorUsage } from '@/lib/mcp/usage';
import { loadConnectorDashboard } from '@/lib/mcp/dashboard';
import { formatNumberAr, timeAgoAr } from '@/lib/utils';
import { OpsTabs, SectionHead } from '../ops-ui';
import { riyadhTime } from '../format';

export const metadata = { title: 'تطبيق كلود' };
export const dynamic = 'force-dynamic';

const TOOL_AR: Record<string, string> = {
  list_accounts: 'الحسابات',
  accounts_overview: 'كل الحسابات',
  weekly_report: 'تقرير الأسبوع',
  get_keyword_ideas: 'بحث الكلمات',
  run_audit: 'الفحص',
  get_latest_audit: 'آخر فحص',
  plan_campaign: 'حملة جديدة',
  prepare_change: 'تجهيز تعديل',
  apply_change: 'تنفيذ تعديل',
  undo_change: 'تراجع',
  start_subscription: 'رابط اشتراك',
  dismiss_change: 'تجاهل توصية',
  select_account: 'اختيار حساب',
  list_changes: 'قائمة التعديلات',
  list_applied_changes: 'التعديلات المنفذة',
};

export default async function ConnectorUsagePage() {
  await requireOperatorPage('/operations/connector');
  const [usage, dash] = await Promise.all([loadConnectorUsage(), loadConnectorDashboard()]);
  const { health, changes, revenue, accountNames } = dash;
  const maxDay = Math.max(1, ...health.daily.map((d) => d.calls));
  const top = usage.funnel[0]?.count || 0;

  return (
    <div dir="rtl" className="pb-16">
      <OpsTabs active="connector" updatedAt={riyadhTime(new Date().toISOString())} />
      <div className="space-y-10 px-4 pt-6 sm:px-6 lg:px-8">
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="ربطوا التطبيق" value={usage.connectedUsers} />
          <Stat label="استخدموه آخر 7 أيام" value={usage.active7d} />
          <Stat label="استدعاءات آخر 30 يوم" value={usage.calls30d} />
          <Stat label="نسبة الأخطاء" value={`${usage.errorRate30d}%`} />
        </section>

        <section>
          <SectionHead title="الإيرادات والاشتراكات" note="تقدير من قاعدة البيانات للي ربطوا التطبيق، والمرجع الدقيق Stripe" />
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="مدفوع فعلياً" value={revenue.paying} />
            <Stat label="في التجربة" value={revenue.trialing} />
            <Stat label="متعثر الدفع" value={revenue.pastDue} />
            <Stat label="ألغوا آخر 30 يوم" value={revenue.canceled30d} />
            <Stat label="إيراد باقة كلود الشهري (ريال)" value={revenue.claudeMrrSar} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {revenue.trialToPaidPct === null ? 'ما فيه أحد حسم قراره بعد بين الدفع والإلغاء.' : `من حسم قراره: ${revenue.trialToPaidPct}% دفعوا.`}
            {' '}الرقم الشهري يحسب 149 ريال لكل مشترك، بدون الحسابات الإضافية (49 ريال).
          </p>
        </section>

        <section>
          <SectionHead title="صحة التشغيل" note="الخطأ هنا يعني عطل عندنا، وأخطاء العميل مثل الاشتراك أو رقم غلط ما تنحسب" />
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="طلبات آخر 24 ساعة" value={health.calls24h} />
            <Stat label="أعطال آخر 24 ساعة" value={health.faults24h} />
            <Stat label="نسبة الأعطال" value={`${health.faultRate24h}%`} />
            <Stat label="زمن الاستجابة (وسيط / 95%)" value={health.p50Ms === null ? '-' : `${formatNumberAr(health.p50Ms)} / ${formatNumberAr(health.p95Ms ?? 0)} م.ث`} />
          </div>
          <div className="mt-5 flex h-28 items-end gap-1" role="img" aria-label="الطلبات اليومية آخر 30 يوم">
            {health.daily.map((d) => (
              <div key={d.day} className="flex h-full flex-1 flex-col justify-end" title={`${d.day}: ${d.calls} طلب، ${d.faults} عطل، ${d.newUsers} ربط جديد`}>
                <div className="w-full bg-danger" style={{ height: `${Math.round((d.faults / maxDay) * 100)}%` }} />
                <div className="w-full bg-foreground" style={{ height: `${Math.round(((d.calls - d.faults) / maxDay) * 100)}%` }} />
              </div>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">آخر 30 يوم، الأسود طلبات سليمة والأحمر أعطال.</p>
          {health.slowTools.length > 0 ? (
            <table className="mt-4 w-full max-w-xl text-sm">
              <caption className="pb-1 text-right text-xs text-muted-foreground">الأدوات الأبطأ آخر 7 أيام (95%)</caption>
              <tbody>
                {health.slowTools.map((t) => (
                  <tr key={t.tool} className="border-b border-border">
                    <td className="py-2">{TOOL_AR[t.tool] ?? t.tool}</td>
                    <td className="py-2 text-left tabular-nums">{formatNumberAr(t.p95Ms)} م.ث</td>
                    <td className="py-2 text-left tabular-nums text-muted-foreground">{formatNumberAr(t.calls)} طلب</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>

        <section>
          <SectionHead title="نتائج التعديلات على الحسابات" note="آخر 30 يوم" />
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="تعديلات جُهزت" value={changes.prepared30d} />
            <Stat label="تعديلات نُفذت" value={changes.applied30d} />
            <Stat label="رفضتها قوقل أو حدود الأمان" value={changes.applyFailed30d} />
            <Stat label="تراجع عنها" value={changes.undone30d} />
          </div>
          <div className="mt-5 grid gap-8 lg:grid-cols-2">
            <table className="w-full text-sm">
              <caption className="pb-1 text-right text-xs text-muted-foreground">حسب نوع التعديل</caption>
              <tbody>
                {changes.byType.length === 0 ? (
                  <tr><td className="py-2 text-muted-foreground">ما نُفذ شي بعد</td></tr>
                ) : (
                  changes.byType.map((t) => (
                    <tr key={t.type} className="border-b border-border">
                      <td className="py-2 font-mono text-xs" dir="ltr">{t.type}</td>
                      <td className="py-2 text-left tabular-nums">{formatNumberAr(t.applied)}</td>
                      <td className="py-2 text-left tabular-nums text-danger">{t.failed ? formatNumberAr(t.failed) : ''}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            <table className="w-full text-sm">
              <caption className="pb-1 text-right text-xs text-muted-foreground">أكثر الحسابات نشاطاً</caption>
              <tbody>
                {changes.byAccount.length === 0 ? (
                  <tr><td className="py-2 text-muted-foreground">الطلبات الجاية تظهر هنا، التسجيل بالحساب بدأ مع هذا التحديث</td></tr>
                ) : (
                  changes.byAccount.map((a) => (
                    <tr key={a.customerId} className="border-b border-border">
                      <td className="py-2">{accountNames[a.customerId] ?? a.customerId}</td>
                      <td className="py-2 text-left tabular-nums">{formatNumberAr(a.calls)} طلب</td>
                      <td className="py-2 text-left tabular-nums text-muted-foreground">{a.applied ? `${formatNumberAr(a.applied)} نُفذ` : ''}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section>
          <SectionHead title="وين يوقفون" note="كل مرحلة من اللي قبلها، من أول ربط إلى الاشتراك" />
          <div className="mt-4 space-y-2">
            {usage.funnel.map((step) => (
              <div key={step.label} className="flex items-center gap-3 text-sm">
                <span className="w-44 shrink-0 text-muted-foreground">{step.label}</span>
                <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <div className="h-full bg-foreground" style={{ width: `${top ? Math.round((step.count / top) * 100) : 0}%` }} />
                </div>
                <span className="w-10 text-left font-semibold tabular-nums">{formatNumberAr(step.count)}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="grid gap-8 lg:grid-cols-2">
          <div>
            <SectionHead title="الأدوات الأكثر استخدام" note="آخر 30 يوم" />
            <table className="mt-3 w-full text-sm">
              <tbody>
                {usage.tools.slice(0, 15).map((t) => (
                  <tr key={t.tool} className="border-b border-border">
                    <td className="py-2">{TOOL_AR[t.tool] ?? t.tool}</td>
                    <td className="py-2 text-left tabular-nums">{formatNumberAr(t.calls)}</td>
                    <td className="py-2 text-left tabular-nums text-danger">{t.errors ? formatNumberAr(t.errors) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <SectionHead title="الأخطاء" note="أكثرها تكرار، آخر 30 يوم" />
            {usage.errors.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">ما فيه أخطاء</p>
            ) : (
              <table className="mt-3 w-full text-sm">
                <tbody>
                  {usage.errors.slice(0, 12).map((e) => (
                    <tr key={e.code} className="border-b border-border">
                      <td className="py-2 font-mono text-xs" dir="ltr">{e.code}</td>
                      <td className="py-2 text-left tabular-nums">{formatNumberAr(e.count)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section>
          <SectionHead title="المستخدمين" note={usage.truncated ? 'عرض جزئي: الاستدعاءات أكثر من الحد' : 'آخر نشاط أول'} />
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead className="text-muted-foreground">
                <tr className="border-b border-border text-right">
                  <th className="py-2 font-medium">المستخدم</th>
                  <th className="py-2 font-medium">ربط</th>
                  <th className="py-2 font-medium">آخر استخدام</th>
                  <th className="py-2 font-medium">استدعاءات</th>
                  <th className="py-2 font-medium">وصل لـ</th>
                  <th className="py-2 font-medium">الاشتراك</th>
                </tr>
              </thead>
              <tbody>
                {usage.users.slice(0, 200).map((u) => (
                  <tr key={u.userId} className="border-b border-border">
                    <td className="py-2" dir="ltr"><Link href={`/operations/connector/${u.userId}`} className="underline-offset-4 hover:underline">{u.email ?? u.userId.slice(0, 8)}</Link></td>
                    <td className="py-2 text-muted-foreground">{timeAgoAr(u.connectedAt)}</td>
                    <td className="py-2 text-muted-foreground">{u.lastCallAt ? timeAgoAr(u.lastCallAt) : 'ما استخدمه'}</td>
                    <td className="py-2 tabular-nums">{formatNumberAr(u.calls30d)}</td>
                    <td className="py-2">{u.applied ? 'نفذ تعديل' : u.prepared ? (u.plannedCampaign ? 'خطط حملة' : 'جهز تعديل') : u.audited ? 'شاف فحص' : u.lastCallAt ? 'قرأ الحساب' : 'ربط بس'}</td>
                    <td className="py-2">{u.subscriptionStatus ? `${u.plan ?? ''} ${u.subscriptionStatus}` : 'مجاني'}</td>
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

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{typeof value === 'number' ? formatNumberAr(value) : value}</div>
    </div>
  );
}
