import { NextRequest, NextResponse } from 'next/server';
import { registerClient } from '@/lib/mcp/oauth';
import { checkRateLimit } from '@/lib/security/rate-limit';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };

/** RFC 7591 dynamic client registration for MCP clients (public clients, PKCE). */
export async function POST(req: NextRequest) {
  try {
    const limit = await checkRateLimit({ req, scope: 'mcp_register', limit: 30, windowSeconds: 3600 });
    if (!limit.allowed) return NextResponse.json({ error: 'too_many_requests' }, { status: 429, headers: CORS });
  } catch {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: CORS });
  }
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid_client_metadata' }, { status: 400, headers: CORS });
  }
  const result = await registerClient(body ?? {});
  if ('error' in result) {
    const status = result.error === 'server_error' ? 500 : 400;
    return NextResponse.json({ error: result.error }, { status, headers: CORS });
  }
  return NextResponse.json(
    {
      client_id: result.client.client_id,
      client_name: result.client.client_name ?? undefined,
      redirect_uris: result.client.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(Date.now() / 1000),
    },
    { status: 201, headers: CORS }
  );
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { ...CORS, 'Access-Control-Allow-Methods': 'POST, OPTIONS' } });
}
