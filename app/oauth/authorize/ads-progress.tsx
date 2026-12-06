'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Shown on the consent page while the Google Ads connect job links the
 * accounts. Polls the same status endpoint as /onboarding/preparing, then
 * reloads the consent page with ads=checked so the server re-reads accounts.
 */
export function AdsProgress({ doneHref }: { doneHref: string }) {
  const router = useRouter();
  const [slow, setSlow] = useState(false);
  const startedAt = useRef(Date.now());

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await fetch('/api/onboarding/connect-status', { cache: 'no-store' });
        if (res.ok) {
          const payload = (await res.json()) as { phase?: string; error?: string | null };
          if (payload.phase && payload.phase !== 'running') {
            const url = new URL(doneHref, window.location.origin);
            if (payload.phase !== 'done' && payload.error) url.searchParams.set('ads_error', String(payload.error).slice(0, 40));
            if (!cancelled) router.replace(`${url.pathname}${url.search}`);
            return;
          }
        }
      } catch {
        // keep polling
      }
      if (Date.now() - startedAt.current > 45_000) setSlow(true);
      if (Date.now() - startedAt.current > 300_000) {
        if (!cancelled) router.replace(doneHref);
        return;
      }
      if (!cancelled) timer = setTimeout(poll, 2000);
    };
    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [doneHref, router]);

  return (
    <div className="mt-5 rounded-lg border border-border bg-surface p-4 text-sm leading-7">
      <p className="font-semibold text-foreground">جاري ربط حساب قوقل أدس</p>
      <p className="text-muted-foreground">نقرأ حساباتك وأسماءها، وغالباً ما ياخذ أكثر من دقيقة. خلّ الصفحة مفتوحة.</p>
      {slow ? <p className="mt-2 text-muted-foreground">لسا شغالين عليه، الحسابات الكبيرة تاخذ وقت أطول شوي.</p> : null}
    </div>
  );
}
