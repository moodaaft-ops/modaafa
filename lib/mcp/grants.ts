import { createAdminClient } from '@/lib/supabase/server';
import { normalizeCustomerId } from '@/lib/accounts/selection';

/**
 * The ad accounts a user lets AI apps work on. No saved row means the user
 * connected before choosing existed, so every linked account stays visible
 * until they save a choice. A saved row is the whole truth, even when empty.
 */
export async function loadGrant(userId: string): Promise<Set<string> | null> {
  const { data } = await createAdminClient()
    .from('mcp_connector_grants')
    .select('customer_ids')
    .eq('user_id', userId)
    .maybeSingle();
  if (!data) return null;
  return new Set(((data.customer_ids as string[] | null) ?? []).map((id) => normalizeCustomerId(id)));
}

export async function saveGrant(userId: string, customerIds: string[]) {
  const ids = [...new Set(customerIds.map((id) => normalizeCustomerId(id)).filter(Boolean))];
  const { error } = await createAdminClient()
    .from('mcp_connector_grants')
    .upsert({ user_id: userId, customer_ids: ids, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) throw new Error('grant_save_failed');
  return ids;
}

/** No saved choice keeps everything; a saved choice keeps only what it names. */
export function filterByGrant<T extends { customer_id: string }>(accounts: T[], grant: Set<string> | null): T[] {
  if (!grant) return accounts;
  return accounts.filter((a) => grant.has(normalizeCustomerId(a.customer_id)));
}
