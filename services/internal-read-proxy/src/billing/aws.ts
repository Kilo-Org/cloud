import {
  INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
  type BillingAwsCostRow,
  type InternalReadProxyBillingAwsCostRequest,
  type InternalReadProxyBillingAwsCostResult,
  type InternalReadProxyBillingAwsGroupBy,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import { encodeRouteOutput, type RouteExecutionOutput } from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  redactSensitive,
} from '../upstream';

const AWS_CE_URL = 'https://ce.us-east-1.amazonaws.com/';
const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const DECODER = new TextDecoder();

const AWS_CE_CACHE_TTL_MS = 60 * 60 * 1000;
const AWS_CE_CACHE_MAX_ENTRIES = 16;
const AWS_CE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const awsCeResultCache = new Map<
  string,
  { expiresAtMs: number; byteLength: number; output: RouteExecutionOutput }
>();
let awsCeCacheBytes = 0;

function pruneAwsCeCache(nowMs: number): void {
  for (const [key, entry] of awsCeResultCache) {
    if (entry.expiresAtMs <= nowMs) {
      awsCeResultCache.delete(key);
      awsCeCacheBytes = Math.max(0, awsCeCacheBytes - entry.byteLength);
    }
  }
}

function storeAwsCeCache(key: string, output: RouteExecutionOutput, nowMs: number): void {
  const byteLength = output.encodedBody.byteLength;
  if (byteLength > AWS_CE_CACHE_MAX_BYTES) return;
  pruneAwsCeCache(nowMs);
  const existing = awsCeResultCache.get(key);
  if (existing !== undefined) {
    awsCeResultCache.delete(key);
    awsCeCacheBytes = Math.max(0, awsCeCacheBytes - existing.byteLength);
  }
  while (
    awsCeResultCache.size >= AWS_CE_CACHE_MAX_ENTRIES ||
    awsCeCacheBytes + byteLength > AWS_CE_CACHE_MAX_BYTES
  ) {
    const oldest = awsCeResultCache.entries().next().value;
    if (oldest === undefined) break;
    awsCeResultCache.delete(oldest[0]);
    awsCeCacheBytes = Math.max(0, awsCeCacheBytes - oldest[1].byteLength);
  }
  awsCeResultCache.set(key, {
    expiresAtMs: nowMs + AWS_CE_CACHE_TTL_MS,
    byteLength,
    output,
  });
  awsCeCacheBytes += byteLength;
}

let cachedCeSigner: { accessKeyId: string; secretAccessKey: string; client: AwsClient } | undefined;

function awsCeSigner(accessKeyId: string, secretAccessKey: string): AwsClient {
  if (
    cachedCeSigner?.accessKeyId === accessKeyId &&
    cachedCeSigner?.secretAccessKey === secretAccessKey
  ) {
    return cachedCeSigner.client;
  }
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    service: 'ce',
    region: 'us-east-1',
  });
  cachedCeSigner = { accessKeyId, secretAccessKey, client };
  return client;
}

function nextDayDate(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  return new Date(ms + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function groupBySpec(
  groupBy: InternalReadProxyBillingAwsGroupBy
): readonly { Type: 'DIMENSION'; Key: string }[] {
  switch (groupBy) {
    case 'service':
      return [{ Type: 'DIMENSION', Key: 'SERVICE' }];
    case 'service_instance_type':
      return [
        { Type: 'DIMENSION', Key: 'SERVICE' },
        { Type: 'DIMENSION', Key: 'INSTANCE_TYPE' },
      ];
    case 'service_usage_type':
      return [
        { Type: 'DIMENSION', Key: 'SERVICE' },
        { Type: 'DIMENSION', Key: 'USAGE_TYPE' },
      ];
  }
}

const MetricValueSchema = z.object({
  Amount: z.string().optional(),
  Unit: z.string().optional(),
});

const CeResponseSchema = z.object({
  NextPageToken: z.string().nullable().optional(),
  ResultsByTime: z
    .array(
      z.object({
        TimePeriod: z.object({ Start: z.string(), End: z.string() }),
        Groups: z
          .array(
            z.object({
              Keys: z.array(z.string()),
              Metrics: z.record(z.string(), MetricValueSchema).optional(),
            })
          )
          .optional(),
      })
    )
    .optional(),
});

function parseNumber(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function executeAwsCostExplorer(args: {
  fetchImpl: typeof fetch;
  accessKeyId: string;
  secretAccessKey: string;
  body: InternalReadProxyBillingAwsCostRequest;
  hardDeadlineMs: number;
}): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const cacheKey = `${args.body.startDate}:${args.body.endDate}:${args.body.granularity}:${args.body.groupBy}`;
  const cached = awsCeResultCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAtMs > startedAtMs) {
      return cached.output;
    }
    awsCeResultCache.delete(cacheKey);
    awsCeCacheBytes = Math.max(0, awsCeCacheBytes - cached.byteLength);
  }
  const timeoutMs = Math.min(TIMEOUT_MS, args.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
  const deadlineMs = startedAtMs + timeoutMs;

  const payload = JSON.stringify({
    TimePeriod: {
      Start: args.body.startDate,
      End: nextDayDate(args.body.endDate),
    },
    Granularity: args.body.granularity,
    Metrics: ['UnblendedCost', 'UsageQuantity'],
    GroupBy: groupBySpec(args.body.groupBy),
  });

  const signer = awsCeSigner(args.accessKeyId, args.secretAccessKey);
  return await withTimeoutSignal(timeoutMs, async signal => {
    let signed: Request;
    try {
      signed = await signer.sign(AWS_CE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'AWSInsightsIndexService.GetCostAndUsage',
          'User-Agent': 'kilo-internal-read-proxy/1.0',
        },
        body: payload,
      });
    } catch {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }

    // Call unbound: workerd's global fetch throws "Illegal invocation" when `this` is `args`.
    const { fetchImpl } = args;
    let response: Response;
    try {
      response = await fetchImpl(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: payload,
        redirect: 'manual',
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
    const parsed = CeResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    const allRows: BillingAwsCostRow[] = [];
    for (const period of parsed.data.ResultsByTime ?? []) {
      for (const group of period.Groups ?? []) {
        const unblended = group.Metrics?.UnblendedCost;
        const usage = group.Metrics?.UsageQuantity;
        const cost = parseNumber(unblended?.Amount);
        const usageQty = parseNumber(usage?.Amount);
        if (cost === 0 && usageQty === 0) continue;
        allRows.push({
          periodStart: period.TimePeriod.Start,
          periodEnd: period.TimePeriod.End,
          service: redactSensitive(group.Keys[0] ?? 'unknown'),
          dimension: redactSensitive(group.Keys[1] ?? 'all'),
          unblendedCost: cost,
          currency: redactSensitive(unblended?.Unit ?? 'USD'),
          usageQuantity: usageQty,
        });
      }
    }
    allRows.sort((left, right) => right.unblendedCost - left.unblendedCost);
    const hasNextPage =
      typeof parsed.data.NextPageToken === 'string' && parsed.data.NextPageToken.length > 0;
    const truncated = hasNextPage || allRows.length > INTERNAL_READ_PROXY_BILLING_MAX_ROWS;
    const rows = allRows.slice(0, INTERNAL_READ_PROXY_BILLING_MAX_ROWS);
    const result: InternalReadProxyBillingAwsCostResult = {
      status: 'ok',
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    };
    const output = encodeRouteOutput(result, MAX_RESPONSE_BYTES);
    if (output.status === 'ok') {
      storeAwsCeCache(cacheKey, output, Date.now());
    }
    return output;
  });
}
