import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

/**
 * Lets a new user link Google Ads from inside the Claude connector's consent
 * page and come straight back to it, without the in-app onboarding.
 *
 * /api/oauth/connect-ads stores the consent page path in a short-lived
 * httpOnly cookie, then hands over to the normal Google Ads connect. The
 * Google Ads callback, when it finds the cookie, returns to that path instead
 * of /onboarding (lib/mcp/connector-return.ts is the only place that reads it).
 */

export const CONNECTOR_RETURN_COOKIE = 'modaafa_connector_return';
const MAX_LENGTH = 3000;

/** Only our own consent page, never an arbitrary path or another origin. */
export function isConnectorReturnPath(value: string | null | undefined): value is string {
  if (!value || value.length > MAX_LENGTH) return false;
  if (!value.startsWith('/oauth/authorize?') || value.includes('\\')) return false;
  try {
    const parsed = new URL(value, 'https://local.modaafa.invalid');
    return parsed.origin === 'https://local.modaafa.invalid' && parsed.pathname === '/oauth/authorize';
  } catch {
    return false;
  }
}

/** The consent page URL with ads progress flags, without stale ones. */
export function connectorReturnUrl(path: string, flags: Record<string, string | null>) {
  const url = new URL(path, 'https://local.modaafa.invalid');
  url.searchParams.delete('ads');
  url.searchParams.delete('ads_error');
  for (const [key, value] of Object.entries(flags)) if (value) url.searchParams.set(key, value);
  return `${url.pathname}${url.search}`;
}

/**
 * Called by the Google Ads callback at each exit. Returns a redirect back to
 * the consent page when this connect started there, else null.
 */
export function connectorReturnRedirect(req: NextRequest, outcome: { ok: true } | { ok: false; error: string }) {
  const path = req.cookies.get(CONNECTOR_RETURN_COOKIE)?.value;
  if (!isConnectorReturnPath(path)) return null;
  const target = connectorReturnUrl(
    path,
    outcome.ok ? { ads: 'connecting' } : { ads: 'checked', ads_error: outcome.error.replace(/[^a-z_]/gi, '').slice(0, 40) }
  );
  const res = NextResponse.redirect(new URL(target, req.url), 303);
  res.cookies.delete(CONNECTOR_RETURN_COOKIE);
  return res;
}
