import {
  INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
  type BillingAxiomIngestRow,
  type InternalReadProxyBillingAxiomIngestRequest,
  type InternalReadProxyBillingAxiomIngestResult,
} from '@kilocode/sts-contracts';
import {
  AXIOM_MAX_RESPONSE_BYTES,
  AXIOM_QUERY_URL,
  AxiomResponseSchema,
  decodeAxiomJson,
} from '../axiom/query';
import { encodeRouteOutput, type RouteExecutionOutput } from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  fetchBoundedUpstream,
  fetchBoundedUpstreamWithTimeout,
  redactSensitive,
} from '../upstream';
import {
  BILLING_RESULT_CACHE_MAX_BYTES,
  BILLING_RESULT_CACHE_MAX_ENTRIES,
  BILLING_RESULT_CACHE_TTL_MS,
  BillingResultCache,
} from './cache';

const TIMEOUT_MS = 20_000;

const axiomIngestBillingCache = new BillingResultCache({
  ttlMs: BILLING_RESULT_CACHE_TTL_MS,
  maxEntries: BILLING_RESULT_CACHE_MAX_ENTRIES,
  maxBytes: BILLING_RESULT_CACHE_MAX_BYTES,
});

export function invalidateAxiomIngestBillingCache(key?: string): void {
  axiomIngestBillingCache.invalidate(key);
}

// Server-owned aggregate query only; never exposes raw audit events or caller-supplied APL.
const BILLING_UPSTREAM_ROW_LIMIT = INTERNAL_READ_PROXY_BILLING_MAX_ROWS + 1;
const AXIOM_INGEST_APL = `['axiom-audit'] | where action == 'usageCalculated' | extend ingest_bytes = tolong(['properties.hourlyIngestBytes']), dataset = tostring(['properties.dataset']) | summarize totalBytes = sum(ingest_bytes), hours = count() by dataset | top ${BILLING_UPSTREAM_ROW_LIMIT} by totalBytes desc`;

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

  return await fetchBoundedUpstreamWithTimeout({
    timeoutMs: TIMEOUT_MS,
    hardDeadlineMs: args.hardDeadlineMs,
    timeoutValue: () => encodeRouteOutput({ status: 'timeout' }, AXIOM_MAX_RESPONSE_BYTES),
    run: async ({ signal, deadlineMs }) => {
      const fetched = await fetchBoundedUpstream({
        fetchImpl: args.fetchImpl,
        url: AXIOM_QUERY_URL,
        init: {
          method: 'POST',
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
        },
        signal,
        maxBytes: AXIOM_MAX_RESPONSE_BYTES,
        deadlineMs,
        retryAfterFallbackHeader: 'x-querylimit-retry-after',
      });
      if (!fetched.ok) return encodeRouteOutput(fetched.error, AXIOM_MAX_RESPONSE_BYTES);
      let parsedJson: unknown;
      try {
        parsedJson = decodeAxiomJson(fetched.bytes);
      } catch {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
      }
      const parsed = AxiomResponseSchema.safeParse(parsedJson);
      if (!parsed.success || parsed.data.status?.isPartial === true) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
      }
      const dataTables = parsed.data.tables.filter(candidate => candidate.name !== '_totals');
      if (dataTables.length !== 1) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
      }
      const table = dataTables[0];
      const rows: BillingAxiomIngestRow[] = [];
      let truncated = false;
      if (table !== undefined && table.columns !== null && table.columns !== undefined) {
        if (table.columns.length !== table.fields.length) {
          return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
        }
        const datasetIdx = table.fields.findIndex(field => field.name === 'dataset');
        const bytesIdx = table.fields.findIndex(field => field.name === 'totalBytes');
        const hoursIdx = table.fields.findIndex(field => field.name === 'hours');
        if (datasetIdx < 0 || bytesIdx < 0 || hoursIdx < 0) {
          return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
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
          return encodeRouteOutput(UPSTREAM_UNAVAILABLE, AXIOM_MAX_RESPONSE_BYTES);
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
      const output = encodeRouteOutput(result, AXIOM_MAX_RESPONSE_BYTES);
      if (output.status === 'ok') {
        axiomIngestBillingCache.set(cacheKey, output);
      }
      return output;
    },
  });
}
