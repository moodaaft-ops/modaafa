import { requireOperatorPage } from '@/lib/platform/operator-page';
import { loadConnectorUsage } from '@/lib/mcp/usage';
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
};

export default async function ConnectorUsagePage() {
  await requireOperatorPage('/operations/connector');
  const usage = await loadConnectorUsage();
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
                    <td className="py-2" dir="ltr">{u.email ?? u.userId.slice(0, 8)}</td>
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
