import {
  SentryCursorSchema,
  type InternalReadProxySentryResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import type { z } from 'zod';
import type { Env } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
} from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
  utf8ByteLength,
} from '../upstream';

export const SENTRY_ORG = 'anaconda-nq';
export const SENTRY_API_BASE = 'https://sentry.io/api/0';
const SENTRY_MAX_BYTES = 2 * 1024 * 1024;
/** Upstream read cap for `full` issue events, whose payloads far exceed the projected response. */
export const SENTRY_FULL_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
const SENTRY_TIMEOUT_MS = 15_000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

type SentryRequest = {
  segments: string[];
  query?: Record<string, string | number | readonly string[] | undefined>;
};
type SentryOk = Extract<InternalReadProxySentryResult, { status: 'ok' }>;
export type SentryResponseMetadata = {
  status: 'ok';
  durationMs: number;
  nextCursor: string | null;
};
/** Response key of an array route; its envelope is built in `pageMetadata` key order. */
export type SentryArrayKey = 'projects' | 'issues' | 'events';

export function nextSentryCursor(link: string | null): string | null {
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

type PreparedSentry = { fetchImpl: typeof fetch; url: URL; token: string };

async function prepareSentry(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest
): Promise<PreparedSentry | InternalReadProxyServiceError> {
  const secret = await readRequiredProxySecret(env, 'IRP_SENTRY_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const url = new URL(`${SENTRY_API_BASE}/${request.segments.map(encodeURIComponent).join('/')}/`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (typeof value === 'string' || typeof value === 'number') {
      url.searchParams.set(key, String(value));
    } else if (value !== undefined) {
      for (const item of value) url.searchParams.append(key, item);
    }
  }
  return { fetchImpl: deps.fetch ?? fetch, url, token: secret.value };
}

function sentryExecutor(
  prepared: PreparedSentry,
  maxUpstreamBytes: number,
  handle: (bytes: Uint8Array, response: Response, startedAt: number) => RouteExecutionOutput
): RouteExecutor {
  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, SENTRY_MAX_BYTES);
    return await withTimeoutSignal(timeoutMs, signal =>
      runSentryRequest(prepared, maxUpstreamBytes, handle, startedAt, timeoutMs, signal)
    );
  };
}

async function runSentryRequest(
  prepared: PreparedSentry,
  maxUpstreamBytes: number,
  handle: (bytes: Uint8Array, response: Response, startedAt: number) => RouteExecutionOutput,
  startedAt: number,
  timeoutMs: number,
  signal: AbortSignal
): Promise<RouteExecutionOutput> {
  const { fetchImpl, url, token } = prepared;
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
  return handle(read.bytes, response, startedAt);
}

export async function connectSentry<Payload>(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest,
  projection: z.ZodType<Payload>,
  buildResult: (data: Payload, metadata: SentryResponseMetadata) => SentryOk,
  maxUpstreamBytes: number = SENTRY_MAX_BYTES,
  // Server-owned scope gate on the projected payload (e.g. resolved issue project allowlist):
  // a refused payload answers `not_found` without disclosing it.
  options?: { accept?: (data: Payload) => boolean }
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const prepared = await prepareSentry(env, deps, waitUntil, request);
  if (!('url' in prepared)) return prepared;
  return sentryExecutor(prepared, maxUpstreamBytes, (bytes, response, startedAt) => {
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(bytes));
    } catch {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
    }
    const parsed = projection.safeParse(value);
    if (!parsed.success) return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
    if (options?.accept !== undefined && !options.accept(parsed.data)) {
      return encodeRouteOutput({ status: 'not_found' }, SENTRY_MAX_BYTES);
    }
    return encodeRouteOutput(
      buildResult(parsed.data, {
        status: 'ok',
        durationMs: Date.now() - startedAt,
        nextCursor: Array.isArray(parsed.data)
          ? nextSentryCursor(response.headers.get('Link'))
          : null,
      }),
      SENTRY_MAX_BYTES
    );
  });
}

/**
 * Array route executor with element-wise bounded projection: each raw element is filtered (on
 * the raw value), projected, stringified, and charged against the exact byte length of the
 * final JSON envelope (`status`/`durationMs`/`nextCursor`/`rowCount`/`<key>` in `pageMetadata`
 * order) as it is added. The first element that would push the envelope past `SENTRY_MAX_BYTES`
 * stops the loop immediately with `response_too_large`; the remaining upstream elements are
 * never projected or redacted. Within budget, the pre-encoded envelope bytes are returned so
 * `encodeRouteOutput` does not re-stringify the result.
 */
export async function connectSentryArray<Payload>(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest,
  elementProjection: z.ZodType<Payload>,
  key: SentryArrayKey,
  options?: {
    filter?: (raw: unknown) => boolean;
    maxUpstreamBytes?: number;
  }
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const prepared = await prepareSentry(env, deps, waitUntil, request);
  if (!('url' in prepared)) return prepared;
  const filter = options?.filter;
  return sentryExecutor(
    prepared,
    options?.maxUpstreamBytes ?? SENTRY_MAX_BYTES,
    (bytes, response, startedAt) => {
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(bytes));
      } catch {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
      }
      if (!Array.isArray(value)) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
      }
      const cursor = nextSentryCursor(response.headers.get('Link'));
      const prefixHead = '{"status":"ok","durationMs":';
      const prefixTail = `,"nextCursor":${JSON.stringify(cursor)},"rowCount":`;
      const mid = `,"${key}":[`;
      // Lower bound for the final envelope (at least 1 digit for `durationMs`) so oversized
      // responses abort early without projecting later elements; final byte length is checked
      // again once `durationMs` is measured after projection completes.
      const minBaseBytes =
        utf8ByteLength(prefixHead) + 1 + utf8ByteLength(prefixTail) + utf8ByteLength(mid) + 2;
      const elementStrs: string[] = [];
      let rowCount = 0;
      let arrayBytes = 0;
      for (const raw of value) {
        if (filter !== undefined && !filter(raw)) continue;
        const parsed = elementProjection.safeParse(raw);
        if (!parsed.success) return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
        const elementStr = JSON.stringify(parsed.data);
        if (elementStr === undefined) {
          return encodeRouteOutput(UPSTREAM_UNAVAILABLE, SENTRY_MAX_BYTES);
        }
        const nextArrayBytes = arrayBytes + (rowCount === 0 ? 0 : 1) + utf8ByteLength(elementStr);
        const envelopeBytes = minBaseBytes + String(rowCount + 1).length + nextArrayBytes;
        if (envelopeBytes > SENTRY_MAX_BYTES) {
          return encodeRouteOutput({ status: 'response_too_large' }, SENTRY_MAX_BYTES);
        }
        rowCount += 1;
        elementStrs.push(elementStr);
        arrayBytes = nextArrayBytes;
      }
      const durationMs = Math.max(0, Date.now() - startedAt);
      const effectiveTail =
        filter !== undefined && rowCount === 0 ? ',"nextCursor":null,"rowCount":' : prefixTail;
      const encodedBody = encoder.encode(
        prefixHead +
          String(durationMs) +
          effectiveTail +
          String(rowCount) +
          mid +
          elementStrs.join(',') +
          ']}'
      );
      if (encodedBody.byteLength > SENTRY_MAX_BYTES) {
        return encodeRouteOutput({ status: 'response_too_large' }, SENTRY_MAX_BYTES);
      }
      return compactRouteOutput({ status: 'ok', durationMs, rowCount }, encodedBody);
    }
  );
}
