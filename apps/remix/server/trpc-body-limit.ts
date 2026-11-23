import { APP_DOCUMENT_UPLOAD_SIZE_LIMIT } from '@documenso/lib/constants/app';
import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';

/**
 * Kerbwell: a size cap on /api/trpc request bodies.
 *
 * /api/trpc is public because the signing pages use it, and its procedures validate their input
 * with zod before anything else runs. A very large JSON body (one array of a few million
 * elements) makes the validator build one issue object per element, which is enough to exhaust
 * the signing service's memory (GHSA-mrhx-c7xc-m3w5). The zod patch in patches/ stops early on
 * arrays with an upper bound; this cap bounds every other body.
 *
 * JSON and any other non-multipart body: TRPC_JSON_BODY_LIMIT_BYTES (2 MB). A drawn signature, a
 * field update or a whole envelope's field list is well under it. Multipart bodies carry the PDF
 * uploads (envelope, document and template create, item replace, branding logos) and keep the
 * upload limit the app already enforces per file (NEXT_PUBLIC_DOCUMENT_SIZE_UPLOAD_LIMIT, MB),
 * times TRPC_MULTIPART_FILES, plus room for the form fields. Over the cap answers 413 before the
 * body is parsed.
 */
export const TRPC_JSON_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const TRPC_MULTIPART_FILES = 10;

export const trpcMultipartLimitBytes = (uploadLimitMb: number = APP_DOCUMENT_UPLOAD_SIZE_LIMIT) =>
  (uploadLimitMb * TRPC_MULTIPART_FILES + 1) * 1024 * 1024;

const isMultipart = (contentType: string | undefined | null) =>
  (contentType ?? '').toLowerCase().trimStart().startsWith('multipart/form-data');

export const createTrpcBodyLimit = (options: { jsonBytes: number; multipartBytes: number }) => {
  const onError = (c: Context) => c.json({ message: 'Payload too large' }, 413);
  const json = bodyLimit({ maxSize: options.jsonBytes, onError });
  const multipart = bodyLimit({ maxSize: options.multipartBytes, onError });

  return async (c: Context, next: Next) =>
    isMultipart(c.req.header('content-type')) ? multipart(c, next) : json(c, next);
};

export const trpcBodyLimit = createTrpcBodyLimit({
  jsonBytes: TRPC_JSON_BODY_LIMIT_BYTES,
  multipartBytes: trpcMultipartLimitBytes(),
});
