import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createTrpcBodyLimit, TRPC_JSON_BODY_LIMIT_BYTES, trpcMultipartLimitBytes } from './trpc-body-limit';

const buildApp = () => {
  const app = new Hono();
  app.use('/api/trpc/*', createTrpcBodyLimit({ jsonBytes: 1024, multipartBytes: 4096 }));
  app.post('/api/trpc/*', async (c) => c.json({ length: (await c.req.text()).length }));
  return app;
};

const post = (app: Hono, body: string | ReadableStream, type: string, chunked = false) =>
  app.request('http://sign.kerbwell.com.au/api/trpc/x', {
    method: 'POST',
    headers: chunked ? { 'content-type': type, 'transfer-encoding': 'chunked' } : { 'content-type': type },
    body,
    // @ts-expect-error duplex is required by undici for a stream body
    duplex: 'half',
  });

describe('tRPC body limit', () => {
  it('keeps the production caps', () => {
    expect(TRPC_JSON_BODY_LIMIT_BYTES).toBe(2 * 1024 * 1024);
    expect(trpcMultipartLimitBytes(50)).toBe(501 * 1024 * 1024);
  });

  it('admits a JSON body under the cap and refuses one over it with 413', async () => {
    const app = buildApp();
    expect((await post(app, JSON.stringify({ a: 'x'.repeat(500) }), 'application/json')).status).toBe(200);
    const big = await post(app, JSON.stringify({ a: 'x'.repeat(2000) }), 'application/json');
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ message: 'Payload too large' });
  });

  it('counts a chunked JSON body as it streams', async () => {
    const app = buildApp();
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(200)));
        }
        controller.close();
      },
    });
    expect((await post(app, stream, 'application/json', true)).status).toBe(413);
  });

  it('gives multipart uploads the larger cap', async () => {
    const app = buildApp();
    expect((await post(app, 'x'.repeat(3000), 'multipart/form-data; boundary=b')).status).toBe(200);
    expect((await post(app, 'x'.repeat(5000), 'Multipart/Form-Data; boundary=b')).status).toBe(413);
    expect((await post(app, 'x'.repeat(3000), 'text/plain')).status).toBe(413);
  });
});

describe('zod size bounds (patches/zod+3.25.76.patch)', () => {
  it('fails an oversized array before parsing any element', () => {
    let parsed = 0;
    const el = z.string().refine(() => ++parsed > 0);
    const result = z.array(el).max(2).safeParse(['a', 'b', 'c']);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big', path: [] });
    expect(parsed).toBe(0);
  });

  it('builds one issue, not one per element, for a huge bad array', () => {
    const result = z.array(z.string()).max(10).safeParse(new Array(200_000).fill(0));
    expect(result.error?.issues).toHaveLength(1);
  });

  it('does the same for exact length and sets, and leaves valid input alone', () => {
    expect(z.array(z.number()).length(2).safeParse([1, 'x', 'y']).error?.issues).toHaveLength(1);
    expect(z.array(z.number()).length(2).safeParse(['x']).error?.issues.length).toBe(2);
    expect(
      z
        .set(z.string())
        .max(1)
        .safeParse(new Set([1, 2])).error?.issues,
    ).toHaveLength(1);
    expect(z.array(z.string()).max(3).parse(['a', 'b'])).toEqual(['a', 'b']);
  });
});
