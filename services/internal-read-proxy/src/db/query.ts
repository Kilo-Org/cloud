import { Buffer } from 'node:buffer';
import {
  INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MAX_COLUMNS,
  INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
  type InternalReadProxyDbExplainRequest,
  type InternalReadProxyDbExplainResult,
  type InternalReadProxyDbQueryRequest,
  type InternalReadProxyDbQueryResult,
} from '@kilocode/sts-contracts';
import pg from 'pg';
import { utf8ByteLength } from '../upstream';
import { normalizeSingleStatementSql, type NormalizedSqlResult } from './sql-sanitize';

declare module 'pg' {
  // `pg` reads `queryMode` at runtime (`pg/lib/query.js`) to force unnamed Extended Query
  // protocol without registering a named prepared statement on Hyperdrive.
  interface QueryConfig<I> {
    queryMode?: 'extended';
  }
}

export const DB_CONNECT_TIMEOUT_MS = 5_000;
export const DB_TEARDOWN_BUDGET_MS = 3_000;
export const DB_MAX_HARD_BUDGET_MS =
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS + DB_CONNECT_TIMEOUT_MS + DB_TEARDOWN_BUDGET_MS;
const MAX_SINGLE_ROW_WIRE_BYTES = 262_144; // 256 KiB text wire size per row
// Internal wrapper columns added by the bounded SELECT (`rn`, `len`, `cum`, `more`).
export const INTERNAL_QUERY_COLUMN_COUNT = 4;
// Conservative worst-case RowDescription budget per returned column (~1 KiB + envelope slack).
const ROW_DESCRIPTION_BYTES_PER_COLUMN = 1_024;
const ROW_DESCRIPTION_ENVELOPE_BYTES = 5_000;
const OVERSIZE_METADATA_BYTES_PER_COLUMN = 128;
const OVERSIZE_ESCAPE_FACTOR = 6;

export type DbWireBudgets = {
  maxQueryWireBudgetBytes: number;
  maxWireBeforeOversizeAbortBytes: number;
  maxQueryWireBytesIn: number;
  maxExplainWireBytesIn: number;
};

type DbWireBudgetLimits = {
  maxResponseBytes: number;
  maxRows: number;
  maxColumns: number;
  maxSingleRowWireBytes: number;
  internalColumnCount: number;
};

/**
 * Single pure derivation of every DB wire/socket ceiling from the shared contract limits so
 * changing row, column, response-byte, or per-row caps never leaves stale hardcoded budgets.
 */
export function computeDbWireBudgets(limits: DbWireBudgetLimits): DbWireBudgets {
  const totalColumns = limits.maxColumns + limits.internalColumnCount;
  // Cumulative server-side composite-text budget: >= 2× the JSON cap so `jsonb`/array/quoted
  // composite text formatting (~1.6× larger than compact JSON) never under-delivers, while
  // keeping Worker memory strictly bounded and letting exact JS JSON accounting decide truncation.
  const maxQueryWireBudgetBytes = limits.maxResponseBytes * 2 + limits.maxSingleRowWireBytes;
  // Conservative wire-byte threshold below which a preceding prefix cannot possibly have reached
  // the JSON cap even under worst-case 6× control-character escaping (`\u0001`) plus
  // `columnsJson` metadata and envelope overhead.
  const maxWireBeforeOversizeAbortBytes = Math.floor(
    (limits.maxResponseBytes - limits.maxColumns * OVERSIZE_METADATA_BYTES_PER_COLUMN) /
      OVERSIZE_ESCAPE_FACTOR
  );
  // Hard socket ceiling: wire budget + 1 max row + worst-case DataRow framing for every row ×
  // field × 4-byte length header + RowDescription metadata for every returned column.
  const dataRowFramingBytes = limits.maxRows * totalColumns * 4;
  const rowDescriptionBytes =
    totalColumns * ROW_DESCRIPTION_BYTES_PER_COLUMN + ROW_DESCRIPTION_ENVELOPE_BYTES;
  const maxQueryWireBytesIn =
    maxQueryWireBudgetBytes +
    limits.maxSingleRowWireBytes +
    dataRowFramingBytes +
    rowDescriptionBytes;
  const maxExplainWireBytesIn = limits.maxResponseBytes + limits.maxSingleRowWireBytes;
  return {
    maxQueryWireBudgetBytes,
    maxWireBeforeOversizeAbortBytes,
    maxQueryWireBytesIn,
    maxExplainWireBytesIn,
  };
}

const DB_WIRE_BUDGETS = computeDbWireBudgets({
  maxResponseBytes: INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES,
  maxRows: INTERNAL_READ_PROXY_DB_MAX_ROWS,
  maxColumns: INTERNAL_READ_PROXY_DB_MAX_COLUMNS,
  maxSingleRowWireBytes: MAX_SINGLE_ROW_WIRE_BYTES,
  internalColumnCount: INTERNAL_QUERY_COLUMN_COUNT,
});
export const MAX_QUERY_WIRE_BUDGET_BYTES = DB_WIRE_BUDGETS.maxQueryWireBudgetBytes;
export const MAX_WIRE_BEFORE_OVERSIZE_ABORT = DB_WIRE_BUDGETS.maxWireBeforeOversizeAbortBytes;
export const MAX_QUERY_WIRE_BYTES_IN = DB_WIRE_BUDGETS.maxQueryWireBytesIn;
export const MAX_EXPLAIN_WIRE_BYTES_IN = DB_WIRE_BUDGETS.maxExplainWireBytesIn;
type OkDbQueryResult = Extract<InternalReadProxyDbQueryResult, { status: 'ok' }>;
/** `ok` metadata without `rows`; the runtime object omits the key entirely. */
type EncodedDbQueryOkMeta = Omit<OkDbQueryResult, 'rows'> & { readonly rows?: never };
type DbQueryErrorResult = Exclude<InternalReadProxyDbQueryResult, OkDbQueryResult>;

const ENCODER = new TextEncoder();
// Canonical JSON envelope template: its keys and order define every static envelope fragment
// below so the streaming encoder cannot drift from the result schema.
const ENVELOPE_TEMPLATE = {
  status: 'ok',
  columns: [],
  rows: [],
  rowCount: 0,
  truncated: false,
  durationMs: 0,
} satisfies Record<keyof OkDbQueryResult, unknown>;
const [STATUS_KEY, COLUMNS_KEY, ROWS_KEY, ROW_COUNT_KEY, TRUNCATED_KEY, DURATION_KEY] = Object.keys(
  ENVELOPE_TEMPLATE
) as Array<keyof OkDbQueryResult>;
const envelopeKey = (key: keyof OkDbQueryResult, leading: '{' | ',' = ','): string =>
  `${leading}${JSON.stringify(key)}:`;
const ENCODED_ENVELOPE_PREFIX = ENCODER.encode(
  `${envelopeKey(STATUS_KEY, '{')}${JSON.stringify(ENVELOPE_TEMPLATE.status)}${envelopeKey(COLUMNS_KEY)}`
);
const ENCODED_ROWS_PREFIX = ENCODER.encode(`${envelopeKey(ROWS_KEY)}[`);
const ENCODED_ROWS_SUFFIX = ENCODER.encode(`],${envelopeKey(ROW_COUNT_KEY).slice(1)}`);
const ENCODED_TRUNCATED_SUFFIX = ENCODER.encode(envelopeKey(TRUNCATED_KEY));
const ENCODED_DURATION_SUFFIX = ENCODER.encode(envelopeKey(DURATION_KEY));
const ENCODED_CLOSE = ENCODER.encode('}');
const ENCODED_TRUE = ENCODER.encode('true');
const ENCODED_FALSE = ENCODER.encode('false');
const ENCODED_EMPTY_COLUMNS = ENCODER.encode('[]');
const ENCODED_COMMA = 0x2c;

type PgStreamLike = {
  on?: (event: string, listener: (chunk: Uint8Array) => void) => void;
  destroy?: (err?: Error) => void;
};

export type WireByteLimitHandle = {
  tripped: () => boolean;
  reset: () => void;
};

/**
 * Enforces an incoming wire-byte ceiling directly on the underlying `pg` TCP stream so neither
 * `/v1/db/query` nor `/v1/db/explain` (including constant-folded plans) can buffer unbounded
 * payloads into Worker memory before application-level checks run.
 *
 * Tracks `tripped` explicitly in JS because `pg-cloudflare`'s `CloudflareSocket.destroy(reason)`
 * closes the socket without propagating `reason` to `pg.Client`, which otherwise surfaces a
 * generic connection-termination error instead of HTTP 413 `response_too_large`.
 */
export function attachWireByteLimit(client: pg.Client, maxBytes: number): WireByteLimitHandle {
  // Ensure a mid-flight socket destroy only rejects the active query promise and never surfaces
  // as an unhandled EventEmitter `'error'` event on `pg.Client`.
  client.on('error', () => undefined);
  const stream = (client as unknown as { connection?: { stream?: PgStreamLike } }).connection
    ?.stream;
  let received = 0;
  let tripped = false;
  if (stream?.on && stream.destroy) {
    stream.on('data', chunk => {
      received += chunk.byteLength;
      if (!tripped && received > maxBytes) {
        tripped = true;
        stream.destroy?.(new Error('IRP_WIRE_TOO_LARGE'));
      }
    });
  }
  return {
    tripped: () => tripped,
    reset: () => {
      received = 0;
    },
  };
}

/** Opaque handle returned by the platform `setTimeout` in this runtime. */
type TimerHandle = ReturnType<typeof setTimeout>;

type HardDeadlineHandle = {
  fired: () => boolean;
  disarm: () => void;
};

/**
 * Arms a single end-to-end hard deadline timer that destroys the underlying TCP socket and ends
 * `pg.Client` strictly before the 45s per-subject concurrency lease expires. Tracks `fired` in JS
 * because `pg-cloudflare`'s `CloudflareSocket.destroy(reason)` drops `reason`.
 */
function armHardTransportDeadline(client: pg.Client, budgetMs: number): HardDeadlineHandle {
  let fired = false;
  const timer = setTimeout(
    () => {
      fired = true;
      const stream = (client as unknown as { connection?: { stream?: PgStreamLike } }).connection
        ?.stream;
      stream?.destroy?.(new Error('IRP_HARD_DEADLINE'));
      void client.end().catch(() => undefined);
    },
    Math.max(1, budgetMs)
  );
  return {
    fired: () => fired,
    disarm: () => clearTimeout(timer),
  };
}

function mapPgError(error: unknown): {
  status: 'timeout' | 'query_error' | 'response_too_large' | 'unavailable';
  code: string;
  message: string;
} {
  const err = error as { code?: unknown; message?: unknown } | null;
  const sqlState = typeof err?.code === 'string' ? err.code : '';
  const msg = typeof err?.message === 'string' ? err.message : '';

  if (
    sqlState === '57014' ||
    msg.includes('statement timeout') ||
    msg.includes('Query read timeout') ||
    msg.includes('IRP_HARD_DEADLINE')
  ) {
    return { status: 'timeout', code: sqlState || '57014', message: 'Query exceeded timeout' };
  }
  if (sqlState === '55P03') {
    return { status: 'timeout', code: sqlState, message: 'Query exceeded lock timeout' };
  }
  if (
    (sqlState === '22P02' && msg.includes('IRP_ROW_TOO_LARGE')) ||
    msg.includes('IRP_WIRE_TOO_LARGE')
  ) {
    return {
      status: 'response_too_large',
      code: 'ROW_TOO_LARGE',
      message: 'Database response exceeded the bounded wire size cap',
    };
  }
  if (sqlState === '42501') {
    return {
      status: 'query_error',
      code: sqlState,
      message: 'Permission denied for relation or column',
    };
  }
  if (sqlState === '25006') {
    return {
      status: 'query_error',
      code: sqlState,
      message: 'Write operations are forbidden in a read-only transaction',
    };
  }
  if (/^[0-9A-Z]{5}$/.test(sqlState)) {
    const classCode = sqlState.slice(0, 2);
    if (classCode === '08' || classCode === '53' || classCode === '57') {
      return { status: 'unavailable', code: sqlState, message: 'Database temporarily unavailable' };
    }
    return {
      status: 'query_error',
      code: sqlState,
      message: `Query failed with SQLSTATE ${sqlState}`,
    };
  }
  return {
    status: 'unavailable',
    code: 'DB_UNAVAILABLE',
    message: 'Database temporarily unavailable',
  };
}

type PgErrorFlags = {
  hardDeadlineFired: boolean;
  wireTripped: boolean;
};

type DbErrorResult =
  | { status: 'invalid_request'; message: string }
  | { status: 'timeout' }
  | { status: 'response_too_large' }
  | { status: 'unavailable'; retryAfterSeconds: 10 }
  | { status: 'query_error'; code: string; message: string };

/** Maps a thrown `pg` failure to the caller's result for the query and explain routes. */
function pgErrorResult(
  error: unknown,
  flags: PgErrorFlags,
  onErrorCode?: (code: string) => void
): DbErrorResult {
  if (flags.hardDeadlineFired) {
    onErrorCode?.('57014');
    return { status: 'timeout' };
  }
  if (flags.wireTripped) {
    onErrorCode?.('ROW_TOO_LARGE');
    return { status: 'response_too_large' };
  }
  const mapped = mapPgError(error);
  onErrorCode?.(mapped.code);
  if (mapped.status === 'timeout') return { status: 'timeout' };
  if (mapped.status === 'response_too_large') return { status: 'response_too_large' };
  if (mapped.status === 'unavailable') return { status: 'unavailable', retryAfterSeconds: 10 };
  return { status: 'query_error', code: mapped.code, message: mapped.message };
}

type ReadOnlyClientContext = {
  client: pg.Client;
  wireLimit: WireByteLimitHandle;
  sql: string;
  startedAt: number;
  remainingMs: () => number | null;
  destroySocket: () => void;
  runWithReadTimeout: <T>(work: () => Promise<T>) => Promise<T>;
};

/**
 * Connects one `pg.Client`, opens the read-only transaction preamble, and runs `run`. A bounded
 * `ROLLBACK` runs in `finally` only when the transaction opened and the transport is still usable
 * and within budget (it is skipped on socket teardown, hard-deadline expiry, wire-limit trips, or
 * exhausted budget), while `client.end()` always closes the client. Enforces the elapsed query
 * budget before both the preamble and `run`, and maps thrown errors via `pgErrorResult`.
 */
async function withReadOnlyClient<R>(options: {
  connectionString: string;
  input: Pick<InternalReadProxyDbQueryRequest, 'sql' | 'timeoutMs'>;
  executeOptions: ExecuteQueryOptions;
  maxWireBytes: number;
  run: (context: ReadOnlyClientContext) => Promise<R>;
}): Promise<R | DbErrorResult> {
  const normalized =
    options.executeOptions.preNormalized ?? normalizeSingleStatementSql(options.input.sql);
  if (!normalized.ok) {
    return { status: 'invalid_request', message: normalized.message };
  }
  const requestedTimeoutMs = Math.min(
    INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
    Math.max(
      INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
      options.input.timeoutMs ?? INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS
    )
  );
  const startedAt = Date.now();
  const defaultHardBudgetMs = requestedTimeoutMs + DB_CONNECT_TIMEOUT_MS + DB_TEARDOWN_BUDGET_MS;
  const hardBudgetMs =
    options.executeOptions.hardDeadlineMs !== undefined
      ? Math.min(defaultHardBudgetMs, options.executeOptions.hardDeadlineMs - startedAt)
      : defaultHardBudgetMs;
  if (hardBudgetMs <= 1_000) {
    options.executeOptions.onErrorCode?.('57014');
    return { status: 'timeout' };
  }
  const timeoutMs = Math.min(requestedTimeoutMs, Math.max(1_000, hardBudgetMs - 1_000));
  // Deliberately no `query_timeout`: pg wraps `query.callback` when it is set, which makes
  // RowDescription set `_accumulateRows` and retain every raw row. The server-side
  // `statement_timeout` from the preamble, the hard transport deadline below, and (for the
  // bounded SELECT) a per-statement deadline timer enforce the same read deadline instead.
  const client = new pg.Client({
    connectionString: options.connectionString,
    connectionTimeoutMillis: Math.min(DB_CONNECT_TIMEOUT_MS, hardBudgetMs),
  });
  let wireLimit: WireByteLimitHandle | null = null;
  let inTransaction = false;
  let socketDestroyed = false;
  let readTimeoutFired = false;
  const destroySocket = () => {
    socketDestroyed = true;
    if (!('connection' in client)) return;
    const conn: unknown = client.connection;
    if (conn === null || typeof conn !== 'object' || !('stream' in conn)) return;
    const stream = conn.stream as PgStreamLike | undefined;
    try {
      stream?.destroy?.();
    } catch {
      // Ignore teardown errors; `client.end()` closes the client in `finally`.
    }
  };
  const hardDeadline = armHardTransportDeadline(client, hardBudgetMs);
  const deadlineMs = startedAt + timeoutMs;
  const remainingMs = (): number | null => {
    const remaining = deadlineMs - Date.now();
    return remaining > 0 ? remaining : null;
  };
  const runWithReadTimeout = async <T>(work: () => Promise<T>): Promise<T> => {
    const budget = remainingMs();
    if (budget === null) {
      throw new Error('Query read timeout');
    }
    let readTimer: TimerHandle | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          readTimer = setTimeout(() => {
            readTimeoutFired = true;
            destroySocket();
            reject(new Error('Query read timeout'));
          }, budget);
        }),
      ]);
    } finally {
      clearTimeout(readTimer);
    }
  };
  try {
    await client.connect();
    const afterConnectMs = remainingMs();
    if (afterConnectMs === null) {
      options.executeOptions.onErrorCode?.('57014');
      return { status: 'timeout' };
    }
    wireLimit = attachWireByteLimit(client, options.maxWireBytes);
    // One simple-query exchange for the whole trusted preamble (was 4 sequential exchanges).
    await runWithReadTimeout(() =>
      client.query(
        `BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = '${Math.max(1, afterConnectMs)}ms'; SET LOCAL lock_timeout = '${INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS}ms'; SET LOCAL search_path = public; SET LOCAL standard_conforming_strings = on`
      )
    );
    inTransaction = true;
    if (remainingMs() === null) {
      options.executeOptions.onErrorCode?.('57014');
      return { status: 'timeout' };
    }
    return await options.run({
      client,
      wireLimit,
      sql: normalized.sql,
      startedAt,
      remainingMs,
      destroySocket,
      runWithReadTimeout,
    });
  } catch (error) {
    return pgErrorResult(
      error,
      {
        hardDeadlineFired: hardDeadline.fired() || readTimeoutFired,
        wireTripped: wireLimit?.tripped() ?? false,
      },
      options.executeOptions.onErrorCode
    );
  } finally {
    // Only issue ROLLBACK when the transaction actually opened and the transport is still
    // usable and within budget; bound it with a short timer so cleanup can never hang.
    const teardown = (async () => {
      try {
        const rollbackBudgetMs = remainingMs();
        if (
          inTransaction &&
          !socketDestroyed &&
          !hardDeadline.fired() &&
          !(wireLimit?.tripped() ?? false) &&
          rollbackBudgetMs !== null
        ) {
          let rollbackTimer: TimerHandle | undefined;
          try {
            await Promise.race([
              client.query('ROLLBACK'),
              new Promise<void>(resolve => {
                rollbackTimer = setTimeout(
                  () => {
                    destroySocket();
                    resolve();
                  },
                  Math.min(rollbackBudgetMs, 1_000)
                );
              }),
            ]);
          } catch {
            // Closing the socket below aborts the read-only transaction immediately.
          } finally {
            clearTimeout(rollbackTimer);
          }
        }
        // Bound `client.end()` too so a stuck transport cannot hold teardown forever.
        let endTimer: TimerHandle | undefined;
        try {
          await Promise.race([
            client.end(),
            new Promise<void>(resolve => {
              endTimer = setTimeout(() => {
                destroySocket();
                resolve();
              }, 1_000);
            }),
          ]);
        } catch {
          // Ignore teardown errors; the socket is already unusable.
        } finally {
          clearTimeout(endTimer);
        }
      } finally {
        hardDeadline.disarm();
      }
    })();
    const teardownComplete = teardown.catch(() => undefined);
    options.executeOptions.onTeardown?.(teardownComplete);
    const waitUntil = options.executeOptions.waitUntil;
    if (waitUntil !== undefined) {
      waitUntil(teardownComplete);
    } else {
      await teardown;
    }
  }
}

function bytesToHex(bytes: Uint8Array): string {
  if (Buffer.isBuffer(bytes)) return bytes.toString('hex');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

export function serializeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `\\x${bytesToHex(value)}`;
  return value;
}

export type ExecuteQueryOptions = {
  hardDeadlineMs?: number;
  preNormalized?: NormalizedSqlResult;
  /** Lets Worker routes finish bounded teardown after the response is returned. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Exposes the bounded teardown promise so callers can hold resources until it settles. */
  onTeardown?: (promise: Promise<unknown>) => void;
  /** Reports the bounded failure code for `query.failed` audit events without changing results. */
  onErrorCode?: (code: string) => void;
};

type ExecutedDbQueryEncoded =
  | {
      /** `ok` metadata without `rows`; the rows live only in `preEncodedBody`. */
      result: EncodedDbQueryOkMeta;
      preEncodedBody: Uint8Array;
    }
  | { result: DbQueryErrorResult; preEncodedBody?: undefined };

type ExecutedDbQueryInternal = { result: InternalReadProxyDbQueryResult } | ExecutedDbQueryEncoded;

function executeReadOnlyQueryInternal(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: ExecuteQueryOptions,
  assembleEncodedBody: false
): Promise<{ result: InternalReadProxyDbQueryResult }>;
function executeReadOnlyQueryInternal(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: ExecuteQueryOptions,
  assembleEncodedBody: true
): Promise<ExecutedDbQueryEncoded>;
async function executeReadOnlyQueryInternal(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: ExecuteQueryOptions,
  assembleEncodedBody: boolean
): Promise<ExecutedDbQueryInternal> {
  const maxRows = Math.min(
    INTERNAL_READ_PROXY_DB_MAX_ROWS,
    Math.max(1, input.maxRows ?? INTERNAL_READ_PROXY_DB_MAX_ROWS)
  );

  const ran = await withReadOnlyClient<ExecutedDbQueryInternal>({
    connectionString,
    input,
    executeOptions: options,
    maxWireBytes: MAX_QUERY_WIRE_BYTES_IN,
    run: async ({ client, sql, startedAt, remainingMs, destroySocket }) => {
      const deadlineBudgetMs = remainingMs();
      if (deadlineBudgetMs === null) {
        options.onErrorCode?.('57014');
        return { result: { status: 'timeout' } };
      }
      // Single-shot byte-budgeted SELECT using streaming WindowAgg (`ROWS UNBOUNDED PRECEDING`)
      // plus 1-row `LEAD(1) OVER ()` lookahead over unnamed Extended Query protocol: replaces up
      // to 251 sequential `FETCH 4` round-trips with 1 query while preserving the 256 KiB
      // per-row guard, 2 MiB cumulative wire/JSON cap, 1,000-row cap, and oversized lookahead
      // truncation semantics. Random unguessable aliases prevent shadowing by any user column.
      const randBytes = new Uint8Array(8);
      crypto.getRandomValues(randBytes);
      const randHex = bytesToHex(randBytes);
      const src = `_irp_s_${randHex}`;
      const inner = `_irp_i_${randHex}`;
      const sized = `_irp_z_${randHex}`;
      const outer = `_irp_o_${randHex}`;
      const rnCol = `_irp_rn_${randHex}`;
      const lenCol = `_irp_ln_${randHex}`;
      const cumCol = `_irp_cm_${randHex}`;
      const moreCol = `_irp_mr_${randHex}`;

      // `cumCol` tracks preceding wire bytes (`ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING`);
      // any oversized row contributes `MAX_QUERY_WIRE_BUDGET_BYTES + 1` so every subsequent row
      // exceeds the budget and stops immediately (guaranteeing a contiguous prefix with zero
      // omitted middle rows).
      const boundedSql =
        `SELECT ${outer}.* FROM (` +
        `SELECT ${sized}.*, ` +
        `COALESCE(SUM(CASE WHEN ${sized}.${lenCol} > ${MAX_SINGLE_ROW_WIRE_BYTES} THEN ${MAX_QUERY_WIRE_BUDGET_BYTES + 1} ELSE ${sized}.${lenCol} END) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS ${cumCol}, ` +
        `(LEAD(1) OVER () IS NOT NULL) AS ${moreCol} ` +
        `FROM (` +
        `SELECT ${inner}.*, ` +
        `ROW_NUMBER() OVER () AS ${rnCol}, ` +
        `CASE WHEN ROW_NUMBER() OVER () <= ${maxRows} THEN pg_catalog.octet_length(${inner}::text) ELSE 0 END AS ${lenCol} ` +
        `FROM (SELECT ${src}.* FROM (\n${sql}\n) AS ${src} LIMIT ${maxRows + 1}) AS ${inner}` +
        `) AS ${sized}` +
        `) AS ${outer} ` +
        `WHERE ${outer}.${rnCol} <= ${maxRows} ` +
        `AND ${outer}.${cumCol} <= ${MAX_QUERY_WIRE_BUDGET_BYTES} ` +
        `AND CAST((CASE WHEN ${outer}.${lenCol} > ${MAX_SINGLE_ROW_WIRE_BYTES} ` +
        `AND (${outer}.${rnCol} = 1 OR ${outer}.${cumCol} < ${MAX_WIRE_BEFORE_OVERSIZE_ABORT}) ` +
        `THEN 'IRP_ROW_TOO_LARGE' WHEN ${outer}.${lenCol} > ${MAX_SINGLE_ROW_WIRE_BYTES} THEN '0' ELSE '1' END) AS integer) = 1`;

      // Stream rows via an event-only `pg.Query` `'row'` listener so `pg` never accumulates an
      // intermediate raw-row array (`_accumulateRows = false`), wide `>256`-column projections
      // abort on the first RowDescription before buffering rows or tripping the socket cap, and
      // rows beyond the 2 MB JSON cap are discarded without suppressing later SQL errors.
      let userFieldCount = 0;
      let columns: Array<{ name: string; dataTypeId: number }> | null = null;
      let columnsEncoded: Uint8Array | null = null;
      let approxBytes = 0;
      const rows: unknown[][] = [];
      const rowChunks: Uint8Array[] | null = assembleEncodedBody ? [] : null;
      let emittedRowCount = 0;
      let truncated = false;
      let lastRowHasMore = false;
      let hitCap = false;
      let earlyOutcome: ExecutedDbQueryInternal | null = null;

      const initColumns = (fields: readonly pg.FieldDef[]): boolean => {
        if (columns !== null) return true;
        userFieldCount = Math.max(0, fields.length - 4);
        if (userFieldCount > INTERNAL_READ_PROXY_DB_MAX_COLUMNS) {
          earlyOutcome = {
            result: {
              status: 'query_error',
              code: 'TOO_MANY_COLUMNS',
              message: `Query returned ${userFieldCount} columns (max ${INTERNAL_READ_PROXY_DB_MAX_COLUMNS})`,
            },
          };
          return false;
        }
        columns = new Array<{ name: string; dataTypeId: number }>(userFieldCount);
        for (let i = 0; i < userFieldCount; i += 1) {
          const field = fields[i];
          columns[i] = { name: field.name, dataTypeId: field.dataTypeID };
        }
        const columnsJson = JSON.stringify(columns);
        // Reserve 128 bytes for the fixed envelope keys and integer/boolean fields.
        if (rowChunks !== null) {
          columnsEncoded = ENCODER.encode(columnsJson);
          approxBytes = columnsEncoded.byteLength + 128;
        } else {
          approxBytes = utf8ByteLength(columnsJson) + 128;
        }
        return true;
      };

      const done = Promise.withResolvers<void>();
      let settled = false;
      let queryDeadlineFired = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(queryDeadlineTimer);
        done.resolve();
      };
      const finishErr = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(queryDeadlineTimer);
        done.reject(err);
      };
      // Enforce the exact read deadline for this statement (the server-side
      // `statement_timeout` from the preamble is the backstop): destroy the socket and
      // settle as a timeout instead of pg's `query_timeout`, whose callback wrap would
      // force raw-row accumulation.
      const queryDeadlineTimer: TimerHandle = setTimeout(() => {
        queryDeadlineFired = true;
        destroySocket();
        finishErr(new Error('Query read timeout'));
      }, deadlineBudgetMs);
      // Mark the response truncated once the JSON cap trips, then drain the already
      // wire-budgeted statement without retaining further rows (`_accumulateRows` is false)
      // so any genuine PostgreSQL error or `statement_timeout` arriving later still wins
      // over truncation rather than reporting a false success.
      const tripCap = () => {
        truncated = true;
        hitCap = true;
      };
      const queryConfig: pg.QueryArrayConfig<unknown[]> = {
        text: boundedSql,
        values: [...(input.params ?? [])],
        rowMode: 'array',
        queryMode: 'extended',
      };
      // Event-only `pg.Query`: no completion callback passed to `Query` and no client
      // `query_timeout`, either of which installs `query.callback` before RowDescription
      // and makes pg set `_accumulateRows`, retaining every raw row in `result.rows`
      // despite the `'row'` listener. Settle our own promise from the events below,
      // preserving the former callback's error/truncation precedence exactly.
      const queryObj = new pg.Query<unknown[]>(queryConfig);
      queryObj.on('error', err => {
        if (earlyOutcome !== null) {
          finishOk();
          return;
        }
        if (queryDeadlineFired) {
          finishErr(new Error('Query read timeout'));
          return;
        }
        if (hitCap && emittedRowCount > 0 && mapPgError(err).status === 'response_too_large') {
          finishOk();
          return;
        }
        finishErr(err);
      });
      queryObj.on('end', endResult => {
        if (settled) return;
        if (earlyOutcome === null) {
          initColumns(endResult.fields);
        }
        finishOk();
      });
      queryObj.on('row', (rawRow: unknown[], result?: pg.ResultBuilder<unknown[]>) => {
        if (earlyOutcome !== null || hitCap) return;
        if (result && !initColumns(result.fields)) {
          destroySocket();
          finishOk();
          return;
        }
        // Defense-in-depth contiguity guard: never silently skip a missing middle row.
        if (Number(rawRow[userFieldCount]) !== emittedRowCount + 1) {
          tripCap();
          return;
        }
        const hasMore = Boolean(rawRow[userFieldCount + 3]);
        const serializedRow = new Array<unknown>(userFieldCount);
        for (let c = 0; c < userFieldCount; c += 1) {
          serializedRow[c] = serializeCell(rawRow[c]);
        }
        const rowJson = JSON.stringify(serializedRow);
        if (rowChunks !== null) {
          // Encoded mode: encode each row fragment once and account from its byteLength;
          // no UTF-16 row strings are retained and no second full-body encode occurs.
          const rowChunk = ENCODER.encode(rowJson);
          const rowBytes = rowChunk.byteLength + 1;
          if (approxBytes + rowBytes > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
            if (emittedRowCount === 0) {
              options.onErrorCode?.('ROW_TOO_LARGE');
              earlyOutcome = { result: { status: 'response_too_large' } };
              destroySocket();
              finishOk();
              return;
            }
            tripCap();
            return;
          }
          emittedRowCount += 1;
          rowChunks.push(rowChunk);
          approxBytes += rowBytes;
        } else {
          const rowBytes = utf8ByteLength(rowJson) + 1;
          if (approxBytes + rowBytes > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
            if (emittedRowCount === 0) {
              options.onErrorCode?.('ROW_TOO_LARGE');
              earlyOutcome = { result: { status: 'response_too_large' } };
              destroySocket();
              finishOk();
              return;
            }
            tripCap();
            return;
          }
          emittedRowCount += 1;
          rows.push(serializedRow);
          approxBytes += rowBytes;
        }
        lastRowHasMore = hasMore;
      });
      client.query(queryObj);
      await done.promise;

      if (earlyOutcome !== null) {
        return earlyOutcome;
      }

      if (remainingMs() === null) {
        options.onErrorCode?.('57014');
        return { result: { status: 'timeout' } };
      }

      if (!hitCap && lastRowHasMore) {
        truncated = true;
      }

      const finalColumns = columns ?? [];
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (rowChunks !== null) {
        const colsChunk = columnsEncoded ?? ENCODED_EMPTY_COLUMNS;
        // Only dynamic numeric/boolean fields are encoded per response; all static envelope
        // fragments and every row/columns chunk are already UTF-8 bytes.
        const rowCountChunk = ENCODER.encode(String(emittedRowCount));
        const truncatedChunk = truncated ? ENCODED_TRUE : ENCODED_FALSE;
        const durationChunk = ENCODER.encode(String(durationMs));
        let totalBytes =
          ENCODED_ENVELOPE_PREFIX.byteLength +
          colsChunk.byteLength +
          ENCODED_ROWS_PREFIX.byteLength +
          ENCODED_ROWS_SUFFIX.byteLength +
          rowCountChunk.byteLength +
          ENCODED_TRUNCATED_SUFFIX.byteLength +
          truncatedChunk.byteLength +
          ENCODED_DURATION_SUFFIX.byteLength +
          durationChunk.byteLength +
          ENCODED_CLOSE.byteLength;
        for (let i = 0; i < rowChunks.length; i += 1) {
          totalBytes += rowChunks[i].byteLength;
        }
        if (rowChunks.length > 0) {
          totalBytes += rowChunks.length - 1; // comma separators between encoded rows
        }
        if (totalBytes > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
          options.onErrorCode?.('ROW_TOO_LARGE');
          return { result: { status: 'response_too_large' } };
        }
        const preEncodedBody = new Uint8Array(totalBytes);
        let offset = 0;
        const write = (chunk: Uint8Array): void => {
          preEncodedBody.set(chunk, offset);
          offset += chunk.byteLength;
        };
        write(ENCODED_ENVELOPE_PREFIX);
        write(colsChunk);
        write(ENCODED_ROWS_PREFIX);
        for (let i = 0; i < rowChunks.length; i += 1) {
          if (i > 0) {
            preEncodedBody[offset] = ENCODED_COMMA;
            offset += 1;
          }
          write(rowChunks[i]);
        }
        write(ENCODED_ROWS_SUFFIX);
        write(rowCountChunk);
        write(ENCODED_TRUNCATED_SUFFIX);
        write(truncatedChunk);
        write(ENCODED_DURATION_SUFFIX);
        write(durationChunk);
        write(ENCODED_CLOSE);
        return {
          result: {
            status: 'ok',
            columns: finalColumns,
            rowCount: emittedRowCount,
            truncated,
            durationMs,
          },
          preEncodedBody,
        };
      }
      return {
        result: {
          status: 'ok',
          columns: finalColumns,
          rows,
          rowCount: emittedRowCount,
          truncated,
          durationMs,
        },
      };
    },
  });

  return 'result' in ran ? ran : { result: ran };
}

/**
 * Executes a single read-only parameterized SQL query against the Hyperdrive read-replica pool:
 * - Single-statement + forbidden-function/locking pre-check + unnamed PostgreSQL extended-protocol Parse.
 * - Mandatory `BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`, `SET LOCAL lock_timeout`.
 * - Server-side per-row size guard (`octet_length <= 256 KiB`) and streaming `WindowAgg` cumulative
 *   wire-byte budget (`ROWS UNBOUNDED PRECEDING` + 1-row `LEAD` lookahead) return the bounded
 *   prefix in a single round-trip while enforcing the 1,000-row and 2 MB response caps.
 * - Issues a bounded `ROLLBACK` in `finally` only when the transaction opened and the transport is
 *   still usable and within budget (skipped on socket teardown, hard-deadline expiry, wire-limit
 *   trips, or exhausted budget); always closes the client in `finally`.
 */
export async function executeReadOnlyQuery(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: ExecuteQueryOptions = {}
): Promise<InternalReadProxyDbQueryResult> {
  return (await executeReadOnlyQueryInternal(connectionString, input, options, false)).result;
}

/**
 * Same execution path as `executeReadOnlyQuery`, returning the single-pass encoded JSON body
 * assembled directly from the per-row byte-accounting fragments (zero second stringify pass).
 */
export async function executeReadOnlyQueryEncoded(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: ExecuteQueryOptions = {}
): Promise<ExecutedDbQueryEncoded> {
  return await executeReadOnlyQueryInternal(connectionString, input, options, true);
}

/**
 * Runs non-executing `EXPLAIN (FORMAT JSON)` inside a read-only transaction with bounded timeouts.
 * Never permits `EXPLAIN ANALYZE`.
 */
export async function executeReadOnlyExplain(
  connectionString: string,
  input: InternalReadProxyDbExplainRequest,
  options: ExecuteQueryOptions = {}
): Promise<InternalReadProxyDbExplainResult> {
  return await withReadOnlyClient<InternalReadProxyDbExplainResult>({
    connectionString,
    input,
    executeOptions: options,
    maxWireBytes: MAX_EXPLAIN_WIRE_BYTES_IN,
    run: async ({ client, remainingMs, runWithReadTimeout, sql, startedAt }) => {
      const explained = await runWithReadTimeout(() =>
        client.query<Record<string, unknown>>({
          text: `EXPLAIN (FORMAT JSON) ${sql}`,
          values: [...(input.params ?? [])],
          queryMode: 'extended',
        })
      );
      if (remainingMs() === null) {
        options.onErrorCode?.('57014');
        return { status: 'timeout' };
      }
      const firstRow = explained.rows[0];
      const plan: unknown = firstRow === undefined ? null : (firstRow['QUERY PLAN'] ?? null);
      return {
        status: 'ok',
        plan,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    },
  });
}
