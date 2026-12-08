'use client';

import { useRef, useState } from 'react';

const STEPS = {
  claude: [
    'افتح الإعدادات في Claude، وبعدها Connectors',
    'اضغط Add custom connector، سمّه مُضاعِف والصق الرابط',
    'اضغط Connect',
    'اختر حساب إعلاناتك واضغط سماح',
    'افتح محادثة جديدة واسأله عن حسابك',
  ],
  chatgpt: [
    'من إعدادات ChatGPT فعّل Developer mode',
    'من Plugins اضغط + وأنشئ تطبيق باسم مُضاعِف والصق الرابط',
    'اختر حساب إعلاناتك واضغط سماح',
    'من + في المحادثة اختر مُضاعِف واسأله',
  ],
} as const;

type Tab = keyof typeof STEPS;

export function ConnectGuide({ url }: { url: string }) {
  const [tab, setTab] = useState<Tab>('claude');
  const [copied, setCopied] = useState(false);
  const [sound, setSound] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  function toggleSound() {
    const v = videoRef.current;
    if (!v) return;
    const next = !sound;
    v.muted = !next;
    if (next) {
      v.currentTime = 0;
      void v.play();
    }
    setSound(next);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const el = document.createElement('textarea');
      el.value = url;
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      el.remove();
    }
    setCopied(true);
    try {
      window.ttq?.track('ClickButton', { content_name: 'copy_connector_url' });
    } catch {
      // tracking is best-effort
    }
    setTimeout(() => setCopied(false), 2500);
  }

  const src = tab === 'claude' ? '/connector-videos/GuideClaude' : '/connector-videos/GuideGPT';

  return (
    <div className="mt-8 grid items-start gap-8 lg:grid-cols-[1fr_1.05fr]">
      <div>
        <div className="rounded-2xl border-2 border-foreground bg-card p-4 sm:p-5">
          <div className="text-sm font-semibold">١. انسخ رابط الربط</div>
          <code dir="ltr" className="mt-2 block select-all break-all text-[15px] text-muted-foreground">
            {url}
          </code>
          <button
            type="button"
            onClick={copy}
            className="mt-4 flex h-14 w-full items-center justify-center rounded-xl bg-foreground text-lg font-bold text-background transition active:scale-[0.98]"
          >
            {copied ? 'تم النسخ ✓ الحين الصقه في الخطوة ٢' : 'انسخ الرابط'}
          </button>
        </div>

        <div className="mt-6 text-sm font-semibold">٢. سوّ الخطوات في {tab === 'claude' ? 'Claude' : 'ChatGPT'}</div>
        <ol className="mt-3 space-y-3 text-[15px] leading-7">
          {STEPS[tab].map((s, i) => (
            <li key={s} className="flex gap-3">
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#FBBC04] text-sm font-bold text-[#0E1426]">
                {i + 1}
              </span>
              <span>{s}</span>
            </li>
          ))}
        </ol>
        {tab === 'claude' ? (
          <p className="mt-4 text-sm leading-7 text-muted-foreground">
            نصيحة: خلّ أدوات القراءة على «Always allow» عشان ما يستأذنك مع كل قراءة، وخلّ أدوات التنفيذ تطلب موافقتك.
          </p>
        ) : null}
        {tab === 'chatgpt' ? (
          <p className="mt-4 text-sm leading-7 text-muted-foreground">
            وضع المطوّر في ChatGPT متاح للحسابات المدفوعة على الويب، وشكل الإعدادات يتغير عندهم من فترة لفترة.
          </p>
        ) : null}
      </div>

      <div className="order-first lg:order-none">
        <div role="tablist" className="mb-3 grid grid-cols-2 gap-2 rounded-xl bg-muted p-1">
          {(['claude', 'chatgpt'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => {
                setTab(t);
                setSound(false);
              }}
              className={`h-11 rounded-lg text-[15px] font-semibold transition ${tab === t ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}
            >
              {t === 'claude' ? 'Claude' : 'ChatGPT'}
            </button>
          ))}
        </div>

        <div className="relative overflow-hidden rounded-2xl border border-border bg-black">
          <video
            key={src}
            ref={videoRef}
            className="aspect-square w-full"
            src={`${src}.mp4`}
            poster={`${src}.jpg`}
            autoPlay
            muted={!sound}
            loop
            playsInline
            preload="metadata"
            aria-label={tab === 'claude' ? 'فيديو شرح ربط مُضاعِف في Claude' : 'فيديو شرح ربط مُضاعِف في ChatGPT'}
          />
          <button
            type="button"
            onClick={toggleSound}
            className="absolute bottom-3 left-3 rounded-full bg-[#FBBC04] px-4 py-2 text-sm font-bold text-[#0E1426] shadow"
          >
            {sound ? 'كتم الصوت' : '🔊 شغّل الشرح بالصوت'}
          </button>
        </div>
      </div>
    </div>
  );
}
