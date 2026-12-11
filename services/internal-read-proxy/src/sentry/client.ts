import {
  SentryCursorSchema,
  type InternalReadProxySentryResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import type { Env } from '../env';
import type { RouteDeps, RouteExecutor, RouteExecutionOutput } from '../routes';
import { mapUpstreamStatus, readBoundedResponse, readProxySecret } from '../upstream';

export const SENTRY_ORG = 'anaconda-nq';
const SENTRY_API_BASE = 'https://sentry.io/api/0';
const SENTRY_MAX_BYTES = 2 * 1024 * 1024;
const SENTRY_TIMEOUT_MS = 15_000;

const UNAVAILABLE: InternalReadProxyServiceError = { status: 'unavailable', retryAfterSeconds: 10 };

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

function executionOutput(result: InternalReadProxySentryResult): RouteExecutionOutput {
  const bytesOut = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (bytesOut > SENTRY_MAX_BYTES) {
    const refusal = { status: 'response_too_large' } as const;
    return { result: refusal, bytesOut: JSON.stringify(refusal).length };
  }
  return { result, bytesOut };
}

export async function connectSentry<Payload>(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest,
  projection: z.ZodType<Payload>,
  buildResult: (data: Payload, metadata: SentryResponseMetadata) => SentryOk
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  let token: string | null;
  try {
    token = await readProxySecret(env, 'IRP_SENTRY_READ_TOKEN', { waitUntil });
  } catch {
    return UNAVAILABLE;
  }
  if (!token) return { status: 'not_configured' };
  const fetchImpl = deps.fetch ?? fetch;
  const url = new URL(`${SENTRY_API_BASE}/${request.segments.map(encodeURIComponent).join('/')}/`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
    if (timeoutMs <= 0) return executionOutput({ status: 'timeout' });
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
      return executionOutput(signal.aborted ? { status: 'timeout' } : UNAVAILABLE);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return executionOutput(
        mapUpstreamStatus(response.status, response.headers.get('Retry-After'))
      );
    }

    const read = await readBoundedResponse(response, SENTRY_MAX_BYTES, startedAt + timeoutMs);
    if (!read.ok) {
      if (read.kind === 'unavailable') {
        return executionOutput(signal.aborted ? { status: 'timeout' } : UNAVAILABLE);
      }
      return executionOutput({ status: read.kind });
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      return executionOutput(UNAVAILABLE);
    }
    const parsed = projection.safeParse(value);
    if (!parsed.success) return executionOutput(UNAVAILABLE);
    return executionOutput(
      buildResult(parsed.data, {
        status: 'ok',
        durationMs: Date.now() - startedAt,
        nextCursor: Array.isArray(parsed.data) ? nextCursor(response.headers.get('Link')) : null,
      })
    );
  };
}
