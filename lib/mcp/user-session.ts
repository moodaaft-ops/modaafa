import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/server';

/**
 * A Supabase client signed in AS the connector's user.
 *
 * Two billing functions (consume_feature_usage, consume_free_audit) check
 * auth.uid() = p_user_id, and the approval handler reads recommendations
 * through RLS. A Claude tool call carries our own OAuth token, not a Supabase
 * session, so the server opens a separate Supabase session for the user:
 * a magic link is generated with the service role (nothing is emailed) and
 * verified on the spot. The browser session is not touched.
 *
 * Sessions are kept in memory per server instance until shortly before they
 * expire, so a burst of tool calls opens one session, not one per call.
 */

type Cached = { client: SupabaseClient; email: string | null; expiresAt: number };
const cache = new Map<string, Cached>();
const SAFETY_MS = 2 * 60 * 1000;

export type UserScopedClient = { client: SupabaseClient; email: string | null };

export async function getUserScopedClient(userId: string): Promise<UserScopedClient> {
  const hit = cache.get(userId);
  if (hit && hit.expiresAt - SAFETY_MS > Date.now()) return { client: hit.client, email: hit.email };

  const admin = createAdminClient();
  const { data: userData, error: userError } = await admin.auth.admin.getUserById(userId);
  const email = userData?.user?.email ?? null;
  if (userError || !email) throw new Error('user_session_unavailable');

  const { data: link, error: linkError } = await admin.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = link?.properties?.hashed_token;
  if (linkError || !tokenHash) throw new Error('user_session_unavailable');

  const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data: verified, error: verifyError } = await client.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (verifyError || !verified.session || verified.user?.id !== userId) throw new Error('user_session_unavailable');

  const expiresAt = (verified.session.expires_at ?? Math.floor(Date.now() / 1000) + 3600) * 1000;
  cache.set(userId, { client, email, expiresAt });
  return { client, email };
}
