import { NextResponse } from 'next/server';
import { appOrigin, protectedResourceMetadata } from '@/lib/mcp/oauth';

/** RFC 9728 metadata for /api/mcp. Served at the root and the path-suffixed form. */
export function GET(req: Request) {
  return NextResponse.json(protectedResourceMetadata(appOrigin(new URL(req.url).origin)), {
    headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' },
  });
}
