import { NextRequest, NextResponse } from 'next/server';
import { CONNECTOR_RETURN_COOKIE, isConnectorReturnPath } from '@/lib/mcp/connector-return';

/**
 * Step «اربط حساب قوقل أدس» on the Claude connector's consent page. Remembers
 * where to come back to, then starts the normal Google Ads connect.
 */
export function GET(req: NextRequest) {
  const returnTo = req.nextUrl.searchParams.get('return_to');
  const res = NextResponse.redirect(new URL('/api/auth/google-ads/connect', req.url), 303);
  if (isConnectorReturnPath(returnTo)) {
    res.cookies.set(CONNECTOR_RETURN_COOKIE, returnTo, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 3600,
      path: '/',
    });
  }
  return res;
}
