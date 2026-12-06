import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { createAdminClient } from '@/lib/supabase/server';

/**
 * OAuth 2.1 authorization server for the Claude connector.
 *
 * Claude (or any MCP client) registers itself with dynamic client registration,
 * sends the user to /oauth/authorize where they sign in to مُضاعِف and approve,
 * then trades the code (PKCE S256 only) for an access token that /api/mcp checks.
 *
 * Only hashes of codes and tokens are stored. Access tokens live one hour and
 * refresh tokens rotate on every use.
 */

export const MCP_SCOPE = 'ads';
export const CODE_TTL_SECONDS = 10 * 60;
export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 60 * 24 * 60 * 60;

const TOKEN_PREFIX_ACCESS = 'mdf_at_';
const TOKEN_PREFIX_REFRESH = 'mdf_rt_';
const TOKEN_PREFIX_CODE = 'mdf_code_';

export function appOrigin(fallback?: string): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // fall through
    }
  }
  return fallback ?? 'https://ai.modaafa.com';
}

export function mcpResourceUrl(origin = appOrigin()) {
  return `${origin}/api/mcp`;
}

export function authorizationServerMetadata(origin = appOrigin()) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [MCP_SCOPE],
    service_documentation: origin,
  };
}

export function protectedResourceMetadata(origin = appOrigin()) {
  return {
    resource: mcpResourceUrl(origin),
    authorization_servers: [origin],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'مُضاعِف لإعلانات قوقل',
    resource_documentation: origin,
  };
}

export function hashSecret(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function randomToken(prefix: string) {
  return prefix + randomBytes(32).toString('base64url');
}

/** PKCE S256: BASE64URL(SHA256(verifier)) must equal the stored challenge. */
export function verifyPkceS256(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Redirect URIs a client may register: https anywhere (Claude uses
 * https://claude.ai/api/mcp/auth_callback), or a loopback http address for
 * desktop and command-line clients. No fragments, no credentials in the URL.
 */
export function isAllowedRedirectUri(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') {
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  }
  return false;
}

export type McpClient = { client_id: string; client_name: string | null; redirect_uris: string[] };

export async function registerClient(input: { redirect_uris: unknown; client_name?: unknown }) {
  const uris = Array.isArray(input.redirect_uris) ? input.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
  if (uris.length === 0 || uris.length > 10 || !uris.every(isAllowedRedirectUri)) {
    return { error: 'invalid_redirect_uri' as const };
  }
  const name = typeof input.client_name === 'string' ? input.client_name.slice(0, 120) : null;
  const client: McpClient = { client_id: 'mdf_client_' + randomBytes(16).toString('hex'), client_name: name, redirect_uris: uris };
  const { error } = await createAdminClient().from('mcp_oauth_clients').insert(client);
  if (error) {
    console.error('mcp client registration failed', error);
    return { error: 'server_error' as const };
  }
  return { client };
}

export async function getClient(clientId: string): Promise<McpClient | null> {
  if (!clientId || clientId.length > 100) return null;
  const { data } = await createAdminClient()
    .from('mcp_oauth_clients')
    .select('client_id, client_name, redirect_uris')
    .eq('client_id', clientId)
    .maybeSingle();
  return (data as McpClient | null) ?? null;
}

export async function issueAuthorizationCode(params: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string | null;
}) {
  const code = randomToken(TOKEN_PREFIX_CODE);
  const { error } = await createAdminClient().from('mcp_oauth_codes').insert({
    code_hash: hashSecret(code),
    client_id: params.clientId,
    user_id: params.userId,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    resource: params.resource ?? null,
    scope: MCP_SCOPE,
    expires_at: new Date(Date.now() + CODE_TTL_SECONDS * 1000).toISOString(),
  });
  if (error) throw new Error('code_store_failed');
  return code;
}

type TokenPair = { access_token: string; refresh_token: string; expires_in: number; token_type: 'Bearer'; scope: string };

async function storeTokenPair(clientId: string, userId: string): Promise<TokenPair> {
  const access = randomToken(TOKEN_PREFIX_ACCESS);
  const refresh = randomToken(TOKEN_PREFIX_REFRESH);
  const now = Date.now();
  const { error } = await createAdminClient().from('mcp_oauth_tokens').insert({
    client_id: clientId,
    user_id: userId,
    access_token_hash: hashSecret(access),
    refresh_token_hash: hashSecret(refresh),
    scope: MCP_SCOPE,
    access_expires_at: new Date(now + ACCESS_TTL_SECONDS * 1000).toISOString(),
    refresh_expires_at: new Date(now + REFRESH_TTL_SECONDS * 1000).toISOString(),
  });
  if (error) throw new Error('token_store_failed');
  return { access_token: access, refresh_token: refresh, expires_in: ACCESS_TTL_SECONDS, token_type: 'Bearer', scope: MCP_SCOPE };
}

export type TokenError = { error: 'invalid_grant' | 'invalid_request' | 'invalid_client' | 'unsupported_grant_type'; error_description?: string };

export async function exchangeAuthorizationCode(params: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<TokenPair | TokenError> {
  if (!params.code || !params.clientId || !params.redirectUri || !params.codeVerifier) {
    return { error: 'invalid_request' };
  }
  const admin = createAdminClient();
  // Single use: mark it used in the same statement that reads it.
  const { data, error } = await admin
    .from('mcp_oauth_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('code_hash', hashSecret(params.code))
    .is('used_at', null)
    .select('client_id, user_id, redirect_uri, code_challenge, expires_at')
    .maybeSingle();
  if (error || !data) return { error: 'invalid_grant', error_description: 'code not found or already used' };
  if (new Date(data.expires_at).getTime() < Date.now()) return { error: 'invalid_grant', error_description: 'code expired' };
  if (data.client_id !== params.clientId) return { error: 'invalid_grant', error_description: 'client mismatch' };
  if (data.redirect_uri !== params.redirectUri) return { error: 'invalid_grant', error_description: 'redirect_uri mismatch' };
  if (!verifyPkceS256(params.codeVerifier, data.code_challenge)) return { error: 'invalid_grant', error_description: 'PKCE failed' };
  return storeTokenPair(data.client_id, data.user_id);
}

export async function refreshTokens(params: { refreshToken: string; clientId: string }): Promise<TokenPair | TokenError> {
  if (!params.refreshToken || !params.clientId) return { error: 'invalid_request' };
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('mcp_oauth_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('refresh_token_hash', hashSecret(params.refreshToken))
    .is('revoked_at', null)
    .select('client_id, user_id, refresh_expires_at')
    .maybeSingle();
  if (error || !data) return { error: 'invalid_grant' };
  if (data.client_id !== params.clientId) return { error: 'invalid_grant' };
  if (new Date(data.refresh_expires_at).getTime() < Date.now()) return { error: 'invalid_grant', error_description: 'refresh expired' };
  return storeTokenPair(data.client_id, data.user_id);
}

export async function revokeToken(token: string) {
  const hash = hashSecret(token);
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin.from('mcp_oauth_tokens').update({ revoked_at: now }).eq('access_token_hash', hash).is('revoked_at', null);
  await admin.from('mcp_oauth_tokens').update({ revoked_at: now }).eq('refresh_token_hash', hash).is('revoked_at', null);
}

export type McpPrincipal = { userId: string; clientId: string };

export async function verifyAccessToken(bearer: string | null): Promise<McpPrincipal | null> {
  if (!bearer || !bearer.startsWith(TOKEN_PREFIX_ACCESS)) return null;
  const admin = createAdminClient();
  const { data } = await admin
    .from('mcp_oauth_tokens')
    .select('id, user_id, client_id, access_expires_at, revoked_at')
    .eq('access_token_hash', hashSecret(bearer))
    .maybeSingle();
  if (!data || data.revoked_at) return null;
  if (new Date(data.access_expires_at).getTime() < Date.now()) return null;
  void admin.from('mcp_oauth_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', data.id);
  return { userId: data.user_id, clientId: data.client_id };
}

export function bearerFrom(header: string | null) {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export type AuthorizeRequest = {
  client: McpClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string | null;
};

/**
 * Checks /oauth/authorize parameters. `fatal` errors (unknown client, bad
 * redirect_uri) must be shown on our own page, never redirected, so an
 * attacker cannot bounce users to an arbitrary address.
 */
export async function validateAuthorizeRequest(
  params: Record<string, string | undefined>
): Promise<{ ok: true; request: AuthorizeRequest } | { ok: false; fatal: boolean; error: string; request?: Partial<AuthorizeRequest> }> {
  const client = await getClient(params.client_id ?? '');
  if (!client) return { ok: false, fatal: true, error: 'unknown_client' };
  const redirectUri = params.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
  if (!client.redirect_uris.includes(redirectUri)) return { ok: false, fatal: true, error: 'invalid_redirect_uri' };
  const state = params.state ?? null;
  const partial = { client, redirectUri, state };
  if (params.response_type !== 'code') return { ok: false, fatal: false, error: 'unsupported_response_type', request: partial };
  if (params.code_challenge_method !== 'S256' || !/^[A-Za-z0-9\-_]{43}$/.test(params.code_challenge ?? '')) {
    return { ok: false, fatal: false, error: 'invalid_request', request: partial };
  }
  return {
    ok: true,
    request: { client, redirectUri, state, codeChallenge: params.code_challenge!, resource: params.resource ?? null },
  };
}

export function redirectWith(redirectUri: string, values: Record<string, string | null | undefined>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value) url.searchParams.set(key, value);
  return url.toString();
}
