import { NextResponse } from 'next/server';
import { appOrigin, authorizationServerMetadata } from '@/lib/mcp/oauth';

/** RFC 8414 metadata for the Claude connector's OAuth server. */
export function GET(req: Request) {
  return NextResponse.json(authorizationServerMetadata(appOrigin(new URL(req.url).origin)), {
    headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' },
  });
}
