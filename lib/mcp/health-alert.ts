import { NON_FAULT_CODES } from './dashboard';

/**
 * Instant alert for the Claude/ChatGPT connector. Looks at the last 30 minutes
 * of mcp_tool_calls and decides whether platform faults are rising.
 *
 * Only server-side faults count (internal_error, execution_failed and any code
 * we do not know as a customer-caused one). A customer without a subscription,
 * a wrong id or a stale recommendation is not an outage and never alerts.
 *
 * Fires when faults >= MIN_FAULTS and faults / calls >= MIN_RATE. Both numbers
 * are deliberately modest for a launch with a handful of customers and are the
 * two knobs to tune once there is real traffic.
 */
export const WINDOW_MS = 30 * 60 * 1000;
export const MIN_FAULTS = 5;
export const MIN_RATE = 0.2;
const REALERT_MS = 3 * 60 * 60 * 1000;

export type WindowCall = { tool: string; ok: boolean; error_code: string | null };

export type HealthVerdict = {
  alert: boolean;
  calls: number;
  faults: number;
  ratePct: number;
  codes: Record<string, number>;
  tools: Record<string, number>;
  fingerprint: string;
};

export function evaluateWindow(calls: readonly WindowCall[]): HealthVerdict {
  const faultsList = calls.filter((c) => !c.ok && !NON_FAULT_CODES.has(c.error_code ?? 'unknown'));
  const codes: Record<string, number> = {};
  const tools: Record<string, number> = {};
  for (const c of faultsList) {
    const code = c.error_code ?? 'unknown';
    codes[code] = (codes[code] ?? 0) + 1;
    tools[c.tool] = (tools[c.tool] ?? 0) + 1;
  }
  const rate = calls.length ? faultsList.length / calls.length : 0;
  return {
    alert: faultsList.length >= MIN_FAULTS && rate >= MIN_RATE,
    calls: calls.length,
    faults: faultsList.length,
    ratePct: Math.round(rate * 100),
    codes,
    tools,
    fingerprint: Object.keys(codes).sort().join('|'),
  };
}

/** Same fault family already mailed in the last 3 hours: stay quiet. */
export function shouldSend(verdict: HealthVerdict, lastAlert: { at: string; fingerprint: string } | null, now = Date.now()) {
  if (!verdict.alert) return false;
  if (!lastAlert) return true;
  const recent = now - new Date(lastAlert.at).getTime() < REALERT_MS;
  return !(recent && lastAlert.fingerprint === verdict.fingerprint);
}

export function alertMessage(v: HealthVerdict) {
  const codes = Object.entries(v.codes).map(([k, n]) => `${k} ×${n}`).join('، ');
  const tools = Object.entries(v.tools).map(([k, n]) => `${k} ×${n}`).join('، ');
  return [
    `ارتفعت أعطال تطبيق كلود: ${v.faults} عطل من ${v.calls} طلب (${v.ratePct}%) في آخر 30 دقيقة.`,
    `الأخطاء: ${codes}`,
    `الأدوات: ${tools}`,
    'التفاصيل في /operations/connector. أخطاء العميل مثل الاشتراك أو رقم الحساب الغلط ما تنحسب.',
  ].join('\n');
}
