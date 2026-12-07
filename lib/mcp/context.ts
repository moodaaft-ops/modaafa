import { createAdminClient } from '@/lib/supabase/server';
import { decrypt } from '@/lib/crypto';
import { getConfiguredGoogleAdsManagerIds, getCustomer } from '@/lib/google-ads/client';
import { getUserBusinessWithClient, normalizeCustomerId } from '@/lib/accounts/selection';
import { getSubscriptionAccess } from '@/lib/billing/entitlements';
import { hasProductAccess } from '@/lib/billing/access-gate';
import { filterByGrant, loadGrant } from './grants';
import { EvidenceRegistry } from '@/lib/jarvis/evidence';
import type { EvidenceRow, ToolContext } from '@/lib/jarvis/tools';

/**
 * Per-call context for the Claude connector. Everything is scoped by the
 * user id from the OAuth token, read with the service role and filtered
 * explicitly by user, the same way getLinkedGoogleAdsAccount scopes.
 */

export type McpAccount = {
  id: string;
  customer_id: string;
  customer_name: string | null;
  manager_id: string | null;
  currency_code: string | null;
  refresh_token_encrypted: string;
  write_access: string | null;
};

export type McpBusiness = { id: string; name: string | null; sector: string | null; selected_google_ads_customer_id: string | null };

const ACCOUNT_SELECT = 'id, customer_id, customer_name, manager_id, currency_code, refresh_token_encrypted, write_access, status, is_manager, linked_at';

export class McpUserError extends Error {
  constructor(
    readonly code: string,
    readonly messageAr: string
  ) {
    super(code);
  }
}

export async function loadBusiness(userId: string): Promise<McpBusiness | null> {
  const admin = createAdminClient();
  const business = await getUserBusinessWithClient(admin, userId);
  return (business as McpBusiness | null) ?? null;
}

export async function listAccounts(userId: string, opts: { ignoreGrant?: boolean } = {}) {
  const business = await loadBusiness(userId);
  if (!business) return { business: null, accounts: [] as McpAccount[], selected: null as McpAccount | null };
  const managers = new Set(getConfiguredGoogleAdsManagerIds().map((id) => normalizeCustomerId(id)));
  const { data } = await createAdminClient()
    .from('google_ads_accounts')
    .select(ACCOUNT_SELECT)
    .eq('business_id', business.id)
    .eq('status', 'active')
    .not('is_manager', 'is', true)
    .order('linked_at', { ascending: false })
    .limit(200);
  const grant = opts.ignoreGrant ? null : await loadGrant(userId);
  const accounts = filterByGrant(
    ((data ?? []) as Array<McpAccount & { is_manager?: boolean }>).filter((row) => !managers.has(normalizeCustomerId(row.customer_id))),
    grant
  );
  const wanted = normalizeCustomerId(business.selected_google_ads_customer_id ?? '');
  const selected = accounts.find((a) => normalizeCustomerId(a.customer_id) === wanted) ?? accounts[0] ?? null;
  return { business, accounts, selected };
}

export async function selectAccount(userId: string, customerId: string) {
  const id = normalizeCustomerId(customerId);
  const { business, accounts } = await listAccounts(userId);
  const match = accounts.find((a) => normalizeCustomerId(a.customer_id) === id);
  if (!business || !match) throw new McpUserError('account_not_found', 'هذا الحساب مو مربوط بحسابك في مُضاعِف.');
  await createAdminClient()
    .from('businesses')
    .update({ selected_google_ads_customer_id: id })
    .eq('id', business.id)
    .eq('user_id', userId);
  return match;
}

/** The account a tool works on: the one named in the call, else the selected one. */
export async function resolveAccount(userId: string, customerId?: unknown) {
  const { business, accounts, selected } = await listAccounts(userId);
  if (accounts.length === 0) {
    throw new McpUserError(
      'no_account',
      'ما فيه حساب إعلانات مسموح لهذا التطبيق. افتح ai.modaafa.com/settings واختار الحسابات اللي تبيه يشتغل عليها، وبعدها ارجع هنا.'
    );
  }
  let account = selected;
  if (typeof customerId === 'string' && customerId.trim()) {
    const id = normalizeCustomerId(customerId);
    account = accounts.find((a) => normalizeCustomerId(a.customer_id) === id) ?? null;
    if (!account) throw new McpUserError('account_not_found', 'هذا الحساب مو مربوط بحسابك في مُضاعِف. شوف list_accounts.');
  }
  return { business, account: account!, accounts };
}

export function customerFor(account: McpAccount) {
  return getCustomer(account.customer_id, decrypt(account.refresh_token_encrypted), account.manager_id ?? undefined);
}

export function toolContextFor(account: McpAccount, business: McpBusiness | null, ownerEmail: string | null, now = new Date()): ToolContext {
  return {
    customer: customerFor(account),
    accountId: account.id,
    customerId: normalizeCustomerId(account.customer_id),
    currencyCode: account.currency_code || 'SAR',
    business: business ? { name: business.name ?? null, sector: business.sector ?? null } : null,
    ownerEmail,
    now,
  };
}

export async function subscriptionFor(userId: string, email: string | null) {
  const access = await getSubscriptionAccess(createAdminClient(), userId, email ?? undefined);
  return { access, paid: hasProductAccess(access) };
}

// ---------------------------------------------------------------------------
// Evidence kept between tool calls
// ---------------------------------------------------------------------------

/** Evidence older than this is dropped: refs then point at fresh reads only. */
export const EVIDENCE_IDLE_MS = 3 * 60 * 60 * 1000;
/** More batches than this and the next read starts a fresh set of refs. */
export const MAX_EVIDENCE_BATCHES = 40;

type StoredEvidence = { batches: EvidenceRow[][]; updatedAt: number };

async function readStoredEvidence(userId: string, accountId: string): Promise<StoredEvidence> {
  const { data } = await createAdminClient()
    .from('mcp_evidence')
    .select('batches, updated_at')
    .eq('user_id', userId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (!data) return { batches: [], updatedAt: 0 };
  const updatedAt = new Date(data.updated_at).getTime();
  if (Date.now() - updatedAt > EVIDENCE_IDLE_MS) return { batches: [], updatedAt: 0 };
  return { batches: Array.isArray(data.batches) ? (data.batches as EvidenceRow[][]) : [], updatedAt };
}

/**
 * Rebuilds the registry by replaying every stored batch in order. The
 * registry numbers refs per kind in insertion order, so a replay gives every
 * row the same ref it was shown to Claude with.
 */
export function replayRegistry(batches: EvidenceRow[][]) {
  const registry = new EvidenceRegistry();
  for (const batch of batches) registry.add({}, batch);
  return registry;
}

export async function loadEvidence(userId: string, accountId: string) {
  const stored = await readStoredEvidence(userId, accountId);
  return { batches: stored.batches, registry: replayRegistry(stored.batches) };
}

export async function appendEvidence(userId: string, accountId: string, batches: EvidenceRow[][], rows: EvidenceRow[]) {
  const next = [...batches, rows];
  await createAdminClient()
    .from('mcp_evidence')
    .upsert({ user_id: userId, account_id: accountId, batches: next, updated_at: new Date().toISOString() });
}
