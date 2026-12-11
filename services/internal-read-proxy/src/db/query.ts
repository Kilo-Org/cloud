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
import { normalizeSingleStatementSql } from './sql-sanitize';

const CONNECT_TIMEOUT_MS = 5_000;
const CURSOR_NAME = 'irp_cursor';
const FETCH_BATCH_ROWS = 4;
const MAX_SINGLE_ROW_WIRE_BYTES = 262_144; // 256 KiB text wire size -> FETCH 4 <= 1 MiB
const MAX_SINGLE_FETCH_WIRE_BYTES = 1_572_864; // 1.5 MiB per-FETCH socket cap (leaves headroom above 4 x 256 KiB)
const MAX_EXPLAIN_WIRE_BYTES_IN = INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES + 262_144; // ~2.25 MiB EXPLAIN socket cap
const ENCODER = new TextEncoder();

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

/** Maps a thrown `pg` failure to the caller's result for the query and explain routes. */
function pgErrorResult<R>(
  error: unknown,
  flags: PgErrorFlags,
  results: {
    timeout: R;
    responseTooLarge: R;
    unavailable: R;
    queryError: (code: string, message: string) => R;
  }
): R {
  if (flags.hardDeadlineFired) return results.timeout;
  if (flags.wireTripped) return results.responseTooLarge;
  const mapped = mapPgError(error);
  if (mapped.status === 'timeout') return results.timeout;
  if (mapped.status === 'response_too_large') return results.responseTooLarge;
  if (mapped.status === 'unavailable') return results.unavailable;
  return results.queryError(mapped.code, mapped.message);
}

type ReadOnlyClientContext = {
  client: pg.Client;
  wireLimit: WireByteLimitHandle;
  remainingMs: () => number | null;
};

/**
 * Connects one `pg.Client`, opens the read-only transaction preamble, runs `run`, and always
 * rolls back and closes the client. Errors from connect, the preamble, or `run` go to `onError`.
 */
async function withReadOnlyClient<R>(options: {
  connectionString: string;
  startedAt: number;
  timeoutMs: number;
  hardBudgetMs: number;
  statementTimeoutMs: (remainingMs: number) => number;
  maxWireBytes: number;
  run: (context: ReadOnlyClientContext) => Promise<R>;
  onError: (error: unknown, flags: PgErrorFlags) => R;
}): Promise<R> {
  const client = new pg.Client({
    connectionString: options.connectionString,
    connectionTimeoutMillis: Math.min(CONNECT_TIMEOUT_MS, options.hardBudgetMs),
    query_timeout: options.timeoutMs + 2_000,
  });
  let wireLimit: WireByteLimitHandle | null = null;
  const hardDeadline = armHardTransportDeadline(client, options.hardBudgetMs);
  const deadlineMs = options.startedAt + options.timeoutMs;
  const remainingMs = (): number | null => {
    const remaining = deadlineMs - Date.now();
    return remaining > 0 ? remaining : null;
  };
  try {
    await client.connect();
    wireLimit = attachWireByteLimit(client, options.maxWireBytes);
    // One simple-query exchange for the whole trusted preamble (was 4 sequential exchanges).
    await client.query(
      `BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = '${Math.max(1, options.statementTimeoutMs(remainingMs() ?? 1))}ms'; SET LOCAL lock_timeout = '${INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS}ms'; SET LOCAL search_path = public; SET LOCAL standard_conforming_strings = on`
    );
    return await options.run({ client, wireLimit, remainingMs });
  } catch (error) {
    return options.onError(error, {
      hardDeadlineFired: hardDeadline.fired(),
      wireTripped: wireLimit?.tripped() ?? false,
    });
  } finally {
    // Skip ROLLBACK round-trip if past query timeout; closing the socket aborts the RO tx immediately.
    if (!hardDeadline.fired() && Date.now() - options.startedAt < options.timeoutMs) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    await client.end().catch(() => undefined);
    hardDeadline.disarm();
  }
}

function serializeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) {
    let hex = '\\x';
    for (let i = 0; i < value.length; i += 1) {
      hex += value[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return value;
}

/**
 * Executes a single read-only parameterized SQL query against the Hyperdrive read-replica pool:
 * - Single-statement + forbidden-function/locking pre-check + PostgreSQL extended-protocol Parse.
 * - Mandatory `BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`, `SET LOCAL lock_timeout`.
 * - Server-side per-row size guard (`pg_column_size(_irp_q) <= 2 MB`) prevents a single giant cell
 *   from exhausting Worker isolate memory before bytes leave PostgreSQL.
 * - Bounded 50-row cursor `FETCH` loop enforces the 1,000-row and 2 MB serialized response caps
 *   without buffering 1,001 unbounded rows at once.
 * - Always executes `ROLLBACK` and closes the client in `finally`.
 */
export async function executeReadOnlyQuery(
  connectionString: string,
  input: InternalReadProxyDbQueryRequest,
  options: { hardDeadlineMs?: number } = {}
): Promise<InternalReadProxyDbQueryResult> {
  const normalized = normalizeSingleStatementSql(input.sql);
  if (!normalized.ok) {
    return {
      status: 'invalid_request',
      message: normalized.message,
    };
  }

  const requestedTimeoutMs = Math.min(
    INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
    Math.max(
      INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
      input.timeoutMs ?? INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS
    )
  );
  const maxRows = Math.min(
    INTERNAL_READ_PROXY_DB_MAX_ROWS,
    Math.max(1, input.maxRows ?? INTERNAL_READ_PROXY_DB_MAX_ROWS)
  );

  const startedAt = Date.now();
  const defaultHardBudgetMs = requestedTimeoutMs + CONNECT_TIMEOUT_MS + 3_000;
  const hardBudgetMs =
    options.hardDeadlineMs !== undefined
      ? Math.min(defaultHardBudgetMs, options.hardDeadlineMs - startedAt)
      : defaultHardBudgetMs;
  if (hardBudgetMs <= 1_000) {
    return { status: 'timeout' };
  }
  const timeoutMs = Math.min(requestedTimeoutMs, Math.max(1_000, hardBudgetMs - 1_000));

  return await withReadOnlyClient<InternalReadProxyDbQueryResult>({
    connectionString,
    startedAt,
    timeoutMs,
    hardBudgetMs,
    statementTimeoutMs: remainingMs => remainingMs,
    maxWireBytes: MAX_SINGLE_FETCH_WIRE_BYTES,
    onError: (error, flags) =>
      pgErrorResult(error, flags, {
        timeout: { status: 'timeout' },
        responseTooLarge: { status: 'response_too_large' },
        unavailable: { status: 'unavailable', retryAfterSeconds: 10 },
        queryError: (code, message) => ({ status: 'query_error', code, message }),
      }),
    run: async ({ client, wireLimit, remainingMs }) => {
      // Wrap user SELECT on its own line (so trailing `--` comments never swallow `) AS ...`) with
      // a random unguessable alias (so a user column cannot shadow the whole-row reference) and
      // measure serialized wire text length (`octet_length(alias::text)` covers bytea hex expansion).
      const randBytes = new Uint8Array(8);
      crypto.getRandomValues(randBytes);
      const alias = `_irp_${[...randBytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
      const guardedSql = `SELECT ${alias}.* FROM (\n${normalized.sql}\n) AS ${alias} WHERE CAST((CASE WHEN pg_catalog.octet_length(${alias}::text) > ${MAX_SINGLE_ROW_WIRE_BYTES} THEN 'IRP_ROW_TOO_LARGE' ELSE '1' END) AS integer) = 1`;

      await client.query({
        name: 'irp_declare_cursor',
        text: `DECLARE ${CURSOR_NAME} NO SCROLL CURSOR FOR ${guardedSql}`,
        values: [...(input.params ?? [])],
      });

      let columns: Array<{ name: string; dataTypeId: number }> | null = null;
      const rows: unknown[][] = [];
      let truncated = false;
      let approxBytes = 0;

      while (rows.length <= maxRows) {
        const remainingBeforeSetMs = remainingMs();
        if (remainingBeforeSetMs === null) {
          return { status: 'timeout' };
        }
        // When we already collected `maxRows`, fetch 1 lookahead row separately so an oversized
        // lookahead row sets `truncated: true` instead of aborting the valid prefix with 413.
        const isLookaheadOnly = rows.length === maxRows;
        const batchSize = isLookaheadOnly ? 1 : Math.min(FETCH_BATCH_ROWS, maxRows - rows.length);
        // Reset the per-FETCH wire byte counter before each batch so multi-batch queries smoothly
        // reach the 2 MiB JSON cap and return `ok` + `truncated: true` without aborting the prefix.
        wireLimit.reset();

        let fetched: pg.QueryArrayResult;
        try {
          // One exchange for SET LOCAL + FETCH (was two): halves round-trips per batch while the
          // fresh remaining-time SET still bounds this FETCH, and the post-fetch deadline check
          // below plus the wire cap keep exact timeout/size semantics.
          const queryResult: unknown = await client.query({
            text: `SET LOCAL statement_timeout = '${Math.max(1, remainingBeforeSetMs)}ms'; FETCH ${batchSize} FROM ${CURSOR_NAME}`,
            rowMode: 'array',
          });
          // `pg` returns an array of results for multi-statement strings; the FETCH result is last.
          fetched = (
            Array.isArray(queryResult) ? queryResult[queryResult.length - 1] : queryResult
          ) as pg.QueryArrayResult;
        } catch (fetchErr) {
          if (
            isLookaheadOnly &&
            (wireLimit.tripped() || mapPgError(fetchErr).status === 'response_too_large')
          ) {
            truncated = true;
            break;
          }
          throw fetchErr;
        }

        if (remainingMs() === null) {
          return { status: 'timeout' };
        }

        if (columns === null) {
          if (fetched.fields.length > INTERNAL_READ_PROXY_DB_MAX_COLUMNS) {
            return {
              status: 'query_error',
              code: 'TOO_MANY_COLUMNS',
              message: `Query returned ${fetched.fields.length} columns (max ${INTERNAL_READ_PROXY_DB_MAX_COLUMNS})`,
            };
          }
          columns = fetched.fields.map((field: pg.FieldDef) => ({
            name: field.name,
            dataTypeId: field.dataTypeID,
          }));
          approxBytes = ENCODER.encode(JSON.stringify({ status: 'ok', columns })).byteLength + 128;
        }

        if (fetched.rows.length === 0) break;
        if (isLookaheadOnly) {
          truncated = true;
          break;
        }

        let hitCap = false;
        for (const rawRow of fetched.rows) {
          const serializedRow = (rawRow as unknown[]).map(serializeCell);
          const rowBytes = ENCODER.encode(JSON.stringify(serializedRow)).byteLength + 1;
          if (approxBytes + rowBytes > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
            if (rows.length === 0) {
              return { status: 'response_too_large' };
            }
            truncated = true;
            hitCap = true;
            break;
          }
          rows.push(serializedRow);
          approxBytes += rowBytes;
        }

        if (hitCap || fetched.rows.length < batchSize) break;
      }

      return {
        status: 'ok',
        columns: columns ?? [],
        rows,
        rowCount: rows.length,
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    },
  });
}

/**
 * Runs non-executing `EXPLAIN (FORMAT JSON)` inside a read-only transaction with bounded timeouts.
 * Never permits `EXPLAIN ANALYZE`.
 */
export async function executeReadOnlyExplain(
  connectionString: string,
  input: InternalReadProxyDbExplainRequest,
  options: { hardDeadlineMs?: number } = {}
): Promise<InternalReadProxyDbExplainResult> {
  const normalized = normalizeSingleStatementSql(input.sql);
  if (!normalized.ok) {
    return {
      status: 'invalid_request',
      message: normalized.message,
    };
  }

  const requestedTimeoutMs = Math.min(
    INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
    Math.max(
      INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
      input.timeoutMs ?? INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS
    )
  );
  const startedAt = Date.now();
  const defaultHardBudgetMs = requestedTimeoutMs + CONNECT_TIMEOUT_MS + 3_000;
  const hardBudgetMs =
    options.hardDeadlineMs !== undefined
      ? Math.min(defaultHardBudgetMs, options.hardDeadlineMs - startedAt)
      : defaultHardBudgetMs;
  if (hardBudgetMs <= 1_000) {
    return { status: 'timeout' };
  }
  const timeoutMs = Math.min(requestedTimeoutMs, Math.max(1_000, hardBudgetMs - 1_000));

  return await withReadOnlyClient<InternalReadProxyDbExplainResult>({
    connectionString,
    startedAt,
    timeoutMs,
    hardBudgetMs,
    statementTimeoutMs: () => timeoutMs,
    maxWireBytes: MAX_EXPLAIN_WIRE_BYTES_IN,
    onError: (error, flags) =>
      pgErrorResult(error, flags, {
        timeout: { status: 'timeout' },
        responseTooLarge: { status: 'response_too_large' },
        unavailable: { status: 'unavailable', retryAfterSeconds: 10 },
        queryError: (code, message) => ({ status: 'query_error', code, message }),
      }),
    run: async ({ client }) => {
      const explained = await client.query<Record<string, unknown>>({
        name: 'irp_explain_stmt',
        text: `EXPLAIN (FORMAT JSON) ${normalized.sql}`,
        values: [...(input.params ?? [])],
      });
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
