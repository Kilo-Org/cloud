import {
  INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS,
  INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS,
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS,
  InternalReadProxyAxiomAplRequestSchema,
  type InternalReadProxyAxiomAplResult,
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
  redactSensitiveDeep,
} from '../upstream';
import { guardApl } from './apl-guard';

const AXIOM_QUERY_URL = 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: 10 } as const;

const PreparedRequestSchema = InternalReadProxyAxiomAplRequestSchema.transform((body, ctx) => {
  const maxRows = body.maxRows ?? INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
  const query = guardApl(body.apl, maxRows);
  if (query.status !== 'ok') {
    ctx.addIssue({ code: 'custom', path: ['apl'], message: 'APL is outside the read-only policy' });
    return z.NEVER;
  }
  return {
    ...body,
    maxRows,
    timeoutMs: body.timeoutMs ?? 15_000,
    query,
  };
});
type PreparedRequest = z.output<typeof PreparedRequestSchema>;

const DatasetSchema = z.enum(INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS);
const UpstreamTableSchema = z.object({
  name: z.string().optional(),
  sources: z.array(z.object({ name: DatasetSchema })).optional(),
  fields: z.array(z.object({ name: z.string(), type: z.string() })),
  columns: z.array(z.array(z.unknown())).nullish(),
});
const UpstreamResponseSchema = z.object({
  datasetNames: z.array(DatasetSchema).optional(),
  status: z.object({ isPartial: z.boolean(), isEstimate: z.boolean().default(false) }),
  tables: z.array(UpstreamTableSchema),
});

function isIntegralJsonNumber(source: string): boolean {
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return false;
  const intPart = match[1] ?? '';
  const fracPart = (match[2] ?? '').replace(/0+$/, '');
  const exp = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isSafeInteger(exp)) return false;
  if (exp >= fracPart.length) return true;
  if (fracPart.length > 0) return false;
  const trailingZeros = intPart.length - intPart.replace(/0+$/, '').length;
  return trailingZeros >= -exp;
}

function boundedResult(result: InternalReadProxyAxiomAplResult): RouteExecutionOutput {
  const bytesOut = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (bytesOut > MAX_RESPONSE_BYTES) return boundedResult({ status: 'response_too_large' });
  return { result, bytesOut };
}

async function executeAxiomApl({
  fetchImpl,
  token,
  body: { query, startTime, endTime, maxRows, timeoutMs: requestedTimeoutMs },
  hardDeadlineMs,
}: {
  fetchImpl: typeof fetch;
  token: string;
  body: PreparedRequest;
  hardDeadlineMs: number;
}): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const timeoutMs = Math.min(requestedTimeoutMs, hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return boundedResult({ status: 'timeout' });
  const deadlineMs = startedAtMs + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(AXIOM_QUERY_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        'user-agent': 'kilo-internal-read-proxy/1.0',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ apl: query.apl, startTime, endTime }),
      signal,
    });
  } catch {
    return boundedResult(signal.aborted ? { status: 'timeout' } : UNAVAILABLE);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return boundedResult(
      mapUpstreamStatus(
        response.status,
        response.headers.get('retry-after'),
        response.headers.get('x-querylimit-retry-after')
      )
    );
  }
  const read = await readBoundedResponse(response, MAX_RESPONSE_BYTES, deadlineMs);
  if (!read.ok) {
    return boundedResult(
      signal.aborted || read.kind === 'timeout'
        ? { status: 'timeout' }
        : read.kind === 'unavailable'
          ? UNAVAILABLE
          : { status: 'response_too_large' }
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(
      new TextDecoder().decode(read.bytes),
      (_key, value: unknown, context?: { source?: string }) => {
        const source = context?.source;
        if (
          typeof value === 'number' &&
          source !== undefined &&
          (!Number.isFinite(value) ||
            (!Number.isSafeInteger(value) && isIntegralJsonNumber(source)))
        ) {
          return source;
        }
        return value;
      }
    );
  } catch {
    return boundedResult(UNAVAILABLE);
  }
  const parsed = UpstreamResponseSchema.safeParse(json);
  if (!parsed.success) return boundedResult(UNAVAILABLE);
  const { tables, status, datasetNames } = parsed.data;
  const dataTables = tables.filter(t => t.name !== '_totals');
  if (dataTables.length !== 1) return boundedResult(UNAVAILABLE);
  const [table] = dataTables;
  if (table === undefined) return boundedResult(UNAVAILABLE);
  const hasSelectedTableProvenance =
    Boolean(datasetNames?.length) || Boolean(table.sources?.length);
  if (!hasSelectedTableProvenance) return boundedResult(UNAVAILABLE);
  if (datasetNames?.some(name => !query.datasets.includes(name))) return boundedResult(UNAVAILABLE);
  for (const { sources } of tables) {
    if (!sources?.length) continue;
    if (sources.some(({ name }) => !query.datasets.includes(name))) {
      return boundedResult(UNAVAILABLE);
    }
  }
  if (
    tables.some(
      ({ fields, columns }) =>
        fields.length > INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS ||
        (columns?.length ?? 0) > INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS
    )
  ) {
    return boundedResult({
      status: 'query_error',
      code: 'TOO_MANY_COLUMNS',
      message: `Axiom query returned more than ${INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS} columns`,
    });
  }
  const { fields, columns: sourceColumns } = table;
  const sourceRowCount = sourceColumns?.[0]?.length ?? 0;
  if (
    sourceColumns != null &&
    (sourceColumns.length !== fields.length || sourceColumns.some(c => c.length !== sourceRowCount))
  ) {
    return boundedResult(UNAVAILABLE);
  }
  const rowCount = Math.min(sourceRowCount, maxRows);
  const rows: unknown[][] = [];
  // The token's three-dataset scope is the primary boundary; redaction is defense in depth.
  if (sourceColumns != null) {
    for (let i = 0; i < rowCount; i++) {
      rows.push(sourceColumns.map(column => redactSensitiveDeep(column[i])));
    }
  }
  const result = boundedResult({
    status: 'ok',
    columns: fields.map(({ name, type }) => ({
      name: redactSensitive(name),
      type: redactSensitive(type),
    })),
    rows,
    rowCount,
    truncated: sourceRowCount > maxRows,
    isPartial: status.isPartial,
    isEstimate: status.isEstimate,
    durationMs: Date.now() - startedAtMs,
  });
  return Date.now() >= deadlineMs ? boundedResult({ status: 'timeout' }) : result;
}

export const axiomAplRoute: ProxyRouteDefinition<'axiom', PreparedRequest> = {
  service: 'axiom',
  operation: 'apl',
  bodySchema: PreparedRequestSchema,
  invalidBodyMessage: 'invalid or unsupported Axiom APL query body or time range (maximum 7 days)',
  async buildAuditMetadata({ apl, startTime, endTime, query }) {
    const timeRange = `${startTime}..${endTime} `;
    return {
      requestSha256: await sha256Hex(apl),
      requestLength: apl.length,
      requestPreview: (
        `datasets=[${query.datasets.join(',')}] ${timeRange}` + redactLiteralPreview(query.preview)
      ).slice(0, INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS),
      target: query.target,
    };
  },
  async connect(env, deps, body, waitUntil) {
    const end = Date.parse(body.endTime);
    const spanMs = end - Date.parse(body.startTime);
    if (!(spanMs > 0) || spanMs > INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS) {
      return { status: 'invalid_request', message: 'Axiom time range must be at most 7 days' };
    }
    if (end > Date.now() + MAX_FUTURE_MS) {
      return { status: 'invalid_request', message: 'Axiom endTime cannot be over 5 minutes ahead' };
    }
    let token: string | null;
    try {
      token = await readProxySecret(env, 'IRP_AXIOM_QUERY_TOKEN', { waitUntil });
    } catch {
      return UNAVAILABLE;
    }
    if (token === null) return { status: 'not_configured' };
    const fetchImpl = deps.fetch ?? fetch;
    return async ({ hardDeadlineMs }) =>
      await executeAxiomApl({ fetchImpl, token, body, hardDeadlineMs });
  },
};
