import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyAeColumnSchema,
  InternalReadProxyAeSqlRequestSchema,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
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

async function executeQuery(
  body: GuardedRequest,
  token: string,
  fetchImpl: typeof fetch,
  hardDeadlineMs: number
): Promise<RouteExecutionOutput> {
  const startedAt = Date.now();
  const timeoutMs = Math.min(body.timeoutMs ?? DEFAULT_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' });
  return await withTimeoutSignal(timeoutMs, signal =>
    executeQueryWithSignal(body, token, fetchImpl, startedAt, startedAt + timeoutMs, signal)
  );
}

async function executeQueryWithSignal(
  body: GuardedRequest,
  token: string,
  fetchImpl: typeof fetch,
  startedAt: number,
  deadlineMs: number,
  signal: AbortSignal
): Promise<RouteExecutionOutput> {
  const maxRows = body.maxRows ?? INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
  const redact = createMemoizedRedactor(redactSensitive);
  const queryKind = body.query.kind;
  const isTimedOut = () => signal.aborted || Date.now() >= deadlineMs;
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
        body: `${applyAeLimit(body.query, maxRows)} FORMAT JSON`,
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
    const bounded = await readBoundedResponse(response, MAX_RESPONSE_BYTES, deadlineMs);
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
    if (endedAt >= deadlineMs) return encodeRouteOutput({ status: 'timeout' });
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
