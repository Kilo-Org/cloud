import {
  INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  type InternalReadProxyDbExplainResult,
  type InternalReadProxyDbQueryResult,
} from '@kilocode/sts-contracts';
import pg from 'pg';
import { normalizeSingleStatementSql } from './sql-sanitize';

export type DbQueryInput = {
  sql: string;
  params?: readonly (string | number | boolean | null)[];
  timeoutMs?: number;
  maxRows?: number;
};

export type DbExplainInput = {
  sql: string;
  params?: readonly (string | number | boolean | null)[];
  timeoutMs?: number;
};

const CONNECT_TIMEOUT_MS = 5_000;
const ENCODER = new TextEncoder();

function pgSqlState(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
}

function safePgMessage(error: unknown): { code: string; message: string } {
  const code = pgSqlState(error) ?? 'PG_ERROR';
  if (code === '42501') return { code, message: 'permission denied' };
  if (code === '42601') return { code, message: 'SQL syntax error or unsupported statement' };
  if (code === '42P01') return { code, message: 'relation does not exist' };
  if (code === '42703') return { code, message: 'column does not exist' };
  if (code === '25006') return { code, message: 'read-only transaction refuses write statements' };
  if (code === '55P03') return { code, message: 'lock timeout exceeded' };
  if (code === '57014') return { code, message: 'statement timeout exceeded' };
  if (code === '08P01' || code === '42883' || code === '22P02' || code === '42804') {
    return { code, message: 'invalid query or parameter type' };
  }
  return { code, message: 'query failed' };
}

function serializeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) {
    let hex = '\\x';
    for (const b of value) hex += b.toString(16).padStart(2, '0');
    return hex;
  }
  return value;
}

/**
 * Executes one read-only SQL query using a fresh `pg.Client` (never module-scoped pools on
 * Cloudflare Workers) inside `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` +
 * `SET LOCAL lock_timeout`. Uses a Postgres extended-protocol `DECLARE irp_cur NO SCROLL CURSOR`
 * + `FETCH <maxRows + 1>` so:
 * 1. Postgres wire-protocol `Parse` guarantees single-statement execution (`42601` on multi-stmt),
 * 2. Non-SELECT/VALUES/WITH utility statements (`SET`, `COMMIT`, `COPY`, `DO`, `CALL`) are rejected
 *    by Postgres cursor grammar,
 * 3. Origin row transfer is bounded at `maxRows + 1` (at most 1,001 rows), and
 * 4. Response JSON is strictly bounded to `INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES` (2 MB).
 */
export async function executeReadOnlyQuery(
  connectionString: string,
  input: DbQueryInput
): Promise<{ result: InternalReadProxyDbQueryResult; bytesOut: number }> {
  const normalized = normalizeSingleStatementSql(input.sql);
  if (!normalized.ok) {
    const result: InternalReadProxyDbQueryResult = {
      status: 'invalid_request',
      message: normalized.message,
    };
    return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
  }

  const timeoutMs = Math.min(
    input.timeoutMs ?? INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
    INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS
  );
  const maxRows = Math.min(
    input.maxRows ?? INTERNAL_READ_PROXY_DB_MAX_ROWS,
    INTERNAL_READ_PROXY_DB_MAX_ROWS
  );
  const startedAt = Date.now();
  const client: pg.Client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: timeoutMs + 2_000,
    application_name: 'internal-read-proxy',
  });

  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    await client.query(`SET LOCAL lock_timeout = '${INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS}ms'`);

    // Extended query protocol (`name` forces Parse/Bind/Execute even when `values` is empty).
    await client.query({
      name: 'irp_declare_cursor',
      text: `DECLARE irp_cur NO SCROLL CURSOR FOR ${normalized.sql}`,
      values: [...(input.params ?? [])],
    });

    const fetched = await client.query({
      text: `FETCH ${maxRows + 1} FROM irp_cur`,
      rowMode: 'array',
    });

    const columns = fetched.fields.map(f => ({ name: f.name, dataTypeId: f.dataTypeID }));
    let truncated = fetched.rows.length > maxRows;
    const candidateRows = truncated ? fetched.rows.slice(0, maxRows) : fetched.rows;

    const envelopeBase = {
      status: 'ok' as const,
      columns,
      rows: [] as unknown[][],
      rowCount: 0,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    let usedBytes = ENCODER.encode(JSON.stringify(envelopeBase)).byteLength + 64; // margin for rowCount/truncated digits
    const acceptedRows: unknown[][] = [];

    for (const rawRow of candidateRows) {
      const serializedRow = (rawRow as unknown[]).map(serializeCell);
      const rowBytes = ENCODER.encode(JSON.stringify(serializedRow)).byteLength + 1;
      if (usedBytes + rowBytes > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
        if (acceptedRows.length === 0) {
          const tooLarge: InternalReadProxyDbQueryResult = { status: 'response_too_large' };
          return {
            result: tooLarge,
            bytesOut: ENCODER.encode(JSON.stringify(tooLarge)).byteLength,
          };
        }
        truncated = true;
        break;
      }
      acceptedRows.push(serializedRow);
      usedBytes += rowBytes;
    }

    const result: InternalReadProxyDbQueryResult = {
      status: 'ok',
      columns,
      rows: acceptedRows,
      rowCount: acceptedRows.length,
      truncated,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    const bytesOut = ENCODER.encode(JSON.stringify(result)).byteLength;
    if (bytesOut > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
      const tooLarge: InternalReadProxyDbQueryResult = { status: 'response_too_large' };
      return { result: tooLarge, bytesOut: ENCODER.encode(JSON.stringify(tooLarge)).byteLength };
    }
    return { result, bytesOut };
  } catch (error) {
    const code = pgSqlState(error);
    if (code === '57014') {
      const result: InternalReadProxyDbQueryResult = { status: 'timeout' };
      return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
    }
    if (code === null || code.startsWith('08') || code.startsWith('53') || code.startsWith('57')) {
      const result: InternalReadProxyDbQueryResult = {
        status: 'unavailable',
        retryAfterSeconds: 5,
      };
      return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
    }
    const safe = safePgMessage(error);
    const result: InternalReadProxyDbQueryResult = {
      status: 'query_error',
      code: safe.code,
      message: safe.message,
    };
    return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

/**
 * Runs non-executing `EXPLAIN (FORMAT JSON)` inside a read-only transaction with extended query
 * protocol so callers can estimate query cost safely. Never accepts client-supplied EXPLAIN
 * options (never runs `EXPLAIN ANALYZE`).
 */
export async function executeReadOnlyExplain(
  connectionString: string,
  input: DbExplainInput
): Promise<{ result: InternalReadProxyDbExplainResult; bytesOut: number }> {
  const normalized = normalizeSingleStatementSql(input.sql);
  if (!normalized.ok) {
    const result: InternalReadProxyDbExplainResult = {
      status: 'invalid_request',
      message: normalized.message,
    };
    return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
  }

  const timeoutMs = Math.min(
    input.timeoutMs ?? INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
    INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS
  );
  const startedAt = Date.now();
  const client: pg.Client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: timeoutMs + 2_000,
    application_name: 'internal-read-proxy',
  });

  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    await client.query(`SET LOCAL lock_timeout = '${INTERNAL_READ_PROXY_DB_LOCK_TIMEOUT_MS}ms'`);

    // Reject anything that cannot be planned as a cursor query before EXPLAIN (blocks EXPLAIN
    // on utility statements and forbids nested EXPLAIN ANALYZE).
    const explained = await client.query<Record<string, unknown>>({
      name: 'irp_explain_stmt',
      text: `EXPLAIN (FORMAT JSON) ${normalized.sql}`,
      values: [...(input.params ?? [])],
    });
    const firstRow = explained.rows[0];
    const plan: unknown = firstRow === undefined ? null : (firstRow['QUERY PLAN'] ?? null);
    const result: InternalReadProxyDbExplainResult = {
      status: 'ok',
      plan,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    const bytesOut = ENCODER.encode(JSON.stringify(result)).byteLength;
    if (bytesOut > INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES) {
      const tooLarge: InternalReadProxyDbExplainResult = { status: 'response_too_large' };
      return { result: tooLarge, bytesOut: ENCODER.encode(JSON.stringify(tooLarge)).byteLength };
    }
    return { result, bytesOut };
  } catch (error) {
    const code = pgSqlState(error);
    if (code === '57014') {
      const result: InternalReadProxyDbExplainResult = { status: 'timeout' };
      return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
    }
    if (code === null || code.startsWith('08') || code.startsWith('53') || code.startsWith('57')) {
      const result: InternalReadProxyDbExplainResult = {
        status: 'unavailable',
        retryAfterSeconds: 5,
      };
      return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
    }
    const safe = safePgMessage(error);
    const result: InternalReadProxyDbExplainResult = {
      status: 'query_error',
      code: safe.code,
      message: safe.message,
    };
    return { result, bytesOut: ENCODER.encode(JSON.stringify(result)).byteLength };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
