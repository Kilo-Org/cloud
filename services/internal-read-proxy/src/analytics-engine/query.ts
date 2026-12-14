import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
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

// The allowlisted datasets are for operational counters and non-secret dimensions (such as
// model, status, and timing). Output scrubbing is defense in depth, not a guarantee about
// sensitive data in free-form dimensions or a substitute for keeping secrets out of telemetry.
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const SENSITIVE_KEY =
  /^(?:(?:access|refresh|id|auth|bearer|api|session|oauth|csrf|jwt|pat|secret|x[_-]?auth)[_-]?token|token|(?:client|webhook|signing|api|oauth)[_-]?secret|secret|(?:x[_-]?api|api|private|session|encryption|master|service|secret|signing|hmac)[_-]?key|session[_-]?id|auth[_-]?header|bearer|password|passwd|passphrase|authorization|cookie|set[_-]?cookie|credentials?|jwt|pat|dsn|connection[_-]?string|database[_-]?url)$/i;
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
  if (canContainCredential && (sensitive ?? (SENSITIVE_KEY.test(key) || isSensitiveFieldKey(key))))
    return REDACTED_SECRET;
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
  const maxRows = body.maxRows ?? 1_000;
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

    const sensitiveCols = meta.map(
      column => SENSITIVE_KEY.test(column.name) || isSensitiveFieldKey(column.name)
    );
    let visibleRows = 0;
    let rowCount = 0;
    let rowBytes = 0;
    const rowStrings: string[] = [];
    for (const record of data) {
      if (catalogColumn !== undefined && !isAllowedAeDataset(record[catalogColumn.name])) continue;
      if (++visibleRows > maxRows) break;
      if (!meta.every(column => Object.hasOwn(record, column.name)))
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
      const row = meta.map((column, columnIndex) =>
        redactAeField(column.name, record[column.name], redactMemo, 0, sensitiveCols[columnIndex])
      );
      const rowString = JSON.stringify(row);
      rowBytes += utf8ByteLength(rowString);
      if (rowBytes > MAX_RESPONSE_BYTES) return encodeRouteOutput({ status: 'response_too_large' });
      rowCount += 1;
      rowStrings.push(rowString);
    }
    const columns = meta.map(({ name, type }) => ({
      name: redactAeText(name, redactMemo),
      type: redactAeText(type, redactMemo),
    }));
    const endedAt = Date.now();
    if (endedAt >= deadlineMs) return encodeRouteOutput({ status: 'timeout' });
    const result = {
      status: 'ok' as const,
      columns,
      rowCount,
      truncated: visibleRows > maxRows,
      durationMs: Math.max(0, endedAt - startedAt),
    };
    const prefix = `{"status":"ok","columns":${JSON.stringify(columns)},"rows":[`;
    const suffix = `],"rowCount":${rowCount},"truncated":${result.truncated},"durationMs":${result.durationMs}}`;
    const totalBytes =
      utf8ByteLength(prefix) + rowBytes + Math.max(0, rowCount - 1) + utf8ByteLength(suffix);
    if (totalBytes > MAX_RESPONSE_BYTES) {
      return encodeRouteOutput({ status: 'response_too_large' });
    }
    const encodedBody = encoder.encode(`${prefix}${rowStrings.join(',')}${suffix}`);
    return compactRouteOutput(result, encodedBody);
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
