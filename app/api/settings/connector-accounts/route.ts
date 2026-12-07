import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import { isSameOriginRequest } from '@/lib/security/origin';
import { checkRateLimit, rateLimitHeaders } from '@/lib/security/rate-limit';
import { listAccounts } from '@/lib/mcp/context';
import { saveGrant } from '@/lib/mcp/grants';
import { normalizeCustomerId } from '@/lib/accounts/selection';

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: 'invalid_origin' }, { status: 403 });
  const db = await createServerClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) return NextResponse.redirect(new URL('/login', req.url), 303);
  const go = (outcome: string) => NextResponse.redirect(new URL(`/settings?connector=${outcome}`, req.url), 303);
  try {
    const limit = await checkRateLimit({ req, scope: 'connector_accounts', limit: 20, windowSeconds: 600, identifier: user.id });
    if (!limit.allowed) return NextResponse.json({ error: 'too_many_requests' }, { status: 429, headers: rateLimitHeaders(limit) });
    const form = await req.formData();
    const { accounts } = await listAccounts(user.id, { ignoreGrant: true });
    const owned = new Set(accounts.map((a) => normalizeCustomerId(a.customer_id)));
    const chosen = form.getAll('account').map((v) => normalizeCustomerId(String(v))).filter((id) => owned.has(id));
    await saveGrant(user.id, chosen);
    return go('saved');
  } catch {
    return go('failed');
  }
}
