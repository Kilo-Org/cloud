import type {
  InternalReadProxyPylonResult,
  InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import type { Env } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
  type WaitUntil,
} from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
} from '../upstream';

const PYLON_API_BASE = 'https://api.usepylon.com';
/** Projected response cap: the scanner pages instead of reading oversized answers. */
export const PYLON_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Upstream read caps: raw HTML bodies and dropped fields far exceed the projected answer. */
export const PYLON_SEARCH_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
export const PYLON_ISSUE_UPSTREAM_MAX_BYTES = 1 * 1024 * 1024;
export const PYLON_MESSAGES_UPSTREAM_MAX_BYTES = 4 * 1024 * 1024;
const PYLON_TIMEOUT_MS = 15_000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export type PylonRequest =
  | { method: 'GET'; path: string; query?: Record<string, string> }
  | { method: 'POST'; path: string; body: unknown };

/** The projected answer, or `null` when the upstream payload does not have the expected shape. */
export type PylonProjector = (
  value: unknown,
  durationMs: number
) => { result: Extract<InternalReadProxyPylonResult, { status: 'ok' }>; rowCount: number } | null;

/**
 * Resolves the Pylon read credential before ledger admission and returns the executor that
 * performs the single upstream call. The credential never leaves this closure.
 */
export async function connectPylon(
  env: Env,
  deps: RouteDeps,
  waitUntil: WaitUntil,
  request: PylonRequest,
  maxUpstreamBytes: number,
  project: PylonProjector
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const secret = await readRequiredProxySecret(env, 'IRP_PYLON_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const token = secret.value;
  const fetchImpl = deps.fetch ?? fetch;
  const url = new URL(`${PYLON_API_BASE}${request.path}`);
  if (request.method === 'GET') {
    for (const [key, value] of Object.entries(request.query ?? {})) {
      url.searchParams.set(key, value);
    }
  }
  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(PYLON_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' });
    return await withTimeoutSignal(timeoutMs, async signal => {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: request.method,
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': 'kilo-internal-read-proxy/1.0',
            Accept: 'application/json',
            ...(request.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          },
          body: request.method === 'POST' ? JSON.stringify(request.body) : undefined,
          signal,
        });
      } catch {
        return encodeRouteOutput(signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE);
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        // A 3xx (redirect: 'manual') is never followed: it maps to `unavailable`.
        return encodeRouteOutput(
          mapUpstreamStatus(response.status, response.headers.get('Retry-After'))
        );
      }
      const read = await readBoundedResponse(response, maxUpstreamBytes, startedAt + timeoutMs);
      if (!read.ok) {
        if (read.kind === 'unavailable') {
          return encodeRouteOutput(signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE);
        }
        return encodeRouteOutput({ status: read.kind });
      }
      return encodeProjected(read.bytes, startedAt, project);
    });
  };
}

function encodeProjected(
  bytes: Uint8Array,
  startedAt: number,
  project: PylonProjector
): RouteExecutionOutput {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
  }
  const projected = project(value, Date.now() - startedAt);
  if (projected === null) return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
  // `rowCount` feeds the post-execution audit only; the wire body is exactly the contract shape.
  const body = encoder.encode(JSON.stringify(projected.result));
  if (body.byteLength > PYLON_MAX_RESPONSE_BYTES) {
    return encodeRouteOutput({ status: 'response_too_large' });
  }
  return compactRouteOutput(
    { status: 'ok', durationMs: projected.result.durationMs, rowCount: projected.rowCount },
    body
  );
}
