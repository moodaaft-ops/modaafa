import { NextRequest, NextResponse } from 'next/server';
import { revokeToken } from '@/lib/mcp/oauth';

/** RFC 7009: always 200, whether or not the token existed. */
export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const token = form?.get('token');
  if (typeof token === 'string' && token.length < 300) {
    try {
      await revokeToken(token);
    } catch {
      // still 200
    }
  }
  return new NextResponse(null, { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
}
