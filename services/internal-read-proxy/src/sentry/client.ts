import {
  SentryCursorSchema,
  type InternalReadProxySentryResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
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
export const SENTRY_MAX_BYTES = 2 * 1024 * 1024;
/** Upstream read cap for `full` issue events, whose payloads far exceed the projected response. */
export const SENTRY_FULL_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;
const SENTRY_TIMEOUT_MS = 15_000;
export const SentryProjectLookupSchema = z.object({
  id: z
    .union([z.string(), z.number().int().nonnegative()])
    .transform(String)
    .refine(value => /^\d{1,20}$/.test(value)),
  slug: z.string().min(1),
});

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

export type PreparedSentry = { fetchImpl: typeof fetch; url: URL; token: string };

function buildSentryUrl(request: SentryRequest): URL {
  const url = new URL(`${SENTRY_API_BASE}/${request.segments.map(encodeURIComponent).join('/')}/`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (typeof value === 'string' || typeof value === 'number') {
      url.searchParams.set(key, String(value));
    } else if (value !== undefined) {
      for (const item of value) url.searchParams.append(key, item);
    }
  }
  return url;
}

/**
 * Resolves the upstream credential once and prepares several Sentry requests for concurrent
 * execution after admission (one bundle read shared by every lookup).
 */
export async function prepareSentryRequests(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  requests: readonly SentryRequest[]
): Promise<PreparedSentry[] | InternalReadProxyServiceError> {
  const secret = await readRequiredProxySecret(env, 'IRP_SENTRY_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const fetchImpl = deps.fetch ?? fetch;
  return requests.map(request => ({
    fetchImpl,
    url: buildSentryUrl(request),
    token: secret.value,
  }));
}

async function prepareSentry(
  env: Env,
  deps: RouteDeps,
  waitUntil: (promise: Promise<unknown>) => void,
  request: SentryRequest
): Promise<PreparedSentry | InternalReadProxyServiceError> {
  const prepared = await prepareSentryRequests(env, deps, waitUntil, [request]);
  return Array.isArray(prepared) ? (prepared.at(0) ?? UPSTREAM_UNAVAILABLE) : prepared;
}

type SentryRawResponse =
  | { ok: true; bytes: Uint8Array; response: Response; startedAt: number }
  | { ok: false; refusal: InternalReadProxyServiceError };

export async function readSentryResponse(
  prepared: PreparedSentry,
  maxUpstreamBytes: number,
  hardDeadlineMs: number,
  outerSignal?: AbortSignal
): Promise<SentryRawResponse> {
  const startedAt = Date.now();
  const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
  if (timeoutMs <= 0) return { ok: false, refusal: { status: 'timeout' } };
  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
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
        const refusal: InternalReadProxyServiceError = outerSignal?.aborted
          ? UPSTREAM_UNAVAILABLE
          : signal.aborted
            ? { status: 'timeout' }
            : UPSTREAM_UNAVAILABLE;
        return { ok: false as const, refusal };
      }
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        const refusal: InternalReadProxyServiceError = outerSignal?.aborted
          ? UPSTREAM_UNAVAILABLE
          : { status: 'timeout' };
        return { ok: false as const, refusal };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const refusal = mapUpstreamStatus(response.status, response.headers.get('Retry-After'));
        return { ok: false as const, refusal };
      }
      const read = await readBoundedResponse(
        response,
        maxUpstreamBytes,
        startedAt + timeoutMs,
        signal
      );
      if (outerSignal?.aborted) {
        return { ok: false as const, refusal: UPSTREAM_UNAVAILABLE };
      }
      if (signal.aborted) {
        return { ok: false as const, refusal: { status: 'timeout' } };
      }
      if (!read.ok) {
        const refusal: InternalReadProxyServiceError =
          read.kind === 'timeout'
            ? { status: 'timeout' }
            : read.kind === 'unavailable'
              ? UPSTREAM_UNAVAILABLE
              : { status: 'response_too_large' };
        return { ok: false as const, refusal };
      }
      return { ok: true as const, bytes: read.bytes, response, startedAt };
    },
    outerSignal
  );
}

function sentryExecutor(
  prepared: PreparedSentry,
  maxUpstreamBytes: number,
  handle: (bytes: Uint8Array, response: Response, startedAt: number) => RouteExecutionOutput
): RouteExecutor {
  return async ({ hardDeadlineMs }) => {
    const raw = await readSentryResponse(prepared, maxUpstreamBytes, hardDeadlineMs);
    if (!raw.ok) return encodeRouteOutput(raw.refusal, SENTRY_MAX_BYTES);
    return handle(raw.bytes, raw.response, raw.startedAt);
  };
}

export type SentryJsonLookupResult<Payload> =
  | { ok: true; data: Payload; durationMs: number }
  | { ok: false; refusal: InternalReadProxyServiceError };

export function parseSentryJson<Payload>(
  bytes: Uint8Array,
  projection: z.ZodType<Payload>
): { ok: true; data: Payload } | { ok: false; refusal: InternalReadProxyServiceError } {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return { ok: false, refusal: UPSTREAM_UNAVAILABLE };
  }
  const parsed = projection.safeParse(value);
  if (!parsed.success) return { ok: false, refusal: UPSTREAM_UNAVAILABLE };
  return { ok: true, data: parsed.data };
}

/**
 * Resolves one typed JSON Sentry document directly, without serializing it through a route
 * response envelope. Callers map `not_found` and other refusals to their own policy.
 */
export async function lookupSentryJson<Payload>(
  prepared: PreparedSentry,
  projection: z.ZodType<Payload>,
  hardDeadlineMs: number
): Promise<SentryJsonLookupResult<Payload>> {
  const raw = await readSentryResponse(prepared, SENTRY_MAX_BYTES, hardDeadlineMs);
  if (!raw.ok) return raw;
  const parsed = parseSentryJson(raw.bytes, projection);
  if (!parsed.ok) return parsed;
  return { ok: true, data: parsed.data, durationMs: Date.now() - raw.startedAt };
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
    const parsed = parseSentryJson(bytes, projection);
    if (!parsed.ok) return encodeRouteOutput(parsed.refusal, SENTRY_MAX_BYTES);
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
 * Encodes one already-fetched Sentry array response with element-wise bounded projection: each
 * raw element is filtered (on the raw value), projected, stringified, and charged against the
 * exact byte length of the final JSON envelope (`status`/`durationMs`/`nextCursor`/`rowCount`/
 * `<key>` in `pageMetadata` order) as it is added. The first element that would push the
 * envelope past `SENTRY_MAX_BYTES` stops the loop immediately with `response_too_large`; the
 * remaining upstream elements are never projected or redacted. Within budget, the pre-encoded
 * envelope bytes are returned so `encodeRouteOutput` does not re-stringify the result.
 */
export function encodeSentryArrayResponse<Payload>(
  bytes: Uint8Array,
  response: Response,
  startedAt: number,
  elementProjection: z.ZodType<Payload>,
  key: SentryArrayKey,
  options?: { filter?: (raw: unknown) => boolean }
): RouteExecutionOutput {
  const filter = options?.filter;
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

/**
 * Array route executor with element-wise bounded projection; see
 * {@link encodeSentryArrayResponse} for the projection and byte-budget contract.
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
  return sentryExecutor(
    prepared,
    options?.maxUpstreamBytes ?? SENTRY_MAX_BYTES,
    (bytes, response, startedAt) =>
      encodeSentryArrayResponse(
        bytes,
        response,
        startedAt,
        elementProjection,
        key,
        options?.filter === undefined ? undefined : { filter: options.filter }
      )
  );
}
