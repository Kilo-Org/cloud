import {
  INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
  type BillingAxiomIngestRow,
  type InternalReadProxyBillingAxiomIngestRequest,
  type InternalReadProxyBillingAxiomIngestResult,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
import { encodeRouteOutput, type RouteExecutionOutput } from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  redactSensitive,
} from '../upstream';
import {
  BILLING_RESULT_CACHE_MAX_BYTES,
  BILLING_RESULT_CACHE_MAX_ENTRIES,
  BILLING_RESULT_CACHE_TTL_MS,
  BillingResultCache,
} from './cache';

const AXIOM_QUERY_URL = 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular';
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const DECODER = new TextDecoder();

const axiomIngestBillingCache = new BillingResultCache({
  ttlMs: BILLING_RESULT_CACHE_TTL_MS,
  maxEntries: BILLING_RESULT_CACHE_MAX_ENTRIES,
  maxBytes: BILLING_RESULT_CACHE_MAX_BYTES,
});

export function invalidateAxiomIngestBillingCache(key?: string): void {
  axiomIngestBillingCache.invalidate(key);
}

// Server-owned aggregate query only; never exposes raw audit events or caller-supplied APL.
const AXIOM_INGEST_APL =
  "['axiom-audit'] | where action == 'usageCalculated' | extend ingest_bytes = tolong(['properties.hourlyIngestBytes']), dataset = tostring(['properties.dataset']) | summarize totalBytes = sum(ingest_bytes), hours = count() by dataset | top 501 by totalBytes desc";

const UpstreamTableSchema = z.object({
  name: z.string().optional(),
  fields: z.array(z.object({ name: z.string(), type: z.string() })),
  columns: z.array(z.array(z.unknown())).nullish(),
});

const UpstreamResponseSchema = z.object({
  status: z
    .object({
      isPartial: z.boolean().default(false),
      isEstimate: z.boolean().default(false),
    })
    .optional(),
  tables: z.array(UpstreamTableSchema),
});

function nextDayIso(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  return new Date(ms + 24 * 60 * 60 * 1000).toISOString();
}

function toNonNegativeNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export async function executeAxiomIngestBilling(args: {
  fetchImpl: typeof fetch;
  token: string;
  body: InternalReadProxyBillingAxiomIngestRequest;
  hardDeadlineMs: number;
}): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const cacheKey = `${args.body.startDate}:${args.body.endDate}`;
  const cached = axiomIngestBillingCache.get(cacheKey, startedAtMs);
  if (cached !== undefined) return cached;
  const timeoutMs = Math.min(TIMEOUT_MS, args.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
  const deadlineMs = startedAtMs + timeoutMs;

  return await withTimeoutSignal(timeoutMs, async signal => {
    // Call unbound: workerd's global fetch throws "Illegal invocation" when `this` is `args`.
    const { fetchImpl } = args;
    let response: Response;
    try {
      response = await fetchImpl(AXIOM_QUERY_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${args.token}`,
          'User-Agent': 'kilo-internal-read-proxy/1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          apl: AXIOM_INGEST_APL,
          startTime: `${args.body.startDate}T00:00:00.000Z`,
          endTime: nextDayIso(args.body.endDate),
        }),
        signal,
      });
    } catch {
      return encodeRouteOutput(
        signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        MAX_RESPONSE_BYTES
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      const retryAfter =
        response.headers.get('Retry-After') ?? response.headers.get('x-querylimit-retry-after');
      return encodeRouteOutput(mapUpstreamStatus(response.status, retryAfter), MAX_RESPONSE_BYTES);
    }
    const read = await readBoundedResponse(response, MAX_UPSTREAM_BYTES, deadlineMs);
    if (!read.ok) {
      return encodeRouteOutput(
        read.kind === 'unavailable' && signal.aborted
          ? { status: 'timeout' }
          : read.kind === 'unavailable'
            ? UPSTREAM_UNAVAILABLE
            : { status: read.kind },
        MAX_RESPONSE_BYTES
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(
        DECODER.decode(read.bytes),
        (_key, value: unknown, context?: { source?: string }) => {
          const source = context?.source;
          if (
            typeof value === 'number' &&
            source !== undefined &&
            (!Number.isFinite(value) ||
              ((value > Number.MAX_SAFE_INTEGER || value < Number.MIN_SAFE_INTEGER) &&
                /^-?\d+$/.test(source)))
          ) {
            return source;
          }
          return value;
        }
      );
    } catch {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    const parsed = UpstreamResponseSchema.safeParse(parsedJson);
    if (!parsed.success || parsed.data.status?.isPartial === true) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    const dataTables = parsed.data.tables.filter(candidate => candidate.name !== '_totals');
    if (dataTables.length !== 1) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    const table = dataTables[0];
    const rows: BillingAxiomIngestRow[] = [];
    let truncated = false;
    if (table !== undefined && table.columns !== null && table.columns !== undefined) {
      if (table.columns.length !== table.fields.length) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
      }
      const datasetIdx = table.fields.findIndex(field => field.name === 'dataset');
      const bytesIdx = table.fields.findIndex(field => field.name === 'totalBytes');
      const hoursIdx = table.fields.findIndex(field => field.name === 'hours');
      if (datasetIdx < 0 || bytesIdx < 0 || hoursIdx < 0) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
      }
      const datasetCol = table.columns[datasetIdx];
      const bytesCol = table.columns[bytesIdx];
      const hoursCol = table.columns[hoursIdx];
      if (
        datasetCol === undefined ||
        bytesCol === undefined ||
        hoursCol === undefined ||
        datasetCol.length !== bytesCol.length ||
        datasetCol.length !== hoursCol.length
      ) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
      }
      truncated = datasetCol.length > INTERNAL_READ_PROXY_BILLING_MAX_ROWS;
      const count = Math.min(datasetCol.length, INTERNAL_READ_PROXY_BILLING_MAX_ROWS);
      for (let index = 0; index < count; index += 1) {
        const rawDataset = datasetCol[index];
        const dataset =
          typeof rawDataset === 'string' && rawDataset.length > 0
            ? redactSensitive(rawDataset)
            : 'unknown';
        rows.push({
          dataset,
          totalBytes: toNonNegativeNumber(bytesCol[index]),
          hours: Math.trunc(toNonNegativeNumber(hoursCol[index])),
        });
      }
    }
    const result: InternalReadProxyBillingAxiomIngestResult = {
      status: 'ok',
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    };
    const output = encodeRouteOutput(result, MAX_RESPONSE_BYTES);
    if (output.status === 'ok') {
      axiomIngestBillingCache.set(cacheKey, output);
    }
    return output;
  });
}
