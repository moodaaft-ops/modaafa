import { NextRequest, NextResponse } from 'next/server';
import { exchangeAuthorizationCode, refreshTokens } from '@/lib/mcp/oauth';
import { checkRateLimit } from '@/lib/security/rate-limit';

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, authorization',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

async function readParams(req: NextRequest) {
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    try {
      const body = await req.json();
      return new Map(Object.entries(body ?? {}).map(([k, v]) => [k, String(v)]));
    } catch {
      return new Map<string, string>();
    }
  }
  const form = await req.formData().catch(() => null);
  const out = new Map<string, string>();
  form?.forEach((value, key) => out.set(key, String(value)));
  return out;
}

/** OAuth 2.1 token endpoint: authorization_code (PKCE S256) and refresh_token. Public clients only. */
export async function POST(req: NextRequest) {
  try {
    const limit = await checkRateLimit({ req, scope: 'mcp_token', limit: 120, windowSeconds: 3600 });
    if (!limit.allowed) return NextResponse.json({ error: 'slow_down' }, { status: 429, headers: HEADERS });
  } catch {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: HEADERS });
  }
  const p = await readParams(req);
  const grant = p.get('grant_type');
  const clientId = p.get('client_id') ?? '';
  let result;
  try {
    if (grant === 'authorization_code') {
      result = await exchangeAuthorizationCode({
        code: p.get('code') ?? '',
        clientId,
        redirectUri: p.get('redirect_uri') ?? '',
        codeVerifier: p.get('code_verifier') ?? '',
      });
    } else if (grant === 'refresh_token') {
      result = await refreshTokens({ refreshToken: p.get('refresh_token') ?? '', clientId });
    } else {
      return NextResponse.json({ error: 'unsupported_grant_type' }, { status: 400, headers: HEADERS });
    }
  } catch (error) {
    console.error('[mcp-oauth] token endpoint failed', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'server_error' }, { status: 500, headers: HEADERS });
  }
  if ('error' in result) return NextResponse.json(result, { status: 400, headers: HEADERS });
  return NextResponse.json(result, { headers: HEADERS });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { ...HEADERS, 'Access-Control-Allow-Methods': 'POST, OPTIONS' } });
}
