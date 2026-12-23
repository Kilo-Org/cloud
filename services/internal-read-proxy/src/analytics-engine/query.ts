import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyAeColumnSchema,
  InternalReadProxyAeSqlRequestSchema,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type ProxyRouteDefinition,
  type RouteExecutionOutput,
} from '../routes';
import { sha256Hex } from '../token-ledger';
import {
  UPSTREAM_UNAVAILABLE,
  assignRedactedProperty,
  isSensitiveFieldKey,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
  redactLiteralPreview,
  redactSensitive,
  utf8ByteLength,
} from '../upstream';
import { applyAeLimit, guardAeSql, isAllowedAeDataset } from './sql-guard';

const CF_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';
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

// The allowlisted datasets are for operational counters and non-secret dimensions (such as
// model, status, and timing). Output scrubbing is defense in depth, not a guarantee about
// sensitive data in free-form dimensions or a substitute for keeping secrets out of telemetry.
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const MAX_REDACTION_DEPTH = 32;
const REDACTED_SECRET = '[secret]';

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

const REDACT_MEMO_MAX_ENTRIES = 2048;
const REDACT_MEMO_MAX_CHARS = 256;

function redactAeText(text: string, memo: Map<string, string>): string {
  if (text.length > REDACT_MEMO_MAX_CHARS) {
    const redacted = redactSensitive(text);
    return text.indexOf('.') === -1 ? redacted : redacted.replace(IPV4, '[ip]');
  }
  const hit = memo.get(text);
  if (hit !== undefined) return hit;
  const sensitive = redactSensitive(text);
  const redacted = text.indexOf('.') === -1 ? sensitive : sensitive.replace(IPV4, '[ip]');
  if (memo.size < REDACT_MEMO_MAX_ENTRIES) memo.set(text, redacted);
  return redacted;
}

function redactAeField(
  key: string,
  value: unknown,
  memo: Map<string, string>,
  depth = 0,
  sensitive?: boolean
): unknown {
  const canContainCredential =
    typeof value === 'string' || (value !== null && typeof value === 'object');
  if (canContainCredential && (sensitive ?? isSensitiveFieldKey(key))) return REDACTED_SECRET;
  return redactAeValue(value, memo, depth);
}

function redactAeValue(value: unknown, memo: Map<string, string>, depth = 0): unknown {
  if (typeof value === 'string') return redactAeText(value, memo);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACTION_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map(item => redactAeValue(item, memo, depth + 1));
  const out: Record<string, unknown> = {};
  const nextSuffix = new Map<string, number>();
  for (const [key, item] of Object.entries(value)) {
    assignRedactedProperty(
      out,
      redactAeText(key, memo),
      redactAeField(key, item, memo, depth + 1),
      nextSuffix
    );
  }
  return out;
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
  const redactMemo = new Map<string, string>();
  try {
    const response = await fetchImpl(AE_SQL_URL, {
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
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return encodeRouteOutput(
        mapUpstreamStatus(response.status, response.headers.get('retry-after'))
      );
    }
    const bounded = await readBoundedResponse(response, MAX_RESPONSE_BYTES, deadlineMs);
    if (signal.aborted || Date.now() >= deadlineMs) return encodeRouteOutput({ status: 'timeout' });
    if (!bounded.ok) {
      return encodeRouteOutput(
        bounded.kind === 'unavailable' ? UPSTREAM_UNAVAILABLE : { status: bounded.kind }
      );
    }
    const raw: unknown = JSON.parse(decoder.decode(bounded.bytes));
    const parsed = UpstreamResultSchema.safeParse(raw);
    if (!parsed.success) return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    const { meta, data } = parsed.data;
    if (new Set(meta.map(column => column.name)).size !== meta.length)
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    const catalogColumn = body.query.kind === 'catalog' ? meta[0] : undefined;
    if (body.query.kind === 'catalog' && (meta.length !== 1 || catalogColumn === undefined)) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
    }

    const sensitiveCols = meta.map(column => isSensitiveFieldKey(column.name));
    const columns = meta.map(({ name, type }) => ({
      name: redactAeText(name, redactMemo),
      type: redactAeText(type, redactMemo),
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
      if (!meta.every(column => Object.hasOwn(record, column.name)))
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
      const row = meta.map((column, columnIndex) =>
        redactAeField(column.name, record[column.name], redactMemo, 0, sensitiveCols[columnIndex])
      );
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
  } catch {
    return encodeRouteOutput(
      signal.aborted || Date.now() >= deadlineMs ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE
    );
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
