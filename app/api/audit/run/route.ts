import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient, createServerClient } from '@/lib/supabase/server';
import { executeAudit, type AuditExecutionOutcome, type AuditProgressReporter } from '@/lib/audit/execute';
import { type AuditStreamEvent } from '@/lib/audit/progress';
import {
  getLinkedGoogleAdsAccount,
  normalizeCustomerId,
  SELECTED_ADS_ACCOUNT_COOKIE,
} from '@/lib/accounts/selection';
import { featureAccessMessage } from '@/lib/billing/entitlements';
import { claimTrialAccountIfTrialing } from '@/lib/billing/trial-account-claim';
import {
  auditAccessMessage,
  auditAccessStatus,
  completeAuditAccess,
  releaseAuditAccess,
  reserveAuditAccess,
} from '@/lib/billing/free-audit';
import { checkRateLimit, rateLimitHeaders } from '@/lib/security/rate-limit';
import { isSameOriginRequest } from '@/lib/security/origin';

/**
 * POST /api/audit/run
 * Body: { customerId: string }
 *
 * Runs a full audit on the given Google Ads customer:
 * 1. Refresh campaign cache when Google Ads credentials are available
 * 2. Run a deterministic audit over the cached account data
 * 3. Persist the audit, recommendations, and a lightweight report row
 */
export const maxDuration = 300;

export async function POST(req: NextRequest) {

  // Defence in depth against cross-site POSTs; see lib/security/origin.ts.
  if (!isSameOriginRequest(req)) {
    return NextResponse.redirect(new URL('/audit?error=invalid_origin', req.url), 303);
  }
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  try {
    const rateLimit = await checkRateLimit({ req, scope: 'audit', limit: 6, windowSeconds: 3600, identifier: user.id });
    if (!rateLimit.allowed) {
      return NextResponse.json({ error: 'too_many_requests' }, { status: 429, headers: rateLimitHeaders(rateLimit) });
    }
  } catch {
    return NextResponse.json({ error: 'security_service_unavailable' }, { status: 503 });
  }

  const isForm = req.headers.get('content-type')?.includes('application/x-www-form-urlencoded');
  const payload = isForm ? Object.fromEntries((await req.formData()).entries()) : await safeJson(req);
  const requestedCustomerId = normalizeCustomerId(String(payload.customerId ?? payload.customer_id ?? ''));
  const selectedCustomerId = normalizeCustomerId(req.cookies.get(SELECTED_ADS_ACCOUNT_COOKIE)?.value ?? '');
  const customerId = requestedCustomerId || selectedCustomerId;

  const { account, error: accountErr } = await getLinkedGoogleAdsAccount({
    supabase,
    userId: user.id,
    customerId,
    select: 'id, customer_id, customer_name, currency_code, refresh_token_encrypted, manager_id',
  });

  if (accountErr || !account) {
    if (isForm) {
      return NextResponse.redirect(new URL('/audit?error=account_not_found', req.url), 303);
    }
    return NextResponse.json({ error: 'account_not_found' }, { status: 404 });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch {
    return NextResponse.json({ error: 'service_unavailable' }, { status: 503 });
  }

  // Auditing only reads Google Ads and writes our own tables, so it never needs
  // a subscription: each Google Ads account gets two free audits (first run +
  // one retry), after that a plan allowance. Applying changes is gated elsewhere.
  const usage = await reserveAuditAccess({
    supabase,
    userId: user.id,
    userEmail: user.email,
    accountId: account.id,
    customerId: account.customer_id,
  });
  if (!usage.ok) {
    if (isForm) {
      return NextResponse.redirect(new URL(`/audit?error=${usage.reason}`, req.url), 303);
    }
    return NextResponse.json(
      {
        error: usage.reason,
        message: auditAccessMessage(usage.reason) ?? featureAccessMessage(usage.reason),
        resets_at: usage.resetsAt,
      },
      { status: auditAccessStatus(usage.reason) }
    );
  }

  // An audit run by a user who is on a Stripe trial is the trial using this
  // account: record it in trial_customer_ledger so another user cannot take a
  // second trial on it. Best effort, never fails or delays the audit meaningfully.
  await claimTrialAccountIfTrialing({
    admin,
    userId: user.id,
    customerId: account.customer_id,
    source: 'audit_during_trial',
  });

  const execute = async (onProgress: AuditProgressReporter = () => undefined) => {
    const outcome = await executeAudit({
      supabase,
      admin,
      userId: user.id,
      account,
      onProgress,
    });
    await completeAuditAccess({ admin, userId: user.id, accountId: account.id, access: usage });
    return outcome;
  };

  if (req.headers.get('accept')?.includes('application/x-ndjson')) {
    return withSelectedAccountCookie(createAuditProgressResponse({
      execute,
      onFailure: async (err) => {
        await releaseAuditAccess(user.id, usage);
        console.error('Audit failed', err);
      },
    }), account.customer_id);
  }

  try {
    const outcome = await execute();
    if (isForm) {
      return withSelectedAccountCookie(
        NextResponse.redirect(new URL(`/audit?ran=1&audit=${outcome.auditId}`, req.url), 303),
        account.customer_id
      );
    }

    return withSelectedAccountCookie(NextResponse.json({
      success: true,
      audit_id: outcome.auditId,
      health_score: outcome.healthScore,
      findings_count: outcome.findingsCount,
      duration_ms: outcome.durationMs,
      sync_error: outcome.syncError,
      usage: {
        source: usage.source,
        remaining: usage.remaining,
        resets_at: usage.source === 'subscription' ? usage.resetsAt : null,
      },
    }), account.customer_id);
  } catch (err) {
    await releaseAuditAccess(user.id, usage);
    console.error('Audit failed', err);
    if (isForm) {
      return NextResponse.redirect(new URL('/audit?error=audit_failed', req.url), 303);
    }
    return NextResponse.json({ error: 'audit_failed' }, { status: 500 });
  }
}

function createAuditProgressResponse({
  execute,
  onFailure,
}: {
  execute: (onProgress: AuditProgressReporter) => Promise<AuditExecutionOutcome>;
  onFailure: (error: unknown) => Promise<void>;
}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: AuditStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Keep the audit running when the browser disconnects; persistence is
          // more important than another progress frame.
        }
      };

      void (async () => {
        try {
          const outcome = await execute(send);
          send({
            type: 'complete',
            percent: 100,
            message: 'اكتمل الفحص وحُفظت النتيجة',
            redirect: `/audit?ran=1&audit=${outcome.auditId}`,
          });
        } catch (error) {
          await onFailure(error);
          send({
            type: 'error',
            code: 'audit_failed',
            message: 'تعذر إكمال الفحص الآن. لم ننفذ أي تعديل على حساب إعلانات Google.',
          });
        } finally {
          try {
            controller.close();
          } catch {
            // The browser may have closed the stream already.
          }
        }
      })();
    },
  });

  return new NextResponse(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

async function safeJson(req: NextRequest) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}


function withSelectedAccountCookie(res: NextResponse, customerId: string) {
  res.cookies.set(SELECTED_ADS_ACCOUNT_COOKIE, normalizeCustomerId(customerId), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 60 * 60 * 24 * 90,
    path: '/',
  });
  return res;
}
