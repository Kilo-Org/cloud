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
  hardDeadlineMs: number | (() => number),
  outerSignal?: AbortSignal
): Promise<SentryRawResponse> {
  const startedAt = Date.now();
  const initialTimeoutMs = Math.min(
    SENTRY_TIMEOUT_MS,
    (typeof hardDeadlineMs === 'function' ? hardDeadlineMs() : hardDeadlineMs) - startedAt - 1
  );
  if (initialTimeoutMs <= 0) return { ok: false, refusal: { status: 'timeout' } };
  // A deadline provider can be extended while the request is in flight (e.g. a shared
  // single-flight joined by a waiter with a longer budget). The caller's signal enforces that
  // exact deadline; the local timer only bounds the attempt.
  const timeoutMs = typeof hardDeadlineMs === 'function' ? SENTRY_TIMEOUT_MS : initialTimeoutMs;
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
      // For a deadline provider the dynamic deadline is enforced by `outerSignal` (re-armed when
      // a shared flight is extended), so the body read is bounded only by this attempt's timer.
      const read = await readBoundedResponse(
        response,
        maxUpstreamBytes,
        typeof hardDeadlineMs === 'function' ? startedAt + timeoutMs : hardDeadlineMs,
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
 *
 * When `options.filter` is supplied and no rows remain (`rowCount === 0`), `nextCursor` is
 * forced to `null` even if the upstream `Link` header advertises a `rel="next"; results="true"`
 * cursor. This fires both when the filter dropped every upstream element and when the upstream
 * array was already empty while a filter is active. Filtered callers (`projects.list` and
 * `issues.list`) pass `options.filter` and therefore emit `nextCursor: null` on empty retained
 * pages, while unfiltered callers (`issue.events`) omit `options.filter` and preserve the
 * parsed upstream `Link` cursor. `minBaseBytes` is computed from the unfiltered `prefixTail`, so
 * substituting `"nextCursor":null` can only keep or reduce the encoded envelope size and does
 * not weaken the `SENTRY_MAX_BYTES` budget check.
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
  // Filtered-empty pages must not advertise a continuation cursor derived from the upstream
  // `Link` header; unfiltered callers keep `prefixTail` with the parsed upstream cursor.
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

export const SENTRY_PROJECT_ID_CACHE_TTL_MS = 5 * 60_000;
export const SENTRY_PROJECT_ID_CACHE_MAX_ENTRIES = 100;
const SENTRY_PROJECT_LOOKUP_MAX_BYTES = 4 * 1024 * 1024;

type SentryProjectIdCacheEntry = {
  expiresAt: number;
  id: string | null;
  writeGeneration: number;
};

type SentryProjectIdFlight = {
  cacheNegative: boolean;
  controller: AbortController;
  deadlineMs: number;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
  promise: Promise<SentryProjectIdsOutcome>;
  settled: boolean;
  slugs: readonly string[];
  startedAt: number;
  waiters: number;
  writeGeneration: number;
};

export type SentryProjectIdsOutcome =
  | { idsBySlug: ReadonlyMap<string, string>; ok: true }
  | { error: InternalReadProxyServiceError; ok: false };

export type SentryProjectIdCacheArgs = {
  allowedProjects: ReadonlySet<string>;
  cacheNegative?: boolean;
  deadlineMs: number;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  token: string;
};

type SentryProjectLookupOutcome =
  | { id: string; kind: 'found'; slug: string }
  | { kind: 'missing'; slug: string }
  | { kind: 'aborted' };

async function fetchSentryProjectIds(args: {
  deadlineMs: () => number;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  slugs: readonly string[];
  token: string;
}): Promise<SentryProjectIdsOutcome> {
  if (args.slugs.length === 0) return { idsBySlug: new Map(), ok: true };
  if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(args.outerSignal.reason);
  args.outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  let fatalError: InternalReadProxyServiceError | undefined;
  const abortWithFatal = (error: InternalReadProxyServiceError): void => {
    fatalError ??= error;
    controller.abort();
  };
  try {
    const outcomes = await Promise.all(
      args.slugs.map(async (slug): Promise<SentryProjectLookupOutcome> => {
        if (fatalError !== undefined || controller.signal.aborted) return { kind: 'aborted' };
        const prepared: PreparedSentry = {
          fetchImpl: args.fetchImpl,
          url: buildSentryUrl({ segments: ['projects', SENTRY_ORG, slug] }),
          token: args.token,
        };
        const raw = await readSentryResponse(
          prepared,
          SENTRY_PROJECT_LOOKUP_MAX_BYTES,
          () => args.deadlineMs(),
          controller.signal
        );
        if (fatalError !== undefined) return { kind: 'aborted' };
        if (!raw.ok) {
          if (raw.refusal.status === 'not_found') return { kind: 'missing', slug };
          abortWithFatal(raw.refusal);
          return { kind: 'aborted' };
        }
        const parsed = parseSentryJson(raw.bytes, SentryProjectLookupSchema);
        if (!parsed.ok) {
          abortWithFatal(parsed.refusal);
          return { kind: 'aborted' };
        }
        if (parsed.data.slug !== slug) {
          abortWithFatal(UPSTREAM_UNAVAILABLE);
          return { kind: 'aborted' };
        }
        return { id: parsed.data.id, kind: 'found', slug };
      })
    );
    if (fatalError !== undefined) return { error: fatalError, ok: false };
    if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
    const idsBySlug = new Map<string, string>();
    for (const outcome of outcomes) {
      if (outcome.kind === 'found') idsBySlug.set(outcome.slug, outcome.id);
    }
    return { idsBySlug, ok: true };
  } finally {
    args.outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Bounded LRU + TTL cache for Sentry project slug-to-ID mappings, with generation-checked
 * single-flight refreshes so concurrent misses for the same slug set coalesce, already-cached
 * slugs are never refetched, and invalidated entries cannot be repopulated by late flights.
 */
export class SentryProjectIdCache {
  private readonly entries = new Map<string, SentryProjectIdCacheEntry>();
  private readonly flights = new Map<string, SentryProjectIdFlight>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private generation = 0;
  private writeGeneration = 0;

  constructor(options: { maxEntries?: number; now?: () => number; ttlMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? SENTRY_PROJECT_ID_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? SENTRY_PROJECT_ID_CACHE_MAX_ENTRIES;
  }

  invalidate(slug?: string): void {
    this.generation += 1;
    if (slug === undefined) {
      this.entries.clear();
    } else {
      this.entries.delete(slug);
    }
  }

  async resolve(args: SentryProjectIdCacheArgs): Promise<SentryProjectIdsOutcome> {
    const slugs = [...args.allowedProjects].sort();
    if (slugs.length === 0) return { idsBySlug: new Map(), ok: true };
    if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
    const cacheNegative = args.cacheNegative === true;
    const { idsBySlug: cachedIds, missing } = this.readCached(slugs, cacheNegative);
    if (missing.length === 0) return { idsBySlug: cachedIds, ok: true };
    const now = this.now();
    if (args.deadlineMs <= now + 1) return { error: { status: 'timeout' }, ok: false };
    // Flights are scoped by negative-caching policy so a route cannot silently strip or inherit
    // it through a shared flight; per-entry write generations keep a stale negative flight from
    // overwriting a positive entry written concurrently by another flight.
    const key = `${cacheNegative ? 'negative' : 'positive'}\u0000${missing.join('\u0000')}`;
    let flight = this.flights.get(key);
    if (flight === undefined) {
      const created: SentryProjectIdFlight = {
        cacheNegative,
        controller: new AbortController(),
        deadlineMs: Math.min(args.deadlineMs, now + SENTRY_TIMEOUT_MS),
        deadlineTimer: undefined,
        generation: this.generation,
        promise: Promise.resolve({ error: UPSTREAM_UNAVAILABLE, ok: false }),
        settled: false,
        slugs: missing,
        startedAt: now,
        waiters: 0,
        writeGeneration: this.writeGeneration,
      };
      this.flights.set(key, created);
      this.armDeadlineTimer(created, key);
      created.promise = this.executeFlight(created, key, args);
      flight = created;
    } else {
      this.extendFlightDeadline(flight, key, args.deadlineMs);
    }
    const outcome = await this.awaitFlight(flight, key, args);
    if (!outcome.ok) return outcome;
    const idsBySlug = new Map<string, string>(cachedIds);
    for (const [slug, id] of outcome.idsBySlug) idsBySlug.set(slug, id);
    return { idsBySlug, ok: true };
  }

  private capFlightDeadline(flight: SentryProjectIdFlight, deadlineMs: number): number {
    return Math.min(deadlineMs, flight.startedAt + SENTRY_TIMEOUT_MS);
  }

  private extendFlightDeadline(
    flight: SentryProjectIdFlight,
    key: string,
    deadlineMs: number
  ): void {
    const capped = this.capFlightDeadline(flight, deadlineMs);
    if (capped <= flight.deadlineMs) return;
    flight.deadlineMs = capped;
    this.armDeadlineTimer(flight, key);
  }

  private armDeadlineTimer(flight: SentryProjectIdFlight, key: string): void {
    if (flight.deadlineTimer !== undefined) {
      clearTimeout(flight.deadlineTimer);
      flight.deadlineTimer = undefined;
    }
    if (flight.settled || flight.controller.signal.aborted) return;
    const delayMs = Math.max(0, flight.deadlineMs - this.now());
    flight.deadlineTimer = setTimeout(() => {
      flight.deadlineTimer = undefined;
      if (flight.settled || flight.controller.signal.aborted) return;
      flight.controller.abort();
      if (this.flights.get(key) === flight) this.flights.delete(key);
    }, delayMs);
  }

  private clearDeadlineTimer(flight: SentryProjectIdFlight): void {
    if (flight.deadlineTimer === undefined) return;
    clearTimeout(flight.deadlineTimer);
    flight.deadlineTimer = undefined;
  }

  private async executeFlight(
    flight: SentryProjectIdFlight,
    key: string,
    args: SentryProjectIdCacheArgs
  ): Promise<SentryProjectIdsOutcome> {
    let outcome: SentryProjectIdsOutcome;
    try {
      outcome = await fetchSentryProjectIds({
        deadlineMs: () => flight.deadlineMs,
        fetchImpl: args.fetchImpl,
        outerSignal: flight.controller.signal,
        slugs: flight.slugs,
        token: args.token,
      });
    } catch {
      outcome = {
        error: flight.controller.signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        ok: false,
      };
    }
    this.clearDeadlineTimer(flight);
    if (!outcome.ok && flight.controller.signal.aborted) {
      outcome = { error: { status: 'timeout' }, ok: false };
    }
    // A flight canceled because its last waiter left or its deadline fired must not mutate cache
    // state; failed batches also leave existing cached entries and pending writes untouched.
    if (!flight.controller.signal.aborted && outcome.ok && this.generation === flight.generation) {
      const now = this.now();
      for (const slug of flight.slugs) {
        const id = outcome.idsBySlug.get(slug);
        if (id !== undefined) {
          this.setEntry(slug, id, now);
        } else if (flight.cacheNegative) {
          const existing = this.entries.get(slug);
          const overwritePositive =
            existing !== undefined &&
            existing.expiresAt > now &&
            existing.id !== null &&
            existing.writeGeneration > flight.writeGeneration;
          if (!overwritePositive) this.setEntry(slug, null, now);
        }
      }
    }
    flight.settled = true;
    if (this.flights.get(key) === flight) this.flights.delete(key);
    return outcome;
  }

  private async awaitFlight(
    flight: SentryProjectIdFlight,
    key: string,
    args: SentryProjectIdCacheArgs
  ): Promise<SentryProjectIdsOutcome> {
    const outerSignal = args.outerSignal;
    flight.waiters += 1;
    return await new Promise<SentryProjectIdsOutcome>(resolve => {
      let finished = false;
      let waiterTimer: ReturnType<typeof setTimeout> | undefined;
      const leave = () => {
        if (finished) return false;
        finished = true;
        outerSignal.removeEventListener('abort', onAbort);
        if (waiterTimer !== undefined) {
          clearTimeout(waiterTimer);
          waiterTimer = undefined;
        }
        flight.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (flight.waiters === 0 && !flight.settled) {
          flight.controller.abort();
          this.clearDeadlineTimer(flight);
          if (this.flights.get(key) === flight) this.flights.delete(key);
        }
        resolve({ error: { status: 'timeout' }, ok: false });
      };
      if (outerSignal.aborted) {
        onAbort();
        return;
      }
      outerSignal.addEventListener('abort', onAbort, { once: true });
      waiterTimer = setTimeout(onAbort, Math.max(0, args.deadlineMs - this.now()));
      void flight.promise.then(outcome => {
        if (!leave()) return;
        resolve(outcome);
      });
    });
  }

  private readCached(
    slugs: readonly string[],
    cacheNegative: boolean
  ): {
    idsBySlug: Map<string, string>;
    missing: string[];
  } {
    const now = this.now();
    const idsBySlug = new Map<string, string>();
    const missing: string[] = [];
    const hits: { entry: SentryProjectIdCacheEntry; slug: string }[] = [];
    for (const slug of slugs) {
      const entry = this.entries.get(slug);
      if (entry === undefined || entry.expiresAt <= now) {
        if (entry !== undefined) this.entries.delete(slug);
        missing.push(slug);
        continue;
      }
      if (entry.id === null && !cacheNegative) {
        missing.push(slug);
        continue;
      }
      hits.push({ entry, slug });
      if (entry.id !== null) idsBySlug.set(slug, entry.id);
    }
    for (const { entry, slug } of hits) {
      this.entries.delete(slug);
      this.entries.set(slug, entry);
    }
    return { idsBySlug, missing };
  }

  private setEntry(slug: string, id: string | null, now: number): void {
    this.writeGeneration += 1;
    this.entries.delete(slug);
    this.entries.set(slug, {
      expiresAt: now + this.ttlMs,
      id,
      writeGeneration: this.writeGeneration,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

const sentryProjectIdCache = new SentryProjectIdCache();

export function invalidateSentryProjectIdCache(slug?: string): void {
  sentryProjectIdCache.invalidate(slug);
}

export async function resolveSentryProjectIds(
  args: SentryProjectIdCacheArgs
): Promise<SentryProjectIdsOutcome> {
  return await sentryProjectIdCache.resolve(args);
}
