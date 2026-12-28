import type {
  InternalReadProxyPylonResult,
  InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { Env } from '../env';
import {
  encodeProjectedRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutor,
  type WaitUntil,
} from '../routes';
import {
  fetchBoundedJson,
  fetchBoundedUpstreamWithTimeout,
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
  return async ({ hardDeadlineMs }) =>
    await fetchBoundedUpstreamWithTimeout({
      timeoutMs: PYLON_TIMEOUT_MS,
      hardDeadlineMs,
      timeoutValue: () => encodeRouteOutput({ status: 'timeout' }),
      run: async ({ signal, deadlineMs, startedAtMs }) => {
        const fetched = await fetchBoundedJson(
          {
            fetchImpl,
            url,
            init: {
              method: request.method,
              headers: {
                Authorization: `Bearer ${token}`,
                'User-Agent': 'kilo-internal-read-proxy/1.0',
                Accept: 'application/json',
                ...(request.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
              },
              body: request.method === 'POST' ? JSON.stringify(request.body) : undefined,
            },
            signal,
            maxBytes: maxUpstreamBytes,
            deadlineMs,
          },
          value => project(value, Date.now() - startedAtMs)
        );
        if (!fetched.ok) return encodeRouteOutput(fetched.error);
        // `rowCount` feeds the post-execution audit only; the wire body is exactly the contract shape.
        return encodeProjectedRouteOutput(
          fetched.data.result,
          fetched.data.rowCount,
          PYLON_MAX_RESPONSE_BYTES
        );
      },
    });
}
