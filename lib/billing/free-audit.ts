import { createAdminClient } from '@/lib/supabase/server';
import {
  consumeFeatureUsage,
  getSubscriptionAccess,
  refundFeatureUsage,
} from '@/lib/billing/entitlements';

/**
 * Distinct Google Ads accounts one user may spend free audits on
 * (db/migrations/20261013_trial_abuse_guards.sql, `consume_free_audit`).
 */
export const FREE_AUDIT_ACCOUNTS_PER_USER = 3;

/**
 * Free audits per Google Ads account: the first full audit plus one retry.
 * The allowance belongs to the Google customer id (see
 * db/migrations/20261009_free_audit_quota.sql), so unlinking and relinking the
 * account or deleting its row never resets it.
 */
export const FREE_AUDITS_PER_ACCOUNT = 2;

export type AuditAccessFailure =
  | 'free_audits_exhausted'
  | 'free_accounts_exhausted'
  | 'audit_in_progress'
  | 'quota_exceeded'
  | 'subscription_required'
  | 'account_suspended'
  | 'usage_storage_unavailable';

export type AuditAccess =
  | {
      ok: true;
      source: 'subscription';
      remaining: number;
      resetsAt: string;
      usageEventId: string;
    }
  | {
      ok: true;
      source: 'free';
      limit: number;
      used: number;
      remaining: number;
      freeEventId: string;
    }
  | { ok: false; reason: AuditAccessFailure; resetsAt?: string };

export function auditAccessStatus(reason?: string) {
  if (reason === 'account_suspended') return 403;
  if (
    reason === 'free_audits_exhausted' ||
    reason === 'free_accounts_exhausted' ||
    reason === 'subscription_required'
  ) {
    return 402;
  }
  if (reason === 'audit_in_progress') return 409;
  if (reason === 'quota_exceeded') return 429;
  return 503;
}

export function auditAccessMessage(reason?: string) {
  if (reason === 'free_audits_exhausted') {
    return 'استخدمت الفحصين المجانيين لهذا الحساب الإعلاني. تقاريرك وتوصياتك السابقة تبقى مفتوحة للقراءة، والاشتراك يلزم فقط لفحص جديد أو لتنفيذ التوصيات.';
  }
  if (reason === 'free_accounts_exhausted') {
    return 'استخدمت الفحص المجاني على 3 حسابات إعلانية. الفحص لحسابات أكثر يحتاج اشتراك.';
  }
  if (reason === 'audit_in_progress') {
    return 'فيه فحص شغّال لهذا الحساب الآن. انتظر يخلص وبعدها تقدر تتابع.';
  }
  return null;
}

export type FreeAuditStatus = {
  limit: number;
  /** Completed audits only. Abandoned or expired reservations never count. */
  used: number;
  remaining: number;
  /** A reservation with a live lease: an audit is running right now. Separate from `used`. */
  inProgress: boolean;
};

/** Same rules as consume_free_audit: only `completed` counts, a lapsed lease is abandoned. */
export function summarizeFreeAuditLedger(
  rows: { status: string; lease_expires_at?: string | null }[],
  now: number = Date.now()
): FreeAuditStatus {
  const completed = rows.filter((r) => r.status === 'completed').length;
  const inProgress = rows.some(
    (r) => r.status === 'reserved' && r.lease_expires_at != null && Date.parse(r.lease_expires_at) > now
  );
  const used = Math.min(completed, FREE_AUDITS_PER_ACCOUNT);
  return { limit: FREE_AUDITS_PER_ACCOUNT, used, remaining: FREE_AUDITS_PER_ACCOUNT - used, inProgress };
}

export type FreeAuditView = 'unknown' | 'exhausted' | 'in_progress' | 'available';

/**
 * What the audit page shows. `unknown` (the ledger could not be read) must never
 * be presented as exhausted: the button stays usable and the server decides.
 */
export function freeAuditView(status: FreeAuditStatus | null): FreeAuditView {
  if (!status) return 'unknown';
  if (status.remaining <= 0) return 'exhausted';
  return status.inProgress ? 'in_progress' : 'available';
}

/** Read-only view of the allowance, for the UI and for tasks 02 and 05. Null when the ledger cannot be read. */
export async function getFreeAuditStatus(customerId: string, admin: any = createAdminClient()): Promise<FreeAuditStatus | null> {
  const { data, error } = await admin
    .from('free_audit_ledger')
    .select('status, lease_expires_at')
    .eq('customer_id', customerId)
    .in('status', ['completed', 'reserved']);
  if (error || !Array.isArray(data)) return null;
  return summarizeFreeAuditLedger(data);
}

type Deps = {
  getSubscriptionAccess: typeof getSubscriptionAccess;
  consumeFeatureUsage: typeof consumeFeatureUsage;
};

const defaultDeps: Deps = { getSubscriptionAccess, consumeFeatureUsage };

/**
 * Decide whether this user may start an audit now and reserve what it costs.
 * Subscribers use their plan allowance; everyone else uses the free per-account
 * allowance. Reading and analysing never needs a subscription; applying
 * recommendations does and is gated separately.
 */
export async function reserveAuditAccess({
  supabase,
  userId,
  userEmail,
  accountId,
  customerId,
  deps = defaultDeps,
}: {
  supabase: any;
  userId: string;
  userEmail: string | null | undefined;
  accountId: string;
  customerId: string;
  deps?: Deps;
}): Promise<AuditAccess> {
  let subscription;
  try {
    subscription = await deps.getSubscriptionAccess(supabase, userId, userEmail);
  } catch (error) {
    console.error('Failed to read subscription for audit access', error);
    return { ok: false, reason: 'usage_storage_unavailable' };
  }

  // A suspended account gets neither its plan allowance nor the free audits.
  if (subscription.suspended) return { ok: false, reason: 'account_suspended' };

  if (subscription.active && subscription.plan) {
    const usage = await deps.consumeFeatureUsage({
      supabase,
      userId,
      userEmail,
      feature: 'audit',
      accountId,
      metadata: { customer_id: customerId },
    });
    if (!usage.ok) return { ok: false, reason: usage.reason, resetsAt: usage.resetsAt };
    return {
      ok: true,
      source: 'subscription',
      remaining: usage.remaining,
      resetsAt: usage.resetsAt,
      usageEventId: usage.usageEventId,
    };
  }

  // The database derives the customer id from an account this user owns and
  // enforces the limit (2) and the lease itself; the client sends nothing else.
  const { data, error } = await supabase.rpc('consume_free_audit', {
    p_account_id: accountId,
  });
  if (error) {
    console.error('Failed to reserve a free audit', error);
    return { ok: false, reason: 'usage_storage_unavailable' };
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.allowed || !row?.event_id) {
    return { ok: false, reason: freeAuditRefusalReason(row?.reason) };
  }
  const used = Number(row.used ?? 1);
  return {
    ok: true,
    source: 'free',
    limit: FREE_AUDITS_PER_ACCOUNT,
    used,
    remaining: Math.max(0, FREE_AUDITS_PER_ACCOUNT - used),
    freeEventId: String(row.event_id),
  };
}

/** The RPC's refusal reason as an AuditAccessFailure; anything unknown reads as exhausted. */
function freeAuditRefusalReason(reason: unknown): AuditAccessFailure {
  if (reason === 'audit_in_progress') return 'audit_in_progress';
  if (reason === 'free_accounts_exhausted') return 'free_accounts_exhausted';
  return 'free_audits_exhausted';
}

export type CompleteResult = 'completed' | 'already_completed' | 'expired' | 'not_found' | 'error' | 'noop';

const COMPLETE_RETRY_DELAYS_MS = [250, 750];

/**
 * Only errors that can plausibly clear on their own are retried: a thrown
 * network/runtime error, HTTP 429 or 5xx, and the Postgres classes for
 * connection trouble (08), resource limits (53), operator intervention such as
 * a statement timeout (57), and serialization failures or deadlocks (40001,
 * 40P01). Anything else is permanent for this request: a missing grant (42501),
 * a missing function (42883, PGRST202), bad arguments, a constraint failure.
 * Retrying those only delays the response and repeats the same failure.
 */
export function isTransientRpcError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true; // thrown non-object: treat as runtime failure
  const e = error as { code?: unknown; status?: unknown; message?: unknown };
  const status = Number(e.status);
  if (Number.isFinite(status) && status > 0) return status === 429 || status >= 500;
  const code = typeof e.code === 'string' ? e.code : '';
  if (code) return /^(08|53|57)/.test(code) || code === '40001' || code === '40P01';
  return /timeout|timed out|fetch failed|network|econn|socket|temporar/i.test(String(e.message ?? ''));
}

/**
 * The audit finished and its report is saved: keep the reservation counted.
 * Server-only: the RPC is granted to service_role alone, so this runs on the
 * admin client and names the event, the user and the account; SQL requires all
 * three to match the ledger row. The customer's own session can never complete
 * a reservation early. A failure here never fails the request; it is returned
 * (and logged) instead of thrown.
 *
 * A transient storage error is retried (3 attempts in total, see
 * isTransientRpcError) because a lost completion has a real cost: the
 * reservation lapses after its lease, stops counting, and the saved report
 * would not be charged against the two free audits. Permanent errors and the
 * final SQL answers 'expired' and 'not_found' are returned on the first
 * attempt. If every attempt errors the result is 'error' and the caller logs it.
 */
export async function completeAuditAccess({
  admin,
  userId,
  accountId,
  access,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  admin: any;
  userId: string;
  accountId: string;
  access: AuditAccess;
  sleep?: (ms: number) => Promise<void>;
}): Promise<CompleteResult> {
  if (!access.ok || access.source !== 'free') return 'noop';
  let outcome: { result: CompleteResult; retryable: boolean } = { result: 'error', retryable: false };
  for (let attempt = 0; attempt <= COMPLETE_RETRY_DELAYS_MS.length; attempt++) {
    outcome = await completeOnce(admin, userId, accountId, access.freeEventId);
    if (outcome.result !== 'error' || !outcome.retryable) return outcome.result;
    const delay = COMPLETE_RETRY_DELAYS_MS[attempt];
    if (delay !== undefined) await sleep(delay);
  }
  return outcome.result;
}

async function completeOnce(
  admin: any,
  userId: string,
  accountId: string,
  eventId: string
): Promise<{ result: CompleteResult; retryable: boolean }> {
  try {
    const { data, error } = await admin.rpc('complete_free_audit', {
      p_event_id: eventId,
      p_user_id: userId,
      p_account_id: accountId,
    });
    if (error) {
      console.error('Failed to complete free audit reservation', error);
      return { result: 'error', retryable: isTransientRpcError(error) };
    }
    const result = String(data ?? '');
    if (result === 'expired') console.error('Free audit lease expired before completion', eventId);
    if ((['completed', 'already_completed', 'expired', 'not_found'] as const).includes(result as any)) {
      return { result: result as CompleteResult, retryable: false };
    }
    // An answer SQL does not define is a contract break, not a blip.
    return { result: 'error', retryable: false };
  } catch (error) {
    console.error('Failed to complete free audit reservation', error);
    return { result: 'error', retryable: true };
  }
}

/** The audit failed on our side: give the allowance back. */
export async function releaseAuditAccess(userId: string, access: AuditAccess) {
  if (!access.ok) return false;
  if (access.source === 'subscription') {
    return refundFeatureUsage({ userId, usageEventId: access.usageEventId });
  }
  try {
    const { data, error } = await createAdminClient().rpc('refund_free_audit', {
      p_event_id: access.freeEventId,
    });
    if (error) {
      console.error('Failed to refund free audit', error);
      return false;
    }
    return data === true;
  } catch (error) {
    console.error('Failed to create the free audit refund client', error);
    return false;
  }
}
