import {
  TRPCError,
  getErrorShape,
  transformTRPCResponse,
  type AnyTRPCRouter,
  type ProcedureType,
} from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { readBoundedRequestBytes } from '@/lib/auth/bounded-json';

/** The hosting platform's own request ceiling, enforced here before authentication as well. */
const MAX_TRPC_BODY_BYTES = 4.5 * 1024 * 1024;
const TRPC_BODY_DEADLINE_MS = 60_000;

/** The one standard error body for a request no procedure ran for. */
export function trpcRequestErrorBody(
  router: AnyTRPCRouter,
  error: TRPCError,
  type: ProcedureType | 'unknown'
): string {
  const config = router._def._config;
  const shape = getErrorShape({
    config,
    error,
    type,
    path: undefined,
    input: undefined,
    ctx: undefined,
  });
  return JSON.stringify(transformTRPCResponse(config, { error: shape }));
}

/**
 * The request with its body held to `MAX_TRPC_BODY_BYTES`, or the refusal. The adapter parses the
 * input before the context authenticates, so the bound applies to every caller. HTTP framing holds
 * a body to its declared length, so only an undeclared (chunked) body is read here.
 */
export async function boundTRPCRequest(
  req: Request,
  router: AnyTRPCRouter
): Promise<Request | Response> {
  if (!req.body) return req;
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) <= MAX_TRPC_BODY_BYTES) {
    return req;
  }
  const read = await readBoundedRequestBytes(req, MAX_TRPC_BODY_BYTES, {
    deadlineMs: TRPC_BODY_DEADLINE_MS,
  });
  if (read.ok) {
    return new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: read.bytes,
      signal: req.signal,
    });
  }
  const error =
    read.reason === 'too_large'
      ? new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' })
      : new TRPCError({ code: 'BAD_REQUEST', message: 'Request body could not be read' });
  return new Response(trpcRequestErrorBody(router, error, 'unknown'), {
    status: getHTTPStatusCodeFromError(error),
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
