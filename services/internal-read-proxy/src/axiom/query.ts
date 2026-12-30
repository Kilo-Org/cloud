import {
  INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS,
  INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS,
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS,
  INTERNAL_READ_PROXY_REQUEST_PREVIEW_MAX_CHARS,
  InternalReadProxyAxiomAplRequestSchema,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
import { encodeRouteOutput, type ProxyRouteDefinition, type RouteExecutionOutput } from '../routes';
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
} from '../upstream';
import { guardApl } from './apl-guard';

export const AXIOM_QUERY_URL = 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular';
export const AXIOM_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const decoder = new TextDecoder();

const INVALID_AXIOM_APL_MESSAGE = 'APL is outside the read-only policy';
const FUTURE_AXIOM_END_TIME_MESSAGE = 'Axiom endTime cannot be over 5 minutes ahead';

const PreparedRequestSchema = InternalReadProxyAxiomAplRequestSchema.transform((body, ctx) => {
  const maxRows = body.maxRows ?? INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
  const query = guardApl(body.apl, maxRows);
  if (query.status !== 'ok') {
    ctx.addIssue({
      code: 'custom',
      path: ['apl'],
      message: query.status === 'invalid_request' ? query.message : INVALID_AXIOM_APL_MESSAGE,
    });
    return z.NEVER;
  }
  if (Date.parse(body.endTime) > Date.now() + MAX_FUTURE_MS) {
    ctx.addIssue({
      code: 'custom',
      path: ['endTime'],
      message: FUTURE_AXIOM_END_TIME_MESSAGE,
    });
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

export const AxiomTableSchema = z.object({
  name: z.string().optional(),
  fields: z.array(z.object({ name: z.string(), type: z.string() })),
  columns: z.array(z.custom<unknown[]>(Array.isArray)).nullish(),
});
export const AxiomStatusSchema = z.object({
  isPartial: z.boolean().default(false),
  isEstimate: z.boolean().default(false),
});
export const AxiomResponseSchema = z.object({
  status: AxiomStatusSchema.optional(),
  tables: z.array(AxiomTableSchema),
});

const DatasetSchema = z.enum(INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS);
const UpstreamTableSchema = AxiomTableSchema.extend({
  sources: z.array(z.object({ name: DatasetSchema })).optional(),
});
const UpstreamResponseSchema = AxiomResponseSchema.extend({
  datasetNames: z.array(DatasetSchema).optional(),
  status: AxiomStatusSchema.extend({ isPartial: z.boolean() }),
  tables: z.array(UpstreamTableSchema),
});

/**
 * True only when the JSON text can carry a number that may parse to a non-finite value or lose
 * integer precision: a numeric token with an exponent or 16+ integer-part digits. String literals
 * (respecting backslash escapes) and non-numeric tokens like true/false/null are skipped.
 */
function mayNeedNumberReviver(text: string): boolean {
  const length = text.length;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      i++;
      while (i < length) {
        const stringCode = text.charCodeAt(i);
        if (stringCode === 92) {
          i += 2;
          continue;
        }
        if (stringCode === 34) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (code === 45 || (code >= 48 && code <= 57)) {
      let j = i;
      if (code === 45) j++;
      let integerDigits = 0;
      while (j < length) {
        const digit = text.charCodeAt(j);
        if (digit < 48 || digit > 57) break;
        integerDigits++;
        j++;
      }
      if (integerDigits >= 16) return true;
      if (j < length && text.charCodeAt(j) === 46) {
        j++;
        while (j < length) {
          const digit = text.charCodeAt(j);
          if (digit < 48 || digit > 57) break;
          j++;
        }
      }
      if (j < length) {
        const exponent = text.charCodeAt(j);
        if (exponent === 101 || exponent === 69) return true;
      }
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

function preserveUnsafeJsonIntegers(
  _key: string,
  value: unknown,
  context?: { source?: string }
): unknown {
  const source = context?.source;
  if (
    typeof value === 'number' &&
    source !== undefined &&
    (!Number.isFinite(value) ||
      ((value > Number.MAX_SAFE_INTEGER || value < Number.MIN_SAFE_INTEGER) &&
        isIntegralJsonNumber(source)))
  ) {
    return source;
  }
  return value;
}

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

export function decodeAxiomJson(bytes: Uint8Array): unknown {
  const text = decoder.decode(bytes);
  return mayNeedNumberReviver(text)
    ? JSON.parse(text, preserveUnsafeJsonIntegers)
    : JSON.parse(text);
}

type ExecuteAxiomAplArgs = {
  fetchImpl: typeof fetch;
  token: string;
  body: PreparedRequest;
  hardDeadlineMs: number;
};

async function executeAxiomApl(args: ExecuteAxiomAplArgs): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const timeoutMs = Math.min(args.body.timeoutMs, args.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES);
  const deadlineMs = startedAtMs + timeoutMs;
  return await withTimeoutSignal(timeoutMs, signal =>
    executeAxiomAplWithSignal(args, startedAtMs, deadlineMs, signal)
  );
}

async function executeAxiomAplWithSignal(
  { fetchImpl, token, body: { query, startTime, endTime, maxRows } }: ExecuteAxiomAplArgs,
  startedAtMs: number,
  deadlineMs: number,
  signal: AbortSignal
): Promise<RouteExecutionOutput> {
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
    return encodeRouteOutput(
      signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
      AXIOM_MAX_RESPONSE_BYTES
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return encodeRouteOutput(
      mapUpstreamStatus(
        response.status,
        response.headers.get('retry-after'),
        response.headers.get('x-querylimit-retry-after')
      ),
      AXIOM_MAX_RESPONSE_BYTES
    );
  }
  const read = await readBoundedResponse(response, AXIOM_MAX_RESPONSE_BYTES, deadlineMs);
  if (!read.ok) {
    return encodeRouteOutput(
      signal.aborted || read.kind === 'timeout'
        ? { status: 'timeout' }
        : read.kind === 'unavailable'
          ? UPSTREAM_UNAVAILABLE
          : { status: 'response_too_large' },
      AXIOM_MAX_RESPONSE_BYTES
    );
  }

  const isTimedOut = () => signal.aborted || Date.now() >= deadlineMs;
  if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES);

  let json: unknown;
  try {
    json = decodeAxiomJson(read.bytes);
  } catch {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  }
  const parsed = UpstreamResponseSchema.safeParse(json);
  if (!parsed.success) return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  const { tables, status, datasetNames } = parsed.data;
  const dataTables = tables.filter(t => t.name !== '_totals');
  if (dataTables.length !== 1) {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  }
  const [table] = dataTables;
  if (table === undefined) return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  const hasSelectedTableProvenance =
    Boolean(datasetNames?.length) || Boolean(table.sources?.length);
  if (!hasSelectedTableProvenance)
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  if (datasetNames?.some(name => !query.datasets.includes(name)))
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  for (const { sources } of tables) {
    if (!sources?.length) continue;
    if (sources.some(({ name }) => !query.datasets.includes(name))) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
    }
  }
  if (
    tables.some(
      ({ fields, columns }) =>
        fields.length > INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS ||
        (columns?.length ?? 0) > INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS
    )
  ) {
    return encodeRouteOutput(
      {
        status: 'query_error',
        code: 'TOO_MANY_COLUMNS',
        message: `Axiom query returned more than ${INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS} columns`,
      },
      AXIOM_MAX_RESPONSE_BYTES
    );
  }
  const { fields, columns: sourceColumns } = table;
  const sourceRowCount = sourceColumns?.[0]?.length ?? 0;
  if (
    sourceColumns != null &&
    (sourceColumns.length !== fields.length || sourceColumns.some(c => c.length !== sourceRowCount))
  ) {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
  }
  const rowCount = Math.min(sourceRowCount, maxRows);
  const rows: unknown[][] = [];
  const redact = createMemoizedRedactor(redactSensitive);
  // The service-level dataset allowlist, guarded APL parser, and response-provenance checks are the boundary; redaction is defense in depth.
  if (sourceColumns != null) {
    const sensitiveCols = fields.map(field =>
      isSensitiveOutputColumn(field.name, query.sensitiveNames)
    );
    for (let i = 0; i < rowCount; i++) {
      if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES);
      rows.push(
        sourceColumns.map((column, columnIndex) =>
          sensitiveCols[columnIndex] === true && column[i] !== null && column[i] !== undefined
            ? INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS.secret
            : redactSensitiveDeep(column[i], 0, redact)
        )
      );
    }
  }
  if (isTimedOut()) return encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES);
  const result = encodeRouteOutput(
    {
      status: 'ok',
      columns: fields.map(({ name, type }) => ({
        name: redact(name),
        type: redact(type),
      })),
      rows,
      rowCount,
      truncated: sourceRowCount > maxRows,
      isPartial: status.isPartial,
      isEstimate: status.isEstimate,
      durationMs: Date.now() - startedAtMs,
    },
    AXIOM_MAX_RESPONSE_BYTES
  );
  return isTimedOut() ? encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES) : result;
}

/**
 * Returns the refusal message that already exists for this body — the schema's window message,
 * the guard's own message, or the future-endTime fence — instead of the generic route text.
 * Message-only: `parse` stays the sole accept/refuse decision, and no request text is echoed.
 */
function describeInvalidAxiomBody(value: unknown, error: z.ZodError): string | undefined {
  const aplIssue = error.issues.find(issue => issue.code === 'custom' && issue.path[0] === 'apl');
  if (aplIssue !== undefined) {
    return aplIssue.message === INVALID_AXIOM_APL_MESSAGE ? undefined : aplIssue.message;
  }
  const endTimeIssue = error.issues.find(
    issue => issue.code === 'custom' && issue.path[0] === 'endTime'
  );
  if (endTimeIssue === undefined) return undefined;
  if (typeof value === 'object' && value !== null) {
    const { startTime, endTime } = value as { startTime?: unknown; endTime?: unknown };
    if (typeof startTime === 'string' && typeof endTime === 'string') {
      const spanMs = Date.parse(endTime) - Date.parse(startTime);
      if (spanMs > INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS || spanMs <= 0) {
        return endTimeIssue.message;
      }
      if (Date.parse(endTime) > Date.now() + MAX_FUTURE_MS) {
        return endTimeIssue.message;
      }
    }
  }
  return undefined;
}

export const axiomAplRoute: ProxyRouteDefinition<'axiom', PreparedRequest> = {
  service: 'axiom',
  operation: 'apl',
  bodySchema: PreparedRequestSchema,
  invalidBodyMessage: 'invalid or unsupported Axiom APL query body or time range (maximum 7 days)',
  describeInvalidBody: describeInvalidAxiomBody,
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
    const secret = await readRequiredProxySecret(env, 'IRP_AXIOM_QUERY_TOKEN', { waitUntil });
    if (!secret.ok) return secret.refusal;
    const token = secret.value;
    const fetchImpl = deps.fetch ?? fetch;
    return async ({ hardDeadlineMs }) =>
      await executeAxiomApl({ fetchImpl, token, body, hardDeadlineMs });
  },
};
