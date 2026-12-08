/**
 * The "send me the steps" email from /claude. Plain and short: the connector
 * link, the steps for Claude and ChatGPT, and a way to reach Ayman.
 */
export const CONNECTOR_URL = 'https://ai.modaafa.com/api/mcp';
const PAGE_URL = 'https://ai.modaafa.com/claude';
const WHATSAPP_URL = 'https://wa.me/966541004029';

const CLAUDE_STEPS = [
  'افتح الإعدادات في Claude، وبعدها Connectors',
  'اضغط Add custom connector، سمّه مُضاعِف والصق الرابط',
  'اضغط Connect، واختر حساب إعلاناتك واضغط سماح',
  'افتح محادثة جديدة واسأله عن حسابك',
];

const GPT_STEPS = [
  'من إعدادات ChatGPT فعّل Developer mode',
  'من Plugins اضغط + وأنشئ تطبيق باسم مُضاعِف والصق الرابط',
  'اختر حساب إعلاناتك واضغط سماح',
  'من + في المحادثة اختر مُضاعِف واسأله',
];

const list = (steps: string[]) =>
  `<ol style="padding-right:20px;margin:8px 0 20px">${steps.map((s) => `<li style="margin:6px 0">${s}</li>`).join('')}</ol>`;

export function buildStepsEmail() {
  const subject = 'خطوات ربط مُضاعِف مع Claude';
  const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:16px;line-height:1.8;color:#1f1f1f">
<p>هلا، هذي الخطوات اللي طلبتها.</p>
<p style="margin:0">رابط الربط:</p>
<p style="background:#f4f1ea;border-radius:8px;padding:10px 14px;font-family:monospace;direction:ltr;text-align:left">${CONNECTOR_URL}</p>
<p style="margin:16px 0 0"><b>في Claude</b></p>
${list(CLAUDE_STEPS)}
<p style="margin:0"><b>في ChatGPT</b> (الخطط المدفوعة من الويب)</p>
${list(GPT_STEPS)}
<p>فيديو الشرح موجود هنا: <a href="${PAGE_URL}">${PAGE_URL}</a></p>
<p>لو علقت في أي خطوة كلمني على الواتساب مباشرة: <a href="${WHATSAPP_URL}">${WHATSAPP_URL}</a></p>
<p>أيمن، مُضاعفة</p>
</div>`;
  const text = [
    'هلا، هذي الخطوات اللي طلبتها.',
    `رابط الربط: ${CONNECTOR_URL}`,
    'في Claude:',
    ...CLAUDE_STEPS.map((s, i) => `${i + 1}. ${s}`),
    'في ChatGPT:',
    ...GPT_STEPS.map((s, i) => `${i + 1}. ${s}`),
    `فيديو الشرح: ${PAGE_URL}`,
    `واتساب: ${WHATSAPP_URL}`,
  ].join('\n');
  return { subject, html, text };
}
