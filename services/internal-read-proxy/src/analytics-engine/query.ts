import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyAeColumnSchema,
  InternalReadProxyAeSqlRequestSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { CF_ACCOUNT_ID } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type ProxyRouteDefinition,
  type RouteExecutionOutput,
} from '../routes';
import { isSensitiveOutputColumn } from '../sensitive-aliases';
import { sha256Hex } from '../token-ledger';
import {
  UPSTREAM_UNAVAILABLE,
  createMemoizedRedactor,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
  redactLiteralPreview,
  redactSensitive,
  redactSensitiveDeep,
  utf8ByteLength,
} from '../upstream';
import { applyAeLimit, guardAeSql, isAllowedAeDataset } from './sql-guard';

const AE_SQL_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql`;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export const AE_RESULT_CACHE_TTL_MS = 30_000;
export const AE_CATALOG_CACHE_TTL_MS = 5 * 60_000;
export const AE_RESULT_CACHE_MAX_ENTRIES = 64;
export const AE_RESULT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const AE_RESULT_CACHE_MAX_FLIGHTS = 64;
export const AE_MAX_FLIGHT_LIFETIME_MS = 30_000;

type AeCacheEntry = {
  expiresAtMs: number;
  byteLength: number;
  output: RouteExecutionOutput;
};

type AeFlightWaiter = (output: RouteExecutionOutput) => void;

type AeFlight = {
  key: string;
  generation: number;
  controller: AbortController;
  deadlineMs: number;
  startedAt: number;
  ttlMs: number;
  waiters: Set<AeFlightWaiter>;
  settled: boolean;
  cancelled: boolean;
};

type AeFlightRun = (
  signal: AbortSignal,
  getDeadlineMs: () => number
) => Promise<RouteExecutionOutput>;

export type AnalyticsEngineResultCacheOptions = {
  maxEntries?: number;
  maxBytes?: number;
  maxFlights?: number;
};

/**
 * Bounded in-memory cache and single-flight coordinator for Analytics Engine SQL results.
 * Entries are LRU with per-entry TTL and byte accounting; concurrent identical misses share
 * one upstream flight whose abort controller is reference-counted by active waiters.
 */
export class AnalyticsEngineResultCache {
  private readonly entries = new Map<string, AeCacheEntry>();
  private totalBytes = 0;
  private generation = 0;
  private readonly flights = new Map<string, AeFlight>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxFlights: number;

  constructor(options: AnalyticsEngineResultCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? AE_RESULT_CACHE_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? AE_RESULT_CACHE_MAX_BYTES;
    this.maxFlights = options.maxFlights ?? AE_RESULT_CACHE_MAX_FLIGHTS;
  }

  get(key: string, nowMs: number = Date.now()): RouteExecutionOutput | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs <= nowMs) {
      this.deleteEntry(key, entry);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.output;
  }

  set(key: string, output: RouteExecutionOutput, ttlMs: number, nowMs: number = Date.now()): void {
    if (this.maxEntries <= 0 || output.status !== 'ok') return;
    const encodedBody = output.encodedBody;
    const byteLength = encodedBody.byteLength;
    if (byteLength > this.maxBytes) return;
    const cachedOutput =
      encodedBody.byteOffset === 0 && encodedBody.buffer.byteLength === byteLength
        ? output
        : { ...output, encodedBody: encodedBody.slice() };
    this.pruneExpired(nowMs);
    const existing = this.entries.get(key);
    if (existing !== undefined) this.deleteEntry(key, existing);
    while (this.entries.size >= this.maxEntries || this.totalBytes + byteLength > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest[0], oldest[1]);
    }
    this.entries.set(key, {
      expiresAtMs: nowMs + ttlMs,
      byteLength,
      output: cachedOutput,
    });
    this.totalBytes += byteLength;
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.generation += 1;
      this.entries.clear();
      this.totalBytes = 0;
      for (const flight of [...this.flights.values()]) this.cancelFlight(flight);
      return;
    }
    const existing = this.entries.get(key);
    if (existing !== undefined) this.deleteEntry(key, existing);
    const flight = this.flights.get(key);
    if (flight !== undefined) this.cancelFlight(flight);
  }

  async executeFlight(
    key: string,
    options: { ttlMs: number; deadlineMs: number; startedAt: number },
    run: AeFlightRun
  ): Promise<RouteExecutionOutput> {
    const existing = this.flights.get(key);
    if (existing !== undefined) {
      if (!existing.settled && !existing.cancelled) {
        const deadlineMs = Math.min(
          options.deadlineMs,
          existing.startedAt + AE_MAX_FLIGHT_LIFETIME_MS
        );
        existing.deadlineMs = Math.max(existing.deadlineMs, deadlineMs);
        return await this.attachWaiter(existing, deadlineMs);
      }
      if (this.flights.get(key) === existing) this.flights.delete(key);
    }
    const now = Date.now();
    const deadlineMs = Math.min(options.deadlineMs, options.startedAt + AE_MAX_FLIGHT_LIFETIME_MS);
    if (deadlineMs <= now) return encodeRouteOutput({ status: 'timeout' });
    if (this.flights.size >= this.maxFlights) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    const flight: AeFlight = {
      key,
      generation: this.generation,
      controller: new AbortController(),
      deadlineMs,
      startedAt: options.startedAt,
      ttlMs: options.ttlMs,
      waiters: new Set(),
      settled: false,
      cancelled: false,
    };
    this.flights.set(key, flight);
    const waiter = this.attachWaiter(flight, deadlineMs);
    void Promise.resolve()
      .then(() => run(flight.controller.signal, () => flight.deadlineMs))
      .then(
        output => this.completeFlight(flight, output),
        () => this.completeFlight(flight, encodeRouteOutput(UPSTREAM_UNAVAILABLE))
      );
    return await waiter;
  }

  private attachWaiter(flight: AeFlight, deadlineMs: number): Promise<RouteExecutionOutput> {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      if (!flight.settled && flight.waiters.size === 0) this.cancelFlight(flight);
      return Promise.resolve(encodeRouteOutput({ status: 'timeout' }));
    }
    return new Promise(resolve => {
      let finished = false;
      const waiter: AeFlightWaiter = output => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        flight.waiters.delete(waiter);
        resolve(output);
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        flight.waiters.delete(waiter);
        if (!flight.settled && !flight.cancelled && flight.waiters.size === 0) {
          this.cancelFlight(flight);
        }
        resolve(encodeRouteOutput({ status: 'timeout' }));
      }, remaining);
      flight.waiters.add(waiter);
    });
  }

  private completeFlight(flight: AeFlight, output: RouteExecutionOutput): void {
    if (flight.settled) return;
    flight.settled = true;
    if (this.flights.get(flight.key) === flight) this.flights.delete(flight.key);
    if (!flight.cancelled && flight.generation === this.generation && output.status === 'ok') {
      this.set(flight.key, output, flight.ttlMs, Date.now());
    }
    const waiters = [...flight.waiters];
    flight.waiters.clear();
    for (const waiter of waiters) waiter(output);
  }

  private cancelFlight(flight: AeFlight): void {
    if (flight.settled || flight.cancelled) return;
    flight.cancelled = true;
    if (this.flights.get(flight.key) === flight) this.flights.delete(flight.key);
    flight.controller.abort();
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.deleteEntry(key, entry);
    }
  }

  private deleteEntry(key: string, entry: AeCacheEntry): void {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteLength);
  }
}

const analyticsEngineResultCache = new AnalyticsEngineResultCache();

export function invalidateAnalyticsEngineCache(key?: string): void {
  analyticsEngineResultCache.invalidate(key);
}

/**
 * Encodes UTF-8 text directly into a growable buffer that never exceeds `maxBytes`.
 * A single `encodeInto` pass replaces per-fragment byte-length scanning and joined copies.
 */
export class BoundedUtf8Writer {
  private readonly maxBytes: number;
  private buffer: Uint8Array;
  private length = 0;

  constructor(maxBytes: number, initialCapacity: number) {
    this.maxBytes = maxBytes;
    this.buffer = new Uint8Array(Math.min(maxBytes, Math.max(1, initialCapacity)));
  }

  get byteLength(): number {
    return this.length;
  }

  write(text: string): boolean {
    let offset = 0;
    while (offset < text.length) {
      if (this.length === this.buffer.length && !this.grow()) return false;
      const chunk = offset === 0 ? text : text.slice(offset);
      const { read, written } = encoder.encodeInto(chunk, this.buffer.subarray(this.length));
      this.length += written;
      offset += read;
      if (read < chunk.length && !this.grow()) return false;
    }
    return true;
  }

  finish(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }

  private grow(): boolean {
    if (this.buffer.length >= this.maxBytes) return false;
    const nextLength = Math.min(this.maxBytes, Math.max(this.buffer.length * 2, this.length + 1));
    const next = new Uint8Array(nextLength);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
    return true;
  }
}

const UpstreamResultSchema = z.object({
  meta: z.array(InternalReadProxyAeColumnSchema).max(INTERNAL_READ_PROXY_AE_MAX_COLUMNS),
  data: z.array(
    z.custom<Record<string, unknown>>(
      value => value !== null && typeof value === 'object' && !Array.isArray(value)
    )
  ),
});

const GuardedRequestSchema = InternalReadProxyAeSqlRequestSchema.transform((body, ctx) => {
  const query = guardAeSql(body.sql);
  if (query === null) {
    ctx.addIssue({ code: 'custom', message: 'disallowed Analytics Engine SQL' });
    return z.NEVER;
  }
  return { ...body, query };
});
type GuardedRequest = z.infer<typeof GuardedRequestSchema>;

type QueryFailureReason =
  | 'fetch_error'
  | 'body_read_failed'
  | 'invalid_utf8'
  | 'invalid_json'
  | 'schema_mismatch'
  | 'duplicate_columns'
  | 'invalid_catalog_shape'
  | 'missing_row_column'
  | 'processing_error';

function boundedErrorName(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) {
    return error.name;
  }
  return 'Error';
}

/** Structured, bounded attribution for a failed Analytics Engine query (no sensitive values). */
function logQueryFailure(
  queryKind: GuardedRequest['query']['kind'],
  reason: QueryFailureReason,
  error?: unknown
): void {
  const record: Record<string, unknown> = {
    event: 'irp.analytics_engine.query_failed',
    service: 'analytics-engine',
    operation: 'sql',
    queryKind,
    reason,
  };
  if (error !== undefined) record.error = boundedErrorName(error);
  console.error(JSON.stringify(record));
}

const DURATION_MARKER = encoder.encode('"durationMs":');

function withBodyDuration(encodedBody: Uint8Array, durationMs: number): Uint8Array {
  const last = encodedBody.byteLength - 1;
  if (last < 0 || encodedBody[last] !== 0x7d) return encodedBody;
  let markerStart = -1;
  outer: for (let i = last - DURATION_MARKER.byteLength; i >= 0; i -= 1) {
    for (let j = 0; j < DURATION_MARKER.byteLength; j += 1) {
      if (encodedBody[i + j] !== DURATION_MARKER[j]) continue outer;
    }
    markerStart = i;
    break;
  }
  if (markerStart < 0) return encodedBody;
  const digitsLength = last - (markerStart + DURATION_MARKER.byteLength);
  if (digitsLength <= 0) return encodedBody;
  const digitsStart = markerStart + DURATION_MARKER.byteLength;
  for (let i = digitsStart; i < last; i += 1) {
    const code = encodedBody[i];
    if (code < 0x30 || code > 0x39) return encodedBody;
  }
  const durationText = String(durationMs);
  if (durationText.length === digitsLength) {
    let unchanged = true;
    for (let i = 0; i < durationText.length; i += 1) {
      if (encodedBody[digitsStart + i] !== durationText.charCodeAt(i)) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return encodedBody;
  }
  const digits = encoder.encode(durationText);
  const rewritten = new Uint8Array(encodedBody.byteLength - digitsLength + digits.byteLength);
  rewritten.set(encodedBody.subarray(0, digitsStart), 0);
  rewritten.set(digits, digitsStart);
  rewritten.set(encodedBody.subarray(last), digitsStart + digits.byteLength);
  return rewritten;
}

function withElapsedDuration(
  output: RouteExecutionOutput,
  startedAt: number
): RouteExecutionOutput {
  if (output.status !== 'ok') return output;
  const durationMs = Math.max(0, Date.now() - startedAt);
  return {
    ...output,
    durationMs,
    encodedBody: withBodyDuration(output.encodedBody, durationMs),
  };
}

async function executeQuery(
  body: GuardedRequest,
  token: string,
  fetchImpl: typeof fetch,
  hardDeadlineMs: number
): Promise<RouteExecutionOutput> {
  const startedAt = Date.now();
  const timeoutMs = Math.min(body.timeoutMs ?? DEFAULT_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' });
  const deadlineMs = startedAt + timeoutMs;
  const maxRows = body.maxRows ?? INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
  const upstreamSql = applyAeLimit(body.query, maxRows);
  const cacheKey = await sha256Hex(JSON.stringify([token, body.query.kind, maxRows, upstreamSql]));
  const now = Date.now();
  if (now >= deadlineMs) return encodeRouteOutput({ status: 'timeout' });
  const cached = analyticsEngineResultCache.get(cacheKey, now);
  if (cached !== undefined) return withElapsedDuration(cached, startedAt);
  const ttlMs = body.query.kind === 'catalog' ? AE_CATALOG_CACHE_TTL_MS : AE_RESULT_CACHE_TTL_MS;
  const output = await analyticsEngineResultCache.executeFlight(
    cacheKey,
    { ttlMs, deadlineMs, startedAt },
    (signal, getDeadlineMs) =>
      executeQueryWithSignal(
        body,
        token,
        fetchImpl,
        maxRows,
        upstreamSql,
        startedAt,
        getDeadlineMs,
        signal
      )
  );
  return withElapsedDuration(output, startedAt);
}

async function executeQueryWithSignal(
  body: GuardedRequest,
  token: string,
  fetchImpl: typeof fetch,
  maxRows: number,
  upstreamSql: string,
  startedAt: number,
  getDeadlineMs: () => number,
  signal: AbortSignal
): Promise<RouteExecutionOutput> {
  const redact = createMemoizedRedactor(redactSensitive);
  const queryKind = body.query.kind;
  const isTimedOut = () => signal.aborted || Date.now() >= getDeadlineMs();
  try {
    let response: Response;
    try {
      response = await fetchImpl(AE_SQL_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${token}`,
          'user-agent': 'kilo-internal-read-proxy/1.0',
          'content-type': 'text/plain; charset=utf-8',
        },
        body: `${upstreamSql} FORMAT JSON`,
        signal,
      });
    } catch (error) {
      if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' });
      logQueryFailure(queryKind, 'fetch_error', error);
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return encodeRouteOutput(
        mapUpstreamStatus(response.status, response.headers.get('retry-after'))
      );
    }
    // The flight signal aborts only when the last waiter's deadline passes, and a joiner can
    // extend the flight deadline while the body streams, so follow the live signal instead of
    // snapshotting getDeadlineMs() here.
    const bounded = await readBoundedResponse(
      response,
      MAX_RESPONSE_BYTES,
      Number.POSITIVE_INFINITY,
      signal
    );
    if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' });
    if (!bounded.ok) {
      if (bounded.kind === 'unavailable') {
        logQueryFailure(queryKind, 'body_read_failed');
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
      }
      return encodeRouteOutput({ status: bounded.kind });
    }
    let decoded: string;
    try {
      decoded = decoder.decode(bounded.bytes);
    } catch (error) {
      if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' });
      logQueryFailure(queryKind, 'invalid_utf8', error);
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(decoded);
    } catch (error) {
      if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' });
      logQueryFailure(queryKind, 'invalid_json', error);
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    const parsed = UpstreamResultSchema.safeParse(raw);
    if (!parsed.success) {
      logQueryFailure(queryKind, 'schema_mismatch');
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    const { meta, data } = parsed.data;
    if (new Set(meta.map(column => column.name)).size !== meta.length) {
      logQueryFailure(queryKind, 'duplicate_columns');
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }
    const catalogColumn = body.query.kind === 'catalog' ? meta[0] : undefined;
    if (body.query.kind === 'catalog' && (meta.length !== 1 || catalogColumn === undefined)) {
      logQueryFailure(queryKind, 'invalid_catalog_shape');
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }

    // The allowlisted datasets are for operational counters and non-secret dimensions (such as
    // model, status, and timing). Output scrubbing is defense in depth, not a guarantee about
    // sensitive data in free-form dimensions or a substitute for keeping secrets out of telemetry.
    const sensitiveCols = meta.map(column =>
      isSensitiveOutputColumn(column.name, body.query.sensitiveNames)
    );
    const columns = meta.map(({ name, type }) => ({
      name: redact(name),
      type: redact(type),
    }));
    const writer = new BoundedUtf8Writer(MAX_RESPONSE_BYTES, bounded.bytes.byteLength);
    if (!writer.write(`{"status":"ok","columns":${JSON.stringify(columns)},"rows":[`)) {
      return encodeRouteOutput({ status: 'response_too_large' });
    }
    let visibleRows = 0;
    let rowCount = 0;
    for (const record of data) {
      if (catalogColumn !== undefined && !isAllowedAeDataset(record[catalogColumn.name])) continue;
      if (++visibleRows > maxRows) break;
      if (!meta.every(column => Object.hasOwn(record, column.name))) {
        logQueryFailure(queryKind, 'missing_row_column');
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
      }
      const row = meta.map((column, columnIndex) => {
        const value = record[column.name];
        return sensitiveCols[columnIndex] === true && value !== null && value !== undefined
          ? '[secret]'
          : redactSensitiveDeep(value, 0, redact);
      });
      if (rowCount > 0 && !writer.write(',')) {
        return encodeRouteOutput({ status: 'response_too_large' });
      }
      if (!writer.write(JSON.stringify(row))) {
        return encodeRouteOutput({ status: 'response_too_large' });
      }
      rowCount += 1;
    }
    const endedAt = Date.now();
    if (endedAt >= getDeadlineMs()) return encodeRouteOutput({ status: 'timeout' });
    const result = {
      status: 'ok' as const,
      columns,
      rowCount,
      truncated: visibleRows > maxRows,
      durationMs: Math.max(0, endedAt - startedAt),
    };
    const suffix = `],"rowCount":${rowCount},"truncated":${result.truncated},"durationMs":${result.durationMs}}`;
    if (!writer.write(suffix)) return encodeRouteOutput({ status: 'response_too_large' });
    return compactRouteOutput(result, writer.finish());
  } catch (error) {
    if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' });
    logQueryFailure(queryKind, 'processing_error', error);
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
  }
}

export const analyticsEngineRoute: ProxyRouteDefinition<'analytics-engine', GuardedRequest> = {
  service: 'analytics-engine',
  operation: 'sql',
  bodySchema: GuardedRequestSchema,
  invalidBodyMessage: 'invalid Analytics Engine SQL request or disallowed statement',
  async buildAuditMetadata({ sql, query }: GuardedRequest) {
    return {
      ...(query.target === undefined ? {} : { target: query.target }),
      requestPreview: redactLiteralPreview(query.previewSql),
      requestSha256: await sha256Hex(sql),
      requestLength: utf8ByteLength(sql),
    };
  },
  async connect(env, deps, body, waitUntil) {
    const secret = await readRequiredProxySecret(env, 'IRP_CF_AE_READ_TOKEN', { waitUntil });
    if (!secret.ok) return secret.refusal;
    const fetchImpl = deps.fetch ?? fetch;
    return ({ hardDeadlineMs }) => executeQuery(body, secret.value, fetchImpl, hardDeadlineMs);
  },
};
