import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
  InternalReadProxyAeColumnSchema,
  InternalReadProxyAeSqlRequestSchema,
  type InternalReadProxyAeSqlResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { ProxyRouteDefinition, RouteExecutionOutput } from '../routes';
import { sha256Hex } from '../token-ledger';
import {
  mapUpstreamStatus,
  readBoundedResponse,
  readProxySecret,
  redactLiteralPreview,
  redactSensitive,
} from '../upstream';
import { guardAeSql, isAllowedAeDataset } from './sql-guard';

const CF_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';
const AE_SQL_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql`;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const UNAVAILABLE: InternalReadProxyServiceError = { status: 'unavailable', retryAfterSeconds: 10 };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

// The allowlisted datasets are for operational counters and non-secret dimensions (such as
// model, status, and timing). Output scrubbing is defense in depth, not a guarantee about
// sensitive data in free-form dimensions or a substitute for keeping secrets out of telemetry.
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const SENSITIVE_KEY =
  /^(?:(?:access|refresh|id|auth|bearer|api|session|oauth|csrf|jwt|pat|secret|x[_-]?auth)[_-]?token|token|(?:client|webhook|signing|api|oauth)[_-]?secret|secret|(?:x[_-]?api|api|private|session|encryption|master|service|secret|signing|hmac)[_-]?key|session[_-]?id|auth[_-]?header|bearer|password|passwd|passphrase|authorization|cookie|set[_-]?cookie|credentials?|jwt|pat|dsn|connection[_-]?string|database[_-]?url)$/i;
const MAX_REDACTION_DEPTH = 32;
const REDACTED_SECRET = '[secret]';

const UpstreamResultSchema = z.object({
  meta: z.array(InternalReadProxyAeColumnSchema).max(INTERNAL_READ_PROXY_AE_MAX_COLUMNS),
  data: z.array(z.record(z.string(), z.unknown())),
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

function bytesOf(value: InternalReadProxyAeSqlResult | unknown[]): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function failure(result: InternalReadProxyServiceError): RouteExecutionOutput {
  return { result, bytesOut: bytesOf(result) };
}

function redactAeText(text: string): string {
  return redactSensitive(text.replace(EMAIL, '[email]')).replace(IPV4, '[ip]');
}

function redactAeField(key: string, value: unknown, depth = 0): unknown {
  const canContainCredential =
    typeof value === 'string' || (value !== null && typeof value === 'object');
  if (canContainCredential && SENSITIVE_KEY.test(key)) return REDACTED_SECRET;
  return redactAeValue(value, depth);
}

function redactAeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactAeText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACTION_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map(item => redactAeValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, redactAeText(key), {
      value: redactAeField(key, item, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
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
  if (timeoutMs <= 0) return failure({ status: 'timeout' });
  const deadlineMs = startedAt + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(AE_SQL_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        'user-agent': 'kilo-internal-read-proxy/1.0',
        'content-type': 'text/plain; charset=utf-8',
      },
      body: `${body.query.normalizedSql} FORMAT JSON`,
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return failure(mapUpstreamStatus(response.status, response.headers.get('retry-after')));
    }
    const bounded = await readBoundedResponse(response, MAX_RESPONSE_BYTES, deadlineMs);
    if (signal.aborted || Date.now() >= deadlineMs) return failure({ status: 'timeout' });
    if (!bounded.ok) {
      return failure(bounded.kind === 'unavailable' ? UNAVAILABLE : { status: bounded.kind });
    }
    const raw: unknown = JSON.parse(decoder.decode(bounded.bytes));
    const parsed = UpstreamResultSchema.safeParse(raw);
    if (!parsed.success) return failure(UNAVAILABLE);
    const { meta, data } = parsed.data;
    if (new Set(meta.map(column => column.name)).size !== meta.length) return failure(UNAVAILABLE);
    const catalogColumn = body.query.kind === 'catalog' ? meta[0] : undefined;
    if (body.query.kind === 'catalog' && (meta.length !== 1 || catalogColumn === undefined)) {
      return failure(UNAVAILABLE);
    }

    const maxRows = body.maxRows ?? 1_000;
    let visibleRows = 0;
    let rowBytes = 0;
    const rows: unknown[][] = [];
    for (const record of data) {
      if (catalogColumn !== undefined && !isAllowedAeDataset(record[catalogColumn.name])) continue;
      if (++visibleRows > maxRows) break;
      if (!meta.every(column => Object.hasOwn(record, column.name))) return failure(UNAVAILABLE);
      const row = meta.map(({ name }) => redactAeField(name, record[name]));
      rowBytes += bytesOf(row);
      if (rowBytes > MAX_RESPONSE_BYTES) return failure({ status: 'response_too_large' });
      rows.push(row);
    }
    const columns = meta.map(({ name, type }) => ({
      name: redactAeText(name),
      type: redactAeText(type),
    }));
    const endedAt = Date.now();
    if (endedAt >= deadlineMs) return failure({ status: 'timeout' });
    const result = {
      status: 'ok',
      columns,
      rows,
      rowCount: rows.length,
      truncated: visibleRows > maxRows,
      durationMs: Math.max(0, endedAt - startedAt),
    } satisfies InternalReadProxyAeSqlResult;
    const bytesOut = bytesOf({ ...result, rows: [] }) + rowBytes + Math.max(0, rows.length - 1);
    if (bytesOut > MAX_RESPONSE_BYTES) return failure({ status: 'response_too_large' });
    return { result, bytesOut };
  } catch {
    return failure(
      signal.aborted || Date.now() >= deadlineMs ? { status: 'timeout' } : UNAVAILABLE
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
      requestLength: encoder.encode(sql).byteLength,
    };
  },
  async connect(env, deps, body, waitUntil) {
    let token: string | null;
    try {
      token = await readProxySecret(env, 'IRP_CF_AE_READ_TOKEN', { waitUntil });
    } catch {
      return UNAVAILABLE;
    }
    if (token === null) return { status: 'not_configured' };
    const fetchImpl = deps.fetch ?? fetch;
    return ({ hardDeadlineMs }) => executeQuery(body, token, fetchImpl, hardDeadlineMs);
  },
};
