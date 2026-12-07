import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import { isSameOriginRequest } from '@/lib/security/origin';
import { listAccounts } from '@/lib/mcp/context';
import { saveGrant } from '@/lib/mcp/grants';
import { normalizeCustomerId } from '@/lib/accounts/selection';
import { appOrigin, issueAuthorizationCode, redirectWith, validateAuthorizeRequest } from '@/lib/mcp/oauth';

/** The consent form on /oauth/authorize posts here. */
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: 'invalid_origin' }, { status: 403 });
  const supabase = await createServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const form = await req.formData();
  const params: Record<string, string> = {};
  form.forEach((value, key) => {
    params[key] = String(value);
  });
  if (!user) {
    const back = new URLSearchParams(params);
    back.delete('decision');
    return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent('/oauth/authorize?' + back)}`, req.url), 303);
  }

  const checked = await validateAuthorizeRequest(params);
  if (!checked.ok) {
    if (checked.fatal || !checked.request?.redirectUri) {
      return NextResponse.redirect(new URL(`/oauth/authorize?error=${checked.error}`, req.url), 303);
    }
    return NextResponse.redirect(
      redirectWith(checked.request.redirectUri, { error: checked.error, state: checked.request.state }),
      303
    );
  }
  const { request } = checked;
  const iss = appOrigin(new URL(req.url).origin);
  if (params.decision !== 'approve') {
    return NextResponse.redirect(redirectWith(request.redirectUri, { error: 'access_denied', state: request.state, iss }), 303);
  }
  // The user picks which ad accounts the app may see. Only accounts that are
  // really theirs count; with accounts linked, at least one must be chosen.
  const { accounts } = await listAccounts(user.id, { ignoreGrant: true });
  if (accounts.length > 0) {
    const owned = new Set(accounts.map((a) => normalizeCustomerId(a.customer_id)));
    const chosen = form.getAll('account').map((v) => normalizeCustomerId(String(v))).filter((id) => owned.has(id));
    if (chosen.length === 0) {
      const back = new URLSearchParams(params);
      back.delete('decision');
      back.delete('account');
      back.set('ads_error', 'pick_one');
      return NextResponse.redirect(new URL('/oauth/authorize?' + back, req.url), 303);
    }
    await saveGrant(user.id, chosen);
  }
  const code = await issueAuthorizationCode({
    clientId: request.client.client_id,
    userId: user.id,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
  });
  return NextResponse.redirect(redirectWith(request.redirectUri, { code, state: request.state, iss }), 303);
}
