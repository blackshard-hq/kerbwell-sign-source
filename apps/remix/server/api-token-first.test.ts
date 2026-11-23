import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({
  getApiTokenByToken: vi.fn(),
}));

import { apiTokenFirstDecision, createApiTokenFirst, extractApiToken } from './api-token-first';
import { parseInternalApiHosts } from './middleware';

const INTERNAL = 'kerbwell-esign.internal.example.australiaeast.azurecontainerapps.io';
const PUBLIC = 'sign.kerbwell.com.au';
const GOOD = 'api_goodtoken0123456789';

const buildApp = (enabled: boolean, seen: string[] = []) => {
  const app = new Hono();
  app.use(
    '*',
    createApiTokenFirst({
      enabled,
      internalHosts: parseInternalApiHosts(INTERNAL),
      verify: async (token) => {
        seen.push(token);
        return token === GOOD;
      },
    }),
  );
  const ok = (c: { json: (v: unknown) => Response }) => c.json({ reached: true });
  app.all('/api/v1/*', ok);
  app.all('/api/v2/*', ok);
  app.all('/api/v2-beta/*', ok);
  app.all('/api/trpc/*', ok);
  app.all('/api/health', ok);
  app.all('/api/files/*', ok);
  app.all('/api/kerbwell/*', ok);
  app.all('/sign/*', ok);
  return app;
};

const req = (app: Hono, path: string, host = PUBLIC, headers: Record<string, string> = {}, method = 'GET') =>
  app.request(`http://${host}${path}`, { method, headers: { host, ...headers } });

describe('extractApiToken', () => {
  it('accepts the two forms the routes accept', () => {
    expect(extractApiToken(`Bearer ${GOOD}`)).toBe(GOOD);
    expect(extractApiToken(GOOD)).toBe(GOOD);
  });

  it('refuses empty, padded, spaced and oversized values', () => {
    for (const value of [undefined, null, '', '   ', 'Bearer ', 'Bearer  ', 'api_a b', `Bearer ${'x'.repeat(600)}`]) {
      expect(extractApiToken(value)).toBeNull();
    }
  });
});

describe('API token first', () => {
  it('is off when the public surface lock is off', async () => {
    const app = buildApp(false);
    expect((await req(app, '/api/v2/openapi.json')).status).toBe(200);
    expect((await req(app, '/api/v1/documents')).status).toBe(200);
  });

  it('hides the OpenAPI documents on the public host', async () => {
    const app = buildApp(true);
    for (const path of [
      '/api/v1/openapi.json',
      '/api/v1/openapi',
      '/api/v2/openapi.json',
      '/api/v2-beta/openapi.json',
      '/api/V2/OpenAPI.json',
    ]) {
      const res = await req(app, path, PUBLIC, { authorization: `Bearer ${GOOD}` });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('answers 401 before the route when the token is missing or wrong', async () => {
    const seen: string[] = [];
    const app = buildApp(true, seen);
    for (const path of ['/api/v1/documents', '/api/v2/envelope/create', '/api/v2-beta/envelope', '/api/v2']) {
      const missing = await req(app, path, PUBLIC, {}, 'POST');
      expect(missing.status, path).toBe(401);
      expect(await missing.json()).toEqual({ message: 'Unauthorized' });

      const wrong = await req(app, path, PUBLIC, { authorization: 'Bearer api_wrong' }, 'POST');
      expect(wrong.status, path).toBe(401);
    }
    expect(seen.every((t) => t === 'api_wrong')).toBe(true);
  });

  it('lets a live token through to the route', async () => {
    const app = buildApp(true);
    for (const authorization of [`Bearer ${GOOD}`, GOOD]) {
      const res = await req(app, '/api/v2/envelope/create', PUBLIC, { authorization }, 'POST');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true });
    }
  });

  it('leaves the signing paths alone', async () => {
    const app = buildApp(true);
    for (const path of [
      '/api/trpc/envelope.signingStatus',
      '/api/health',
      '/api/files/presigned',
      '/api/kerbwell/gate',
      '/sign/abc',
    ]) {
      expect((await req(app, path)).status, path).toBe(200);
    }
  });

  it('passes the internal host without an edge header, and not with one', async () => {
    const app = buildApp(true);
    expect((await req(app, '/api/v2/openapi.json', INTERNAL)).status).toBe(200);
    expect((await req(app, '/api/v2/envelope', INTERNAL)).status).toBe(200);
    expect((await req(app, '/api/v2/envelope', INTERNAL, { 'cf-ray': 'x' })).status).toBe(401);
  });

  it('decides without a database for every refusal', () => {
    const base = { enabled: true, host: PUBLIC, internalHosts: new Set<string>() };
    const headers = (v: Record<string, string>) => ({ get: (n: string) => v[n] ?? null });
    expect(apiTokenFirstDecision({ ...base, path: '/api/v2/x', headers: headers({}) })).toEqual({
      action: 'unauthorised',
    });
    expect(apiTokenFirstDecision({ ...base, path: '/api/v2/openapi.json', headers: headers({}) })).toEqual({
      action: 'not-found',
    });
    expect(apiTokenFirstDecision({ ...base, path: '/api/v2x', headers: headers({}) })).toEqual({ action: 'pass' });
    expect(
      apiTokenFirstDecision({ ...base, path: '/api/v2/x', headers: headers({ authorization: `Bearer ${GOOD}` }) }),
    ).toEqual({ action: 'verify', token: GOOD });
  });
});
