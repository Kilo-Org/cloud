import {
  SentryCursorSchema,
  type InternalReadProxySentryResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import type { Env } from '../env';
import { encodeRouteOutput, type RouteDeps, type RouteExecutor } from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
} from '../upstream';

export const SENTRY_ORG = 'anaconda-nq';
const SENTRY_API_BASE = 'https://sentry.io/api/0';
const SENTRY_MAX_BYTES = 2 * 1024 * 1024;
/** Upstream read cap for `full` issue events, whose payloads far exceed the projected response. */
export const SENTRY_FULL_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
const SENTRY_TIMEOUT_MS = 15_000;

type SentryRequest = {
  segments: string[];
  query?: Record<string, string | number | undefined>;
};
type SentryOk = Extract<InternalReadProxySentryResult, { status: 'ok' }>;
export type SentryResponseMetadata = {
  status: 'ok';
  durationMs: number;
  nextCursor: string | null;
};

function nextCursor(link: string | null): string | null {
  if (link === null) return null;
  // Read only attributes of the same Link entry. The URL is never followed or returned.
  for (const match of link.matchAll(/<[^>]*>([^,]*)/g)) {
    const attributes = match[1];
    if (!attributes || !/;\s*rel="next"(?:\s*;|\s*$)/.test(attributes)) continue;
    if (!/;\s*results="true"(?:\s*;|\s*$)/.test(attributes)) continue;
    const cursor = /;\s*cursor="([^"]*)"(?:\s*;|\s*$)/.exec(attributes)?.[1];
    return SentryCursorSchema.safeParse(cursor).data ?? null;
  }
  return null;
}

export async function connectSentry<Payload>(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest,
  projection: z.ZodType<Payload>,
  buildResult: (data: Payload, metadata: SentryResponseMetadata) => SentryOk,
  maxUpstreamBytes: number = SENTRY_MAX_BYTES
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const secret = await readRequiredProxySecret(env, 'IRP_SENTRY_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const token = secret.value;
  const fetchImpl = deps.fetch ?? fetch;
  const url = new URL(`${SENTRY_API_BASE}/${request.segments.map(encodeURIComponent).join('/')}/`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, SENTRY_MAX_BYTES);
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'kilo-internal-read-proxy/1.0',
          Accept: 'application/json',
        },
        signal,
      });
    } catch {
      return encodeRouteOutput(
        signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        SENTRY_MAX_BYTES
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return encodeRouteOutput(
        mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
        SENTRY_MAX_BYTES
      );
    }

    const read = await readBoundedResponse(response, maxUpstreamBytes, startedAt + timeoutMs);
    if (!read.ok) {
      if (read.kind === 'unavailable') {
        return encodeRouteOutput(
          signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
          SENTRY_MAX_BYTES
        );
      }
      return encodeRouteOutput({ status: read.kind }, SENTRY_MAX_BYTES);
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
    }
    const parsed = projection.safeParse(value);
    if (!parsed.success) return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
    return encodeRouteOutput(
      buildResult(parsed.data, {
        status: 'ok',
        durationMs: Date.now() - startedAt,
        nextCursor: Array.isArray(parsed.data) ? nextCursor(response.headers.get('Link')) : null,
      }),
      SENTRY_MAX_BYTES
    );
  };
}
