import { getApiTokenByToken } from '@documenso/lib/server-only/public-api/get-api-token-by-token';
import type { Context, Next } from 'hono';

import { isFromPublicEdge, normaliseHost, parseInternalApiHosts } from './middleware';
import { parseSigninRedirect } from './public-surface-lock';

/**
 * Kerbwell: the document API checks the caller's API token before anything else.
 *
 * Upstream, /api/v1, /api/v2 and /api/v2-beta validate the request (headers, query and body)
 * with the route's schema and only then look at the token, and they publish their OpenAPI
 * documents to anyone. On the public host that lets an unauthenticated caller reach the schema
 * parser with any payload and read the full API description.
 *
 * With the public surface lock on (KERBWELL_PUBLIC_SIGNIN_REDIRECT set), a request to the
 * document API on a public host must carry `Authorization: Bearer <token>` (or the bare token)
 * that matches a live API token. A missing, malformed, unknown, expired or disabled token gets
 * 401 before the route runs, and the OpenAPI documents answer 404. The token lookup is the same
 * one the routes run (getApiTokenByToken), with the rate limit left to the route so a request is
 * counted once.
 *
 * Signing does not use the document API: the signing pages, /api/trpc, /api/files, /api/auth,
 * /api/health and the Kerbwell gate are untouched. A request on an internal host
 * (NEXT_PRIVATE_INTERNAL_API_HOSTS) without a Cloudflare edge header passes, as for the other
 * locks. With the lock off the API behaves as upstream.
 */
export const TOKEN_FIRST_PATH_REGEX = /^\/api\/(v1|v2|v2-beta)(\/|$)/i;
export const OPENAPI_DOCUMENT_REGEX = /^\/api\/(v1|v2|v2-beta)\/openapi(\.json)?\/?$/i;

/** API tokens are `api_` plus random characters; anything longer than this is not one. */
const MAX_TOKEN_LENGTH = 512;

export const extractApiToken = (authorization: string | null | undefined): string | null => {
  const value = (authorization ?? '').trim();

  if (value.length === 0 || /^bearer$/i.test(value) || value.length > MAX_TOKEN_LENGTH + 'Bearer '.length) {
    return null;
  }

  // The same forms the routes accept: "Bearer api_xxx" and "api_xxx".
  const token = value.startsWith('Bearer ') ? value.slice('Bearer '.length).trim() : value;

  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) {
    return null;
  }

  return token;
};

export type TokenVerifier = (token: string) => Promise<boolean>;

export const verifyApiToken: TokenVerifier = async (token) => {
  try {
    await getApiTokenByToken({ token, bypassRateLimit: true });

    return true;
  } catch {
    return false;
  }
};

export type TokenFirstDecision =
  | { action: 'pass' }
  | { action: 'not-found' }
  | { action: 'unauthorised' }
  | { action: 'verify'; token: string };

export const apiTokenFirstDecision = (options: {
  enabled: boolean;
  path: string;
  host: string | undefined | null;
  headers: { get(name: string): string | null | undefined };
  internalHosts: Set<string>;
}): TokenFirstDecision => {
  const { enabled, path, host, headers, internalHosts } = options;

  if (!enabled || !TOKEN_FIRST_PATH_REGEX.test(path)) {
    return { action: 'pass' };
  }

  if (internalHosts.has(normaliseHost(host)) && !isFromPublicEdge(headers)) {
    return { action: 'pass' };
  }

  if (OPENAPI_DOCUMENT_REGEX.test(path)) {
    return { action: 'not-found' };
  }

  const token = extractApiToken(headers.get('authorization'));

  return token ? { action: 'verify', token } : { action: 'unauthorised' };
};

export const createApiTokenFirst = (options: {
  enabled: boolean;
  internalHosts: Set<string>;
  verify?: TokenVerifier;
}) => {
  const { enabled, internalHosts, verify = verifyApiToken } = options;

  return async (c: Context, next: Next) => {
    const decision = apiTokenFirstDecision({
      enabled,
      path: c.req.path,
      host: c.req.header('host'),
      headers: { get: (name) => c.req.header(name) },
      internalHosts,
    });

    if (decision.action === 'pass') {
      await next();
      return;
    }

    c.header('Cache-Control', 'no-store');

    if (decision.action === 'not-found') {
      return c.json({ message: 'Not found' }, 404);
    }

    if (decision.action === 'verify' && (await verify(decision.token))) {
      await next();
      return;
    }

    return c.json({ message: 'Unauthorized' }, 401);
  };
};

export const apiTokenFirst = createApiTokenFirst({
  enabled: parseSigninRedirect(process.env['KERBWELL_PUBLIC_SIGNIN_REDIRECT']).kind !== 'off',
  internalHosts: parseInternalApiHosts(process.env['NEXT_PRIVATE_INTERNAL_API_HOSTS']),
});
