import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { isSameOriginRequest } from '@/lib/security/origin';
import { checkRateLimit, rateLimitHeaders, resolveClientIp } from '@/lib/security/rate-limit';
import { ATTRIBUTION_COOKIE, parseAttributionCookie } from '@/lib/registration/attribution';
import { normalizeEmail } from '@/lib/registration/validate';
import { sendServerEvent } from '@/lib/analytics/tiktok-events-api';
import { buildTikTokEventId } from '@/lib/analytics/tiktok';
import { sendEmail } from '@/lib/notifications/email';
import { buildStepsEmail } from '@/lib/claude-leads/steps-email';

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const str = (v: string | null | undefined) => (v && v.trim() ? v.trim().slice(0, 500) : null);

/**
 * POST /api/claude-leads: the "send me the steps" box on /claude.
 *
 * Stores the email with the TikTok click id and cookie of THIS browser, emails
 * the steps, and reports a Lead to TikTok (no email sent to TikTok). The row is
 * what later ties a subscription made in the Claude app back to the ad: the
 * trial event looks the subscriber's email up here (tiktok-trial-event.ts).
 *
 * Returns the Lead event id so the browser pixel reports the same event and
 * TikTok keeps one.
 */
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) return NextResponse.json({ ok: false, error: 'invalid_origin' }, { status: 403 });

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'bad_request' }, { status: 400 });
  }
  const email = normalizeEmail(body.email);
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return NextResponse.json({ ok: false, error: 'invalid_email' }, { status: 400 });
  }

  try {
    const byIp = await checkRateLimit({ req, scope: 'claude_lead_ip', limit: 10, windowSeconds: 600 });
    const byEmail = await checkRateLimit({ req, scope: 'claude_lead_email', limit: 2, windowSeconds: 3600, identifier: email });
    const blocked = !byIp.allowed ? byIp : !byEmail.allowed ? byEmail : null;
    if (blocked) {
      return NextResponse.json({ ok: false, error: 'too_many_requests' }, { status: 429, headers: rateLimitHeaders(blocked) });
    }
  } catch {
    return NextResponse.json({ ok: false, error: 'unavailable' }, { status: 503 });
  }

  const attribution = parseAttributionCookie(req.cookies.get(ATTRIBUTION_COOKIE)?.value);
  const ttclid = str(attribution.ttclid);
  const ttp = str(req.cookies.get('_ttp')?.value);
  const ip = str(resolveClientIp(req));
  const userAgent = str(req.headers.get('user-agent'));

  let leadId: string;
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('claude_connector_leads')
      .insert({ email, ttclid, ttp, ip, user_agent: userAgent, attribution })
      .select('id')
      .single();
    if (error || !data) throw error ?? new Error('no row');
    leadId = data.id as string;
  } catch {
    return NextResponse.json({ ok: false, error: 'save_failed' }, { status: 500 });
  }

  const steps = buildStepsEmail();
  await Promise.allSettled([
    sendEmail({ to: email, subject: steps.subject, html: steps.html, text: steps.text, idempotencyKey: `claude-steps-${leadId}` }),
    sendServerEvent('SubmitForm', {
      userId: leadId,
      ttclid,
      ttp,
      ip,
      userAgent,
      url: new URL('/claude', req.nextUrl.origin).toString(),
    }),
  ]);

  return NextResponse.json({ ok: true, eventId: buildTikTokEventId('SubmitForm', leadId) });
}
