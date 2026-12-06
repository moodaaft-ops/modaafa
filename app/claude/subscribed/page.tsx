import type { Metadata } from 'next';
import { LogoLockup } from '@/lib/ui/logo';

export const metadata: Metadata = { title: 'ارجع لكلود', robots: { index: false, follow: false } };

type Props = { searchParams: Promise<{ canceled?: string }> };

export default async function ClaudeSubscribedPage({ searchParams }: Props) {
  const { canceled } = await searchParams;
  return (
    <main dir="rtl" className="flex min-h-dvh items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
        <LogoLockup height={28} className="mx-auto mb-6" />
        {canceled ? (
          <>
            <h1 className="text-xl font-bold text-foreground">ما اكتمل الاشتراك</h1>
            <p className="mt-3 text-sm leading-7 text-muted-foreground">ما انخصم منك شي. ارجع للمحادثة في كلود واطلب رابط الاشتراك من جديد متى ما بغيت.</p>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-foreground">اشتراكك في مُضاعِف فعّال</h1>
            <p className="mt-3 text-sm leading-7 text-muted-foreground">
              سكّر هالصفحة وارجع للمحادثة في كلود، وقل له «كمّل». التعديلات اللي جهزها لك صارت تقدر تعتمدها.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
