import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  type BillingVercelChargeRow,
  type InternalReadProxyBillingVercelChargesRequest,
  type InternalReadProxyBillingVercelChargesResult,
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

const VERCEL_TEAM_ID = 'team_ItxRShuUkJaEd9GmXMEEgunb';
const VERCEL_CHARGES_URL = 'https://api.vercel.com/v1/billing/charges';
const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const DECODER = new TextDecoder();

const vercelBillingCache = new BillingResultCache({
  ttlMs: BILLING_RESULT_CACHE_TTL_MS,
  maxEntries: BILLING_RESULT_CACHE_MAX_ENTRIES,
  maxBytes: BILLING_RESULT_CACHE_MAX_BYTES,
});

export function invalidateVercelBillingCache(key?: string): void {
  vercelBillingCache.invalidate(key);
}

const FocusChargeLineSchema = z
  .object({
    BilledCost: z.number().finite().nullish(),
    EffectiveCost: z.number().finite().nullish(),
    ListCost: z.number().finite().nullish(),
    ConsumedQuantity: z.number().finite().nullish(),
    ConsumedUnit: z.string().nullish(),
    PricingUnit: z.string().nullish(),
    ServiceCategory: z.string().nullish(),
    ServiceName: z.string().min(1),
    SkuId: z.string().nullish(),
    RegionId: z.string().nullish(),
    ChargeCategory: z.string().min(1),
    Tags: z.record(z.string(), z.unknown()).nullish(),
  })
  .refine(
    row =>
      typeof row.BilledCost === 'number' ||
      typeof row.EffectiveCost === 'number' ||
      typeof row.ConsumedQuantity === 'number',
    'FOCUS charge row must include at least one numeric cost or quantity'
  );

function nextDayIso(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  return new Date(ms + 24 * 60 * 60 * 1000).toISOString();
}

function projectNameOf(tags: Record<string, unknown> | null | undefined): string {
  for (const candidate of [
    tags?.ProjectName,
    tags?.projectName,
    tags?.ProjectId,
    tags?.projectId,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return redactSensitive(candidate.trim());
    }
  }
  return 'team';
}

function parseAndAggregateFocusJsonl(text: string): BillingVercelChargeRow[] | null {
  const byKey = new Map<string, BillingVercelChargeRow>();
  let parsedAny = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return null;
    }
    const parsed = FocusChargeLineSchema.safeParse(json);
    if (!parsed.success) return null;
    parsedAny = true;
    const item = parsed.data;
    const projectName = projectNameOf(item.Tags);
    const serviceCategory = redactSensitive(item.ServiceCategory ?? 'unknown');
    const serviceName = redactSensitive(item.ServiceName);
    const skuId = redactSensitive(item.SkuId ?? 'unknown');
    const regionId = redactSensitive(item.RegionId ?? 'global');
    const chargeCategory = redactSensitive(item.ChargeCategory);
    const consumedUnit = redactSensitive(item.ConsumedUnit ?? 'units');
    const pricingUnit = redactSensitive(item.PricingUnit ?? 'USD');
    const key = [
      projectName,
      serviceCategory,
      serviceName,
      skuId,
      regionId,
      chargeCategory,
      consumedUnit,
      pricingUnit,
    ].join('\0');
    const existing = byKey.get(key);
    const billedCost = item.BilledCost ?? 0;
    const effectiveCost = item.EffectiveCost ?? 0;
    const listCost = item.ListCost ?? 0;
    const consumedQuantity = item.ConsumedQuantity ?? 0;
    if (existing === undefined) {
      byKey.set(key, {
        projectName,
        serviceCategory,
        serviceName,
        skuId,
        regionId,
        chargeCategory,
        consumedUnit,
        consumedQuantity,
        pricingUnit,
        billedCost,
        effectiveCost,
        listCost,
      });
    } else {
      byKey.set(key, {
        ...existing,
        consumedQuantity: existing.consumedQuantity + consumedQuantity,
        billedCost: existing.billedCost + billedCost,
        effectiveCost: existing.effectiveCost + effectiveCost,
        listCost: existing.listCost + listCost,
      });
    }
  }
  if (!parsedAny && text.trim().length > 0) return null;
  return [...byKey.values()].sort(
    (left, right) =>
      right.effectiveCost - left.effectiveCost ||
      right.billedCost - left.billedCost ||
      right.consumedQuantity - left.consumedQuantity
  );
}

export async function executeVercelBillingCharges(args: {
  fetchImpl: typeof fetch;
  token: string;
  body: InternalReadProxyBillingVercelChargesRequest;
  hardDeadlineMs: number;
}): Promise<RouteExecutionOutput> {
  const startedAtMs = Date.now();
  const cacheKey = `${args.body.startDate}:${args.body.endDate}`;
  const cached = vercelBillingCache.get(cacheKey, startedAtMs);
  if (cached !== undefined) return cached;
  const timeoutMs = Math.min(TIMEOUT_MS, args.hardDeadlineMs - startedAtMs - 1);
  if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
  const deadlineMs = startedAtMs + timeoutMs;
  const fromIso = `${args.body.startDate}T00:00:00.000Z`;
  const toIso = nextDayIso(args.body.endDate);
  const url = new URL(VERCEL_CHARGES_URL);
  url.searchParams.set('teamId', VERCEL_TEAM_ID);
  url.searchParams.set('from', fromIso);
  url.searchParams.set('to', toIso);

  return await withTimeoutSignal(timeoutMs, async signal => {
    // Call unbound: workerd's global fetch throws "Illegal invocation" when `this` is `args`.
    const { fetchImpl } = args;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${args.token}`,
          'User-Agent': 'kilo-internal-read-proxy/1.0',
          Accept: 'application/jsonl, application/json',
        },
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
    const aggregated = parseAndAggregateFocusJsonl(DECODER.decode(read.bytes));
    if (aggregated === null) {
      return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
    }
    // Keep every charge group or refuse the response at the byte limit.
    const result: InternalReadProxyBillingVercelChargesResult = {
      status: 'ok',
      rows: aggregated,
      rowCount: aggregated.length,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    };
    const output = encodeRouteOutput(result, MAX_RESPONSE_BYTES);
    if (output.status === 'ok') {
      // Cap audit metadata only. The encoded response retains the exact row count.
      output.rowCount = Math.min(result.rowCount, INTERNAL_READ_PROXY_MAX_RESULT_ROWS);
      vercelBillingCache.set(cacheKey, output);
    }
    return output;
  });
}
