import {
  INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
  type BillingCloudflareRow,
  type InternalReadProxyBillingCloudflareKind,
  type InternalReadProxyBillingCloudflareUsageRequest,
  type InternalReadProxyBillingCloudflareUsageResult,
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

const CF_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const DECODER = new TextDecoder();

const cloudflareBillingCache = new BillingResultCache({
  ttlMs: BILLING_RESULT_CACHE_TTL_MS,
  maxEntries: BILLING_RESULT_CACHE_MAX_ENTRIES,
  maxBytes: BILLING_RESULT_CACHE_MAX_BYTES,
});

export function invalidateCloudflareBillingCache(key?: string): void {
  cloudflareBillingCache.invalidate(key);
}

function nextDayIso(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  return new Date(ms + 24 * 60 * 60 * 1000).toISOString();
}

const GraphqlErrorSchema = z.object({
  message: z.string().optional(),
});

const GraphqlRowSchema = z.object({
  dimensions: z.record(z.string(), z.unknown()).optional(),
  sum: z.record(z.string(), z.unknown()).optional(),
  quantiles: z.record(z.string(), z.unknown()).optional(),
});

const GraphqlEnvelopeSchema = z.object({
  data: z
    .object({
      viewer: z
        .object({
          accounts: z
            .array(
              z.object({
                rows: z.array(GraphqlRowSchema).optional(),
              })
            )
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(GraphqlErrorSchema).nullable().optional(),
});

const BillableRowUpstreamSchema = z.object({
  ServiceName: z.string().optional(),
  ServiceFamilyName: z.string().optional(),
  ConsumedQuantity: z.union([z.number(), z.string()]).optional(),
  ConsumedUnit: z.string().optional(),
  BilledCost: z.union([z.number(), z.string()]).optional(),
  EffectiveCost: z.union([z.number(), z.string()]).optional(),
  BillingCurrency: z.string().optional(),
});

const BillableEnvelopeSchema = z.object({
  success: z.boolean(),
  result: z.array(BillableRowUpstreamSchema).nullable().optional(),
  errors: z
    .array(z.object({ message: z.string().optional() }))
    .nullable()
    .optional(),
});

const BILLABLE_MIN_CYCLE_DAYS = 31;
const BILLABLE_CYCLE_WIDEN_DAYS = 30;

function billableWindowFor(startDate: string, endDate: string): { from: string; to: string } {
  const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
  const endMs = Date.parse(`${endDate}T00:00:00.000Z`);
  const spanDays = Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  if (spanDays >= BILLABLE_MIN_CYCLE_DAYS) {
    return { from: startDate, to: endDate };
  }
  // Cloudflare's billable-usage endpoint returns empty when the window misses the monthly
  // billing-cycle anchor day; widen sub-31-day windows back to 31 days and surface the
  // effectiveStartDate/effectiveEndDate on the response so callers know the exact window queried.
  const widenedFrom = new Date(endMs - BILLABLE_CYCLE_WIDEN_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return { from: widenedFrom, to: endDate };
}

function toFiniteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function buildGraphqlRequest(
  kind: Exclude<InternalReadProxyBillingCloudflareKind, 'billable'>,
  accountId: string,
  startDate: string,
  endDate: string
): { query: string; variables: Record<string, string> } {
  const startIso = `${startDate}T00:00:00Z`;
  const endIso = nextDayIso(endDate);
  const variables = {
    accountTag: accountId,
    startDate,
    endDate,
    startIso,
    endIso,
  };
  switch (kind) {
    case 'workers':
      return {
        variables,
        query: `query($accountTag: String!, $startIso: Time!, $endIso: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: workersInvocationsAdaptive(
                limit: 501
                filter: { datetime_geq: $startIso, datetime_lt: $endIso }
                orderBy: [sum_requests_DESC]
              ) {
                dimensions { scriptName }
                sum { requests subrequests errors }
                quantiles { cpuTimeP50 cpuTimeP99 }
              }
            }
          }
        }`,
      };
    case 'durable_objects':
      return {
        variables,
        query: `query($accountTag: String!, $startIso: Time!, $endIso: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: durableObjectsInvocationsAdaptiveGroups(
                limit: 501
                filter: { datetime_geq: $startIso, datetime_lt: $endIso }
                orderBy: [sum_requests_DESC]
              ) {
                dimensions { scriptName }
                sum { requests responseBodySize }
              }
            }
          }
        }`,
      };
    case 'kv':
      return {
        variables,
        query: `query($accountTag: String!, $startDate: Date!, $endDate: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: kvOperationsAdaptiveGroups(
                limit: 501
                filter: { date_geq: $startDate, date_leq: $endDate }
                orderBy: [sum_requests_DESC]
              ) {
                dimensions { namespaceId actionType }
                sum { requests }
              }
            }
          }
        }`,
      };
    case 'r2':
      return {
        variables,
        query: `query($accountTag: String!, $startDate: Date!, $endDate: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: r2OperationsAdaptiveGroups(
                limit: 501
                filter: { date_geq: $startDate, date_leq: $endDate }
                orderBy: [sum_requests_DESC]
              ) {
                dimensions { bucketName actionType }
                sum { requests responseObjectSize }
              }
            }
          }
        }`,
      };
    case 'd1':
      return {
        variables,
        query: `query($accountTag: String!, $startDate: Date!, $endDate: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: d1AnalyticsAdaptiveGroups(
                limit: 501
                filter: { date_geq: $startDate, date_leq: $endDate }
                orderBy: [sum_rowsRead_DESC]
              ) {
                dimensions { databaseId }
                sum { rowsRead rowsWritten readQueries writeQueries }
              }
            }
          }
        }`,
      };
    case 'queues':
      return {
        variables,
        query: `query($accountTag: String!, $startDate: Date!, $endDate: Date!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: queueMessageOperationsAdaptiveGroups(
                limit: 501
                filter: { date_geq: $startDate, date_leq: $endDate }
                orderBy: [sum_billableOperations_DESC]
              ) {
                dimensions { queueId actionType }
                sum { billableOperations bytes }
              }
            }
          }
        }`,
      };
    case 'containers':
      return {
        variables,
        query: `query($accountTag: String!, $startIso: Time!, $endIso: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              rows: containersUsageAdaptiveGroups(
                limit: 501
                filter: { datetime_geq: $startIso, datetime_lt: $endIso }
                orderBy: [sum_cpuTimeSec_DESC]
              ) {
                dimensions { applicationId }
                sum { cpuTimeSec allocatedMemory allocatedDisk txBytes }
              }
            }
          }
        }`,
      };
  }
}

function stringField(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? redactSensitive(value) : 'unknown';
}

function normalizeGraphqlRow(
  kind: Exclude<InternalReadProxyBillingCloudflareKind, 'billable'>,
  raw: z.infer<typeof GraphqlRowSchema>
): BillingCloudflareRow {
  const dim = raw.dimensions;
  const sum = raw.sum;
  const quantiles = raw.quantiles;
  switch (kind) {
    case 'workers':
      return {
        resource: stringField(dim, 'scriptName'),
        category: 'workers_invocations',
        unit: 'requests',
        quantity: toFiniteNumber(sum?.requests),
        secondaryQuantity: toFiniteNumber(quantiles?.cpuTimeP50 ?? sum?.subrequests),
      };
    case 'durable_objects':
      return {
        resource: stringField(dim, 'scriptName'),
        category: 'durable_objects_invocations',
        unit: 'requests',
        quantity: toFiniteNumber(sum?.requests),
        secondaryQuantity: toFiniteNumber(sum?.responseBodySize),
      };
    case 'kv':
      return {
        resource: stringField(dim, 'namespaceId'),
        category: `kv_${stringField(dim, 'actionType')}`,
        unit: 'requests',
        quantity: toFiniteNumber(sum?.requests),
      };
    case 'r2':
      return {
        resource: stringField(dim, 'bucketName'),
        category: `r2_${stringField(dim, 'actionType')}`,
        unit: 'requests',
        quantity: toFiniteNumber(sum?.requests),
        secondaryQuantity: toFiniteNumber(sum?.responseObjectSize),
      };
    case 'd1':
      return {
        resource: stringField(dim, 'databaseId'),
        category: 'd1_rows',
        unit: 'rows_read',
        quantity: toFiniteNumber(sum?.rowsRead),
        secondaryQuantity: toFiniteNumber(sum?.rowsWritten),
      };
    case 'queues':
      return {
        resource: stringField(dim, 'queueId'),
        category: `queues_${stringField(dim, 'actionType')}`,
        unit: 'billable_operations',
        quantity: toFiniteNumber(sum?.billableOperations),
        secondaryQuantity: toFiniteNumber(sum?.bytes),
      };
    case 'containers':
      return {
        resource: stringField(dim, 'applicationId'),
        category: 'containers_usage',
        unit: 'cpu_seconds',
        quantity: toFiniteNumber(sum?.cpuTimeSec),
        secondaryQuantity: toFiniteNumber(sum?.allocatedMemory),
      };
  }
}

function aggregateBillableRows(
  rawRows: readonly z.infer<typeof BillableRowUpstreamSchema>[]
): BillingCloudflareRow[] {
  const byKey = new Map<string, BillingCloudflareRow>();
  for (const row of rawRows) {
    const resource = redactSensitive(row.ServiceName ?? 'unknown');
    const category = redactSensitive(row.ServiceFamilyName ?? 'cloudflare');
    const unit = redactSensitive(row.ConsumedUnit ?? 'units');
    const currency = redactSensitive(row.BillingCurrency ?? 'USD');
    const key = `${category}\0${resource}\0${unit}\0${currency}`;
    const existing = byKey.get(key);
    const quantity = toFiniteNumber(row.ConsumedQuantity);
    const billedCost = toFiniteNumber(row.BilledCost);
    const effectiveCost = toFiniteNumber(row.EffectiveCost);
    if (existing === undefined) {
      byKey.set(key, {
        resource,
        category,
        unit,
        quantity,
        billedCost,
        effectiveCost,
        currency,
      });
    } else {
      byKey.set(key, {
        ...existing,
        quantity: existing.quantity + quantity,
        billedCost: (existing.billedCost ?? 0) + billedCost,
        effectiveCost: (existing.effectiveCost ?? 0) + effectiveCost,
      });
    }
  }
  return [...byKey.values()].sort(
    (left, right) =>
      (right.effectiveCost ?? right.billedCost ?? 0) -
        (left.effectiveCost ?? left.billedCost ?? 0) || right.quantity - left.quantity
  );
}

function extractGraphqlRows(
  envelope: z.infer<typeof GraphqlEnvelopeSchema>
): readonly z.infer<typeof GraphqlRowSchema>[] | null {
  const accounts = envelope.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  const rows = accounts[0]?.rows;
  return Array.isArray(rows) ? rows : null;
}

export async function executeCloudflareBilling(args: {
  accountId: string;
  fetchImpl: typeof fetch;
  token: string;
  body: InternalReadProxyBillingCloudflareUsageRequest;
  hardDeadlineMs: number;
}): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const { accountId } = args;
  const { kind } = args.body;
  const billableWindow =
    kind === 'billable' ? billableWindowFor(args.body.startDate, args.body.endDate) : undefined;
  const cacheKey = `${accountId}:${
    billableWindow !== undefined
      ? `billable:${billableWindow.from}:${billableWindow.to}`
      : `${kind}:${args.body.startDate}:${args.body.endDate}`
  }`;
  const cached = cloudflareBillingCache.get(cacheKey, startedAtMs);
  if (cached !== undefined) return cached;
  const timeoutMs = Math.min(TIMEOUT_MS, args.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
  const deadlineMs = startedAtMs + timeoutMs;
  return await withTimeoutSignal(timeoutMs, async signal => {
    const url =
      billableWindow !== undefined
        ? `https://api.cloudflare.com/client/v4/accounts/${accountId}/billable-usage?from=${encodeURIComponent(billableWindow.from)}&to=${encodeURIComponent(billableWindow.to)}`
        : CF_GRAPHQL_URL;
    const init: RequestInit =
      kind === 'billable'
        ? {
            method: 'GET',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${args.token}`,
              'User-Agent': 'kilo-internal-read-proxy/1.0',
              Accept: 'application/json',
            },
            signal,
          }
        : {
            method: 'POST',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${args.token}`,
              'User-Agent': 'kilo-internal-read-proxy/1.0',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(
              buildGraphqlRequest(kind, accountId, args.body.startDate, args.body.endDate)
            ),
            signal,
          };
    // Call unbound: workerd's global fetch throws "Illegal invocation" when `this` is `args`.
    const { fetchImpl } = args;
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch {
      return encodeRouteOutput(
        signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        MAX_RESPONSE_BYTES
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return encodeRouteOutput(
        mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
        MAX_RESPONSE_BYTES
      );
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
      parsedJson = JSON.parse(DECODER.decode(read.bytes));
    } catch {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    if (kind === 'billable') {
      const envelope = BillableEnvelopeSchema.safeParse(parsedJson);
      if (!envelope.success) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
      }
      if (envelope.data.success === false) {
        return encodeRouteOutput(
          {
            status: 'query_error',
            code: 'cloudflare_billable_error',
            message: redactSensitive(
              envelope.data.errors?.[0]?.message ?? 'Cloudflare billable usage query failed'
            ).slice(0, 256),
          },
          MAX_RESPONSE_BYTES
        );
      }
      const allRows = aggregateBillableRows(envelope.data.result ?? []);
      const truncated = allRows.length > INTERNAL_READ_PROXY_BILLING_MAX_ROWS;
      const rows = allRows.slice(0, INTERNAL_READ_PROXY_BILLING_MAX_ROWS);
      const result: InternalReadProxyBillingCloudflareUsageResult = {
        status: 'ok',
        kind: 'billable',
        effectiveStartDate: billableWindow?.from,
        effectiveEndDate: billableWindow?.to,
        rows,
        rowCount: rows.length,
        truncated,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      };
      const output = encodeRouteOutput(result, MAX_RESPONSE_BYTES);
      if (output.status === 'ok') {
        cloudflareBillingCache.set(cacheKey, output);
      }
      return output;
    }

    const envelope = GraphqlEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    if (envelope.data.errors && envelope.data.errors.length > 0) {
      return encodeRouteOutput(
        {
          status: 'query_error',
          code: 'cloudflare_graphql_error',
          message: redactSensitive(
            envelope.data.errors[0]?.message ?? 'Cloudflare GraphQL query failed'
          ).slice(0, 256),
        },
        MAX_RESPONSE_BYTES
      );
    }
    const rawRows = extractGraphqlRows(envelope.data);
    if (rawRows === null) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    const normalized = rawRows.map(item => normalizeGraphqlRow(kind, item));
    const truncated = normalized.length > INTERNAL_READ_PROXY_BILLING_MAX_ROWS;
    const rows = normalized.slice(0, INTERNAL_READ_PROXY_BILLING_MAX_ROWS);
    const result: InternalReadProxyBillingCloudflareUsageResult = {
      status: 'ok',
      kind,
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    };
    const output = encodeRouteOutput(result, MAX_RESPONSE_BYTES);
    if (output.status === 'ok') {
      cloudflareBillingCache.set(cacheKey, output);
    }
    return output;
  });
}
