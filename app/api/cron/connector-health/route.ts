import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { describeError } from '@/lib/supabase/query-errors';
import { hasValidCronAuthorization } from '@/lib/security/cron-auth';
import { finishJobRun, startJobRun } from '@/lib/platform/jobs';
import { sendOpsAlert } from '@/lib/notifications/email';
import { WINDOW_MS, alertMessage, evaluateWindow, shouldSend, type WindowCall } from '@/lib/mcp/health-alert';

export const maxDuration = 60;

/**
 * Every 30 minutes: are platform faults rising in the Claude/ChatGPT connector?
 * Mails OPS_ALERT_EMAIL at most once per 3 hours for the same family of faults.
 * Reads only tool names and error codes from mcp_tool_calls.
 */
async function runRoute(req: NextRequest) {
  if (!hasValidCronAuthorization(req)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let supabase;
  try {
    supabase = createAdminClient();
  } catch (error) {
    return NextResponse.json({ error: 'service_role_missing', message: describeError(error) }, { status: 503 });
  }

  const job = await startJobRun(supabase, 'connector-health');
  if (job.alreadyRunning) return NextResponse.json({ skipped: 'already_running' }, { status: 409 });

  try {
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const { data, error } = await supabase
      .from('mcp_tool_calls')
      .select('tool, ok, error_code')
      .gte('created_at', since)
      .limit(5000);
    if (error) throw error;
    const verdict = evaluateWindow((data ?? []) as WindowCall[]);

    let lastAlert: { at: string; fingerprint: string } | null = null;
    if (verdict.alert) {
      const { data: prev } = await supabase
        .from('job_runs')
        .select('started_at, details')
        .eq('job_name', 'connector-health')
        .eq('details->>alerted', 'true')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (prev) lastAlert = { at: prev.started_at, fingerprint: String(prev.details?.alert_fingerprint ?? '') };
    }

    const send = shouldSend(verdict, lastAlert);
    if (send) {
      await sendOpsAlert({
        subject: 'ارتفاع أعطال تطبيق كلود',
        message: alertMessage(verdict),
        details: { codes: verdict.codes, tools: verdict.tools },
      });
    }

    await finishJobRun({
      supabase,
      job,
      status: 'success',
      processed: verdict.calls,
      details: {
        calls: verdict.calls,
        faults: verdict.faults,
        rate_pct: verdict.ratePct,
        alerted: send,
        alert_fingerprint: verdict.fingerprint,
      },
    });
    return NextResponse.json({ calls: verdict.calls, faults: verdict.faults, ratePct: verdict.ratePct, alerted: send });
  } catch (error) {
    await finishJobRun({ supabase, job, status: 'failed', errors: [error] });
    console.error('connector-health failed', error);
    return NextResponse.json({ error: 'connector_health_failed', message: describeError(error) }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  return runRoute(req);
}

export async function POST(req: NextRequest) {
  return runRoute(req);
}
