import Link from 'next/link';
import { buttonClasses } from '@/lib/ui/button';
import { SiteFooter, SiteHeader } from '@/lib/ui/site-chrome';
import { PLAN_PRICES_SAR, pageMetadata } from '@/lib/seo/site';

const PATH = '/claude';
const CONNECTOR_URL = 'https://ai.modaafa.com/api/mcp';
const SUPPORT_WHATSAPP = 'https://wa.me/966554235720';

export const metadata = pageMetadata({
  title: 'مُضاعِف داخل Claude: إعلانات قوقل من المحادثة',
  description:
    'اربط حساب إعلانات قوقل بـ Claude عن طريق مُضاعِف: فحص الحساب، أحجام البحث من مخطط الكلمات، حملات جديدة تنبني موقوفة، وكل تعديل ينتظر موافقتك.',
  path: PATH,
  ogTitle: 'خلّ Claude يشتغل على إعلانات قوقل حقتك',
});

const PROMPTS = [
  'أي حساب من حساباتي يحتاجني اليوم؟',
  'افحص حسابي وقل لي وين يروح الصرف بدون نتيجة',
  'كم واحد يبحث عن «تنظيف مكيفات» في الرياض، وكم سعر النقرة؟',
  'ابنِ لي حملة بحث لتنظيف المكيفات في الرياض بميزانية 100 ريال يومياً',
  'وش صار هالأسبوع مقارنة باللي قبله؟',
  'تراجع عن آخر تعديل',
];

export default function ClaudeConnectorPage() {
  const starter = PLAN_PRICES_SAR.find((p) => p.key === 'starter')?.monthly ?? 500;
  return (
    <>
      <SiteHeader />
      <main dir="rtl" className="bg-background text-foreground">
        <section className="mx-auto max-w-[68rem] px-4 pb-14 pt-14 sm:px-8 sm:pt-20">
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="inline-block h-2.5 w-2.5 rounded-[3px] bg-[#FBBC04]" />
            مُضاعِف داخل Claude
          </p>
          <h1 className="mt-4 max-w-3xl text-[2.1rem] font-bold leading-[1.25] sm:text-5xl">
            خلّ Claude يشتغل على حساب إعلانات قوقل حقك
          </h1>
          <p className="mt-5 max-w-2xl text-lg leading-8 text-muted-foreground">
            تربط حسابك مرة وحدة، وبعدها تكلمه عادي. يقرأ حملاتك ويفحصها، يجيب لك أحجام البحث من مخطط الكلمات في قوقل، ويجهّز
            الحملة. ولا شي يتغير في حسابك قبل ما تضغط اعتمد.
          </p>
          <div className="mt-8 max-w-xl rounded-2xl border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">رابط الربط</div>
            <code dir="ltr" className="mt-1 block select-all break-all text-base font-semibold">
              {CONNECTOR_URL}
            </code>
          </div>
        </section>

        <section className="border-y border-border bg-card">
          <div className="mx-auto grid max-w-[68rem] gap-10 px-4 py-14 sm:px-8 lg:grid-cols-2">
            <div>
              <h2 className="text-2xl font-bold">الربط في Claude</h2>
              <ol className="mt-5 space-y-4 text-[15px] leading-7">
                <li>
                  <b>١.</b> افتح الإعدادات في Claude، وبعدها <span dir="ltr">Connectors</span>
                </li>
                <li>
                  <b>٢.</b> اضغط <span dir="ltr">Add custom connector</span>، سمّه مُضاعِف والصق الرابط اللي فوق
                </li>
                <li>
                  <b>٣.</b> سجّل دخول بحساب قوقل. لو ما عندك حساب إعلانات مربوط، بتربطه في نفس الصفحة وترجع
                </li>
                <li>
                  <b>٤.</b> افتح محادثة جديدة واسأله عن حسابك
                </li>
              </ol>
              <p className="mt-5 text-sm leading-7 text-muted-foreground">
                نصيحة: خلّ أدوات القراءة على «Always allow» عشان ما يستأذنك مع كل قراءة، وخلّ أدوات التنفيذ تطلب موافقتك.
              </p>
            </div>
            <div>
              <h2 className="text-2xl font-bold">وفي ChatGPT</h2>
              <p className="mt-5 text-[15px] leading-7">
                من إعدادات ChatGPT افتح قسم التطبيقات، فعّل وضع المطوّر، وأنشئ تطبيق جديد بنفس الرابط. هالطريقة للتجربة الحين،
                والنسخة اللي تنزل من متجر تطبيقات ChatGPT نشتغل عليها.
              </p>
            </div>
          </div>
        </section>

        <section className="mx-auto max-w-[68rem] px-4 py-14 sm:px-8">
          <h2 className="text-2xl font-bold">جرّب تقول له</h2>
          <div className="mt-6 flex flex-wrap gap-3">
            {PROMPTS.map((p) => (
              <span key={p} className="rounded-full border border-border bg-card px-4 py-2 text-[15px]">
                {p}
              </span>
            ))}
          </div>

          <div className="mt-14 grid gap-10 lg:grid-cols-[1.2fr_1fr]">
            <div>
              <h2 className="text-2xl font-bold">قبل أي تعديل، الكلمة لك</h2>
              <p className="mt-4 text-[15px] leading-8 text-muted-foreground">
                Claude يجهّز التعديل ويعرضه عليك بالدليل: الرقم والفترة. ما يتنفذ إلا بموافقتك، ويمر قبل التنفيذ على فحص من قوقل
                وعلى حدود الأمان في مُضاعِف. وأي تعديل تقدر ترجع عنه خلال 30 يوم. الحملة الجديدة تنبني موقوفة، وتشغيلها موافقة
                ثانية.
              </p>
              <h3 className="mt-8 text-lg font-bold">وش اللي ما يسويه</h3>
              <ul className="mt-3 list-disc space-y-2 pe-5 text-[15px] leading-7 text-muted-foreground">
                <li>يشتغل على إعلانات قوقل بس. سناب وتيك توك وميتا مو داخله للحين</li>
                <li>أرقام مخطط الكلمات تقديرات من قوقل، والنتيجة الفعلية تختلف</li>
                <li>ما يوعدك بعدد مبيعات. يقول لك وش بيتغير وكيف نقيسه</li>
              </ul>
            </div>
            <div className="rounded-2xl border border-border bg-card p-6">
              <h3 className="text-lg font-bold">الأسعار</h3>
              <p className="mt-3 text-[15px] leading-7">
                القراءة، بحث الكلمات، والفحص المجاني (فحصين لكل حساب) بدون اشتراك.
              </p>
              <p className="mt-3 text-[15px] leading-7">
                تجهيز التعديلات وتنفيذها وبناء الحملات بـ 149 ريال بالشهر لحساب إعلانات واحد، وكل حساب زيادة بـ 49 ريال. ومعه
                تجربة مجانية 14 يوم، وتطلب رابط الاشتراك من Claude نفسه. الوكالات اللي تبي لوحة مُضاعِف كاملة لفريقها، باقاتها
                تبدأ من {starter} ريال.
              </p>
              <Link href="/billing" className={`${buttonClasses({ variant: 'outline' })} mt-5`}>
                تفاصيل الباقات
              </Link>
            </div>
          </div>
        </section>

        <section className="border-t border-border bg-card">
          <div className="mx-auto grid max-w-[68rem] gap-10 px-4 py-14 sm:px-8 lg:grid-cols-2">
            <div>
              <h2 className="text-2xl font-bold">بياناتك</h2>
              <p className="mt-4 text-[15px] leading-8 text-muted-foreground">
                ما نشوف محادثاتك مع Claude. اللي يوصلنا هو طلبات الأدوات نفسها، مثل «اقرأ الحملات» أو «جهّز تعديل»، ونسجل اسم
                الأداة ووقتها عشان الدعم. مفاتيح الربط تنحفظ عندنا بصيغة ما ترجع لأصلها، وتقدر تفصل الربط من إعدادات Claude متى
                ما بغيت. التفاصيل في{' '}
                <Link href="/privacy" className="underline">
                  سياسة الخصوصية
                </Link>
                .
              </p>
            </div>
            <div>
              <h2 className="text-2xl font-bold">تحتاج مساعدة؟</h2>
              <p className="mt-4 text-[15px] leading-8 text-muted-foreground">
                لو علقت في الربط أو ما عندك حساب إعلانات من الأساس، كلمنا ونساعدك تفتحه.
              </p>
              <a href={SUPPORT_WHATSAPP} className={`${buttonClasses({ variant: 'primary' })} mt-5`} rel="noopener">
                تواصل معنا على واتساب
              </a>
            </div>
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
