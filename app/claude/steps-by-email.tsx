'use client';

import { useState } from 'react';

type State = 'idle' | 'sending' | 'sent' | 'error';

/**
 * Most people see the ad on their phone while Claude lives on their laptop.
 * This box mails them the link and the steps, and gives the campaign a Lead
 * it can learn from.
 */
export function StepsByEmail() {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<State>('idle');
  const [message, setMessage] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (state === 'sending') return;
    setState('sending');
    try {
      const res = await fetch('/api/claude-leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; eventId?: string } | null;
      if (!res.ok || !body?.ok) {
        setState('error');
        setMessage(body?.error === 'invalid_email' ? 'تأكد من الإيميل' : body?.error === 'too_many_requests' ? 'وصلتك رسالتنا، شيك بريدك' : 'صار خطأ، جرب مرة ثانية');
        return;
      }
      try {
        if (body.eventId) window.ttq?.track('SubmitForm', {}, { event_id: body.eventId });
      } catch {
        // tracking is best-effort
      }
      setState('sent');
    } catch {
      setState('error');
      setMessage('صار خطأ، جرب مرة ثانية');
    }
  }

  if (state === 'sent') {
    return (
      <p className="mt-6 rounded-xl border border-border bg-card px-4 py-3 text-[15px]">
        أرسلنا لك الرابط والخطوات على {email}، افتحها من جهازك اللي عليه Claude
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="mt-6 rounded-xl border border-border bg-card p-4">
      <label htmlFor="steps-email" className="block text-[15px] font-semibold">
        مو على اللابتوب الحين؟ نرسل لك الخطوات على إيميلك
      </label>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <input
          id="steps-email"
          type="email"
          required
          dir="ltr"
          inputMode="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2.5 text-left"
        />
        <button
          type="submit"
          disabled={state === 'sending'}
          className="rounded-lg bg-foreground px-5 py-2.5 font-semibold text-background disabled:opacity-60"
        >
          {state === 'sending' ? 'لحظة' : 'أرسلها لي'}
        </button>
      </div>
      {state === 'error' && <p className="mt-2 text-sm text-red-600">{message}</p>}
    </form>
  );
}
