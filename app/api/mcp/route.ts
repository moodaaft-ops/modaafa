import { NextRequest, NextResponse } from 'next/server';
import { appOrigin, bearerFrom, verifyAccessToken } from '@/lib/mcp/oauth';
import { handleBody } from '@/lib/mcp/server';
import { checkRateLimit } from '@/lib/security/rate-limit';

/**
 * Remote MCP server for the Claude connector (Streamable HTTP, stateless,
 * JSON responses). Auth: OAuth 2.1 bearer from /api/oauth/token. A missing
 * or bad token gets 401 with the resource metadata URL, which is how Claude
 * discovers where to sign the user in.
 */
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'Access-Control-Expose-Headers': 'www-authenticate, mcp-session-id',
};

function unauthorized(req: NextRequest) {
  const origin = appOrigin(new URL(req.url).origin);
  return NextResponse.json(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
    {
      status: 401,
      headers: {
        ...CORS,
        'WWW-Authenticate': `Bearer realm="modaafa", resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`,
      },
    }
  );
}

export async function POST(req: NextRequest) {
  const principal = await verifyAccessToken(bearerFrom(req.headers.get('authorization')));
  if (!principal) return unauthorized(req);

  try {
    const limit = await checkRateLimit({ req, scope: 'mcp_calls', limit: 300, windowSeconds: 3600, identifier: principal.userId });
    if (!limit.allowed) {
      return NextResponse.json(
        { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many requests, try again later' } },
        { status: 429, headers: { ...CORS, 'Retry-After': String(limit.retryAfterSeconds) } }
      );
    }
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Service unavailable' } }, { status: 503, headers: CORS });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400, headers: CORS });
  }

  const answer = await handleBody(body, { userId: principal.userId, clientId: principal.clientId, req });
  if (answer === null) return new NextResponse(null, { status: 202, headers: CORS });
  return NextResponse.json(answer, { headers: CORS });
}

/** No server-initiated stream: this server only answers requests. */
export function GET() {
  return new NextResponse(null, { status: 405, headers: { ...CORS, Allow: 'POST' } });
}

export function DELETE() {
  return new NextResponse(null, { status: 405, headers: { ...CORS, Allow: 'POST' } });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { ...CORS, 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS' } });
}
