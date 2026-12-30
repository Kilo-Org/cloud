import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isUniqueViolation } from '@/lib/db-errors';
import {
  BILLING_HEALTH_WINDOW_MS,
  cloudBillingSkuIdSchema,
  MAX_USAGE_SEARCH_ID_LENGTH,
  MAX_USAGE_SUBJECT_ID_LENGTH,
  cloudBillingAmountMicrodollars,
  createCloudBillingSkuInputSchema,
  normalizeCloudBillingSkuRate,
  STALE_OPEN_INTERVAL_MS,
  validateChargeFilterExclusivity,
  validateUsageWindowBounds,
} from '@/lib/cloud-billing-sku';
import {
  ContainerUsageAnalyticsError,
  queryContainerUsageAnalytics,
  type ContainerUsageAnalyticsResult,
} from '@/lib/cloudflare/container-usage-analytics';
import { sharedContainerCapacity } from '@/lib/cloudflare/container-capacity';
import { isCloudAgentService } from '@kilocode/worker-utils/cloud-agent-compute';
import {
  cloud_billing_sku,
  compute_usage_charge,
  container_usage_interval,
  container_usage_segment,
  type CloudBillingSku,
  type ContainerUsageInterval,
  type ContainerUsageSegment,
} from '@kilocode/db/schema';
import {
  CONTAINER_USAGE_CLOSE_REASONS,
  CONTAINER_USAGE_INTERVAL_STATUSES,
  CONTAINER_USAGE_SUBJECT_TYPES,
} from '@kilocode/db/schema-types';
import { TRPCError } from '@trpc/server';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { and, asc, desc, eq, gt, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';

export type SerializedCloudBillingSku = Omit<CloudBillingSku, 'created_at'> & {
  created_at: string;
};

export function serializeCloudBillingSku(sku: CloudBillingSku): SerializedCloudBillingSku {
  return {
    ...sku,
    rate_cents_per_unit: normalizeCloudBillingSkuRate(sku.rate_cents_per_unit),
    created_at: new Date(sku.created_at).toISOString(),
  };
}

const usageSearchSchema = z
  .object({
    search: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('recent') }),
      z.object({
        kind: z.literal('interval'),
        id: z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH),
      }),
      z.object({
        kind: z.literal('session'),
        id: z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH),
        start: z.iso.datetime(),
        end: z.iso.datetime(),
      }),
      z.object({
        kind: z.literal('subject'),
        subjectType: z.enum(CONTAINER_USAGE_SUBJECT_TYPES),
        subjectId: z.string().trim().min(1).max(MAX_USAGE_SUBJECT_ID_LENGTH),
        start: z.iso.datetime(),
        end: z.iso.datetime(),
      }),
    ]),
    status: z.enum(CONTAINER_USAGE_INTERVAL_STATUSES).optional(),
    closeReason: z.enum(CONTAINER_USAGE_CLOSE_REASONS).optional(),
    skuId: cloudBillingSkuIdSchema.optional(),
    cursor: z
      .object({
        startedAt: z.iso.datetime(),
        id: z.string().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH),
      })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(100).default(25),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.search.kind === 'subject' || input.search.kind === 'session') {
      validateUsageWindow(input.search.start, input.search.end, context);
    }
  });

const chargeSearchSchema = z
  .object({
    userId: z.string().trim().min(1).max(MAX_USAGE_SUBJECT_ID_LENGTH).optional(),
    organizationId: z.string().uuid().optional(),
    intervalId: z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH).optional(),
    sessionId: z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH).optional(),
    skuId: cloudBillingSkuIdSchema.optional(),
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    cursor: z
      .object({ createdAt: z.iso.datetime(), usageSource: z.string(), usageSourceId: z.string() })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(100).default(25),
  })
  .strict()
  .superRefine((input, context) => {
    validateUsageWindow(input.start, input.end, context);
    const exclusivityError = validateChargeFilterExclusivity(
      input.userId ?? '',
      input.organizationId ?? ''
    );
    if (exclusivityError) {
      context.addIssue({
        code: 'custom',
        path: ['organizationId'],
        message: exclusivityError,
      });
    }
  });

const segmentSearchSchema = z
  .object({
    intervalId: z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH),
    afterSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(500).default(200),
  })
  .strict();

const MAX_RECONCILIATION_RUNS = 15;

const usageSummarySchema = z
  .object({
    subjectType: z.enum(CONTAINER_USAGE_SUBJECT_TYPES),
    subjectId: z.string().trim().min(1).max(MAX_USAGE_SUBJECT_ID_LENGTH),
    start: z.iso.datetime(),
    end: z.iso.datetime(),
  })
  .strict()
  .superRefine((input, context) => {
    validateUsageWindow(input.start, input.end, context);
  });

const usageReconciliationSchema = z
  .object({
    subjectType: z.enum(CONTAINER_USAGE_SUBJECT_TYPES),
    subjectId: z.string().trim().min(1).max(MAX_USAGE_SUBJECT_ID_LENGTH),
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    intervalIds: z
      .array(z.string().trim().min(1).max(MAX_USAGE_SEARCH_ID_LENGTH))
      .min(1)
      .max(MAX_RECONCILIATION_RUNS),
  })
  .strict()
  .superRefine((input, context) => {
    validateUsageWindow(input.start, input.end, context);
  });

const PROVIDER_BOUNDARY_PADDING_MS = 5_000;
const CAPACITY_CROSS_CHECK_RELATIVE_TOLERANCE = 1e-6;
const COMPARISON_METHOD =
  'Cloudflare memory and disk byte-seconds are queried with five seconds of boundary tolerance, normalized by configured instance capacity, and compared with accepted meter seconds for each exact meter run. CPU time is included as a secondary usage diagnostic.';
const usageMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(512))
  .refine(
    metadata => Object.keys(metadata).length <= 16,
    'Metadata may contain at most 16 entries'
  );

function validateUsageWindow(startValue: string, endValue: string, context: z.RefinementCtx): void {
  const error = validateUsageWindowBounds(
    new Date(startValue).getTime(),
    new Date(endValue).getTime()
  );
  if (error) {
    context.addIssue({ code: 'custom', path: ['end'], message: error });
  }
}

export type SerializedUsageInterval = Pick<
  ContainerUsageInterval,
  | 'id'
  | 'service'
  | 'instance_id'
  | 'start_epoch_ms'
  | 'cloud_billing_sku_id'
  | 'subject_type'
  | 'subject_id'
  | 'actor_type'
  | 'actor_id'
  | 'last_heartbeat_seq'
  | 'confirmed_seconds'
  | 'close_reason'
  | 'exit_code'
  | 'final_stop_seq'
  | 'status'
  | 'session_id'
  | 'billing_mode'
  | 'rate_cents_per_unit'
  | 'settled_billable_seconds'
> & {
  started_at: string;
  last_seen_at: string;
  stopped_at: string | null;
  settled_amount_microdollars: number | null;
};

export function serializeUsageInterval(interval: ContainerUsageInterval): SerializedUsageInterval {
  return {
    id: interval.id,
    service: interval.service,
    instance_id: interval.instance_id,
    start_epoch_ms: interval.start_epoch_ms,
    cloud_billing_sku_id: interval.cloud_billing_sku_id,
    subject_type: interval.subject_type,
    subject_id: interval.subject_id,
    actor_type: interval.actor_type,
    actor_id: interval.actor_id,
    last_heartbeat_seq: interval.last_heartbeat_seq,
    confirmed_seconds: interval.confirmed_seconds,
    close_reason: interval.close_reason,
    exit_code: interval.exit_code,
    final_stop_seq: interval.final_stop_seq,
    status: interval.status,
    session_id: interval.session_id,
    billing_mode: interval.billing_mode,
    rate_cents_per_unit: interval.rate_cents_per_unit
      ? normalizeCloudBillingSkuRate(interval.rate_cents_per_unit)
      : null,
    settled_billable_seconds: interval.settled_billable_seconds,
    settled_amount_microdollars: interval.rate_cents_per_unit
      ? cloudBillingAmountMicrodollars(
          interval.rate_cents_per_unit,
          interval.settled_billable_seconds
        )
      : null,
    started_at: new Date(interval.started_at).toISOString(),
    last_seen_at: new Date(interval.last_seen_at).toISOString(),
    stopped_at: interval.stopped_at ? new Date(interval.stopped_at).toISOString() : null,
  };
}

export type SerializedUsageCharge = {
  usage_source: string;
  usage_source_id: string;
  payer_type: 'user' | 'org';
  payer_id: string;
  cloud_billing_sku_id: string;
  quantity: string;
  rate_cents_per_unit: string;
  amount_microdollars: number;
  created_at: string;
  service: string | null;
  interval_id: string | null;
  session_id: string | null;
};

export function serializeUsageCharge(charge: {
  usageSource: string;
  usageSourceId: string;
  userId: string | null;
  organizationId: string | null;
  skuId: string;
  quantity: string;
  rate: string;
  amountMicrodollars: number;
  createdAt: string;
  service: string | null;
  intervalId: string | null;
  sessionId: string | null;
}): SerializedUsageCharge {
  const payerId = charge.userId ?? charge.organizationId;
  if (!payerId)
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Charge payer is invalid' });
  return {
    usage_source: charge.usageSource,
    usage_source_id: charge.usageSourceId,
    payer_type: charge.userId ? 'user' : 'org',
    payer_id: payerId,
    cloud_billing_sku_id: charge.skuId,
    quantity: normalizeCloudBillingSkuRate(charge.quantity),
    rate_cents_per_unit: normalizeCloudBillingSkuRate(charge.rate),
    amount_microdollars: charge.amountMicrodollars,
    created_at: new Date(charge.createdAt).toISOString(),
    service: charge.service,
    interval_id: charge.intervalId,
    session_id: charge.sessionId,
  };
}

export type SerializedUsageSegment = Pick<
  ContainerUsageSegment,
  'interval_id' | 'seq' | 'reported_seconds' | 'usage_seconds'
> & {
  received_at: string;
};

export function serializeUsageSegment(segment: ContainerUsageSegment): SerializedUsageSegment {
  return {
    interval_id: segment.interval_id,
    seq: segment.seq,
    reported_seconds: segment.reported_seconds,
    usage_seconds: segment.usage_seconds,
    received_at: new Date(segment.received_at).toISOString(),
  };
}

function parseUsageMetadata(metadata: unknown): Record<string, string> {
  const parsed = usageMetadataSchema.safeParse(metadata ?? {});
  if (!parsed.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stored usage metadata is invalid',
    });
  }
  return parsed.data;
}

export type ReconciliationStatus =
  | 'compared'
  | 'missing_from_cloudflare'
  | 'ambiguous_application'
  | 'provider_partial'
  | 'comparison_unavailable';

type MeterReconciliationRow = {
  key: string;
  providerInstanceId: string | null;
  meterInstanceIds: Set<string>;
  services: Set<string>;
  skuIds: Set<string>;
  intervalIds: Set<string>;
  acceptedSeconds: number;
  startedAt: string;
  endedAt: string;
  identityIssue: string | null;
};

const cloudAgentProviderIdentitySchema = z
  .object({ durable_object_id: z.string().trim().min(1).max(256) })
  .passthrough();

function providerIdentityForMeterRow(row: {
  service: string;
  instanceId: string;
  metadata: unknown;
}): { instanceId: string | null; issue: string | null } {
  if (row.service === 'gastown') {
    return { instanceId: row.instanceId, issue: null };
  }
  if (isCloudAgentService(row.service)) {
    const metadata = cloudAgentProviderIdentitySchema.safeParse(row.metadata);
    if (!metadata.success) {
      return {
        instanceId: null,
        issue: 'Cloud Agent usage metadata does not contain a valid durable_object_id.',
      };
    }
    return {
      instanceId: metadata.data.durable_object_id,
      issue: null,
    };
  }
  return {
    instanceId: null,
    issue: `Service ${row.service} has no Cloudflare physical-identity mapping.`,
  };
}

function addMeterReconciliationRow(
  rows: Map<string, MeterReconciliationRow>,
  meter: {
    intervalId: string;
    service: string;
    instanceId: string;
    skuId: string;
    metadata: unknown;
    acceptedSeconds: number;
    startedAt: string;
    endedAt: string;
  }
): void {
  const providerIdentity = providerIdentityForMeterRow(meter);
  const key = meter.intervalId;
  let row = rows.get(key);
  if (!row) {
    row = {
      key,
      providerInstanceId: providerIdentity.instanceId,
      meterInstanceIds: new Set(),
      services: new Set(),
      skuIds: new Set(),
      intervalIds: new Set(),
      acceptedSeconds: 0,
      startedAt: meter.startedAt,
      endedAt: meter.endedAt,
      identityIssue: providerIdentity.issue,
    };
    rows.set(key, row);
  }
  row.meterInstanceIds.add(meter.instanceId);
  row.services.add(meter.service);
  row.skuIds.add(meter.skuId);
  row.intervalIds.add(meter.intervalId);
  row.acceptedSeconds += meter.acceptedSeconds;
  if (providerIdentity.issue) row.identityIssue = providerIdentity.issue;
}

function providerErrorCode(
  error: ContainerUsageAnalyticsError
): 'PRECONDITION_FAILED' | 'BAD_GATEWAY' {
  return error.code === 'missing_config' ||
    error.code === 'outside_retention' ||
    error.code === 'request_limit_exceeded' ||
    error.code === 'dataset_unavailable' ||
    error.code === 'dataset_disabled' ||
    error.code === 'fields_unavailable'
    ? 'PRECONDITION_FAILED'
    : 'BAD_GATEWAY';
}

function normalizedReconciliationRows(
  meterRows: MeterReconciliationRow[],
  provider: ContainerUsageAnalyticsResult | null
) {
  const providerByRun = new Map<string, ContainerUsageAnalyticsResult['rows']>();
  const partialUsageRunKeys = new Set(provider?.usagePartialRunKeys ?? []);
  const unavailableRuns = new Map(
    provider?.usageUnavailableRuns.map(run => [run.runKey, run.reason] as const) ?? []
  );
  for (const row of provider?.rows ?? []) {
    const existing = providerByRun.get(row.runKey);
    if (existing) existing.push(row);
    else providerByRun.set(row.runKey, [row]);
  }

  return meterRows.map(meter => {
    const candidates = meter.providerInstanceId
      ? (providerByRun.get(meter.key) ?? []).filter(
          candidate => candidate.instanceId === meter.providerInstanceId
        )
      : [];
    const providerApplicationIds = candidates.map(candidate => candidate.applicationId).sort();
    let status: ReconciliationStatus;
    let statusDetail: string;
    let matchedProvider: ContainerUsageAnalyticsResult['rows'][number] | null = null;
    let providerMemorySeconds: number | null = null;
    let providerDiskSeconds: number | null = null;
    let providerMemoryDifferenceSeconds: number | null = null;
    let providerMemoryDifferencePercent: number | null = null;
    let providerDiskDifferenceSeconds: number | null = null;
    let providerDiskDifferencePercent: number | null = null;
    let provisionedMemoryBytes: number | null = null;
    let provisionedDiskBytes: number | null = null;
    if (meter.identityIssue) {
      status = 'comparison_unavailable';
      statusDetail = meter.identityIssue;
    } else if (unavailableRuns.get(meter.key) === 'outside_retention') {
      status = 'comparison_unavailable';
      statusDetail = 'This run is outside Cloudflare Analytics retention.';
    } else if (candidates.length === 0) {
      const usagePartial = partialUsageRunKeys.has(meter.key);
      status = usagePartial ? 'provider_partial' : 'missing_from_cloudflare';
      statusDetail = usagePartial
        ? 'Cloudflare returned partial data, so this instance cannot be classified as missing.'
        : 'No Cloudflare row matched this recorded physical instance in the selected window.';
    } else if (candidates.length !== 1) {
      status = 'ambiguous_application';
      statusDetail = 'Multiple Cloudflare applications returned this physical instance ID.';
    } else if (partialUsageRunKeys.has(meter.key)) {
      status = 'provider_partial';
      statusDetail = 'Cloudflare returned only part of the required provider data.';
    } else {
      matchedProvider = candidates[0] ?? null;
      const provisionedCapacity = sharedContainerCapacity(meter.services);
      if (!provisionedCapacity) {
        status = 'comparison_unavailable';
        statusDetail = 'The recorded service has no single verified provisioned-capacity mapping.';
      } else {
        provisionedMemoryBytes = provisionedCapacity.memoryBytes;
        provisionedDiskBytes = provisionedCapacity.diskBytes;
        providerMemorySeconds =
          matchedProvider.usage.allocatedMemory / provisionedCapacity.memoryBytes;
        providerDiskSeconds = matchedProvider.usage.allocatedDisk / provisionedCapacity.diskBytes;
        providerMemoryDifferenceSeconds = providerMemorySeconds - meter.acceptedSeconds;
        providerDiskDifferenceSeconds = providerDiskSeconds - meter.acceptedSeconds;
        if (meter.acceptedSeconds > 0) {
          providerMemoryDifferencePercent =
            (providerMemoryDifferenceSeconds / meter.acceptedSeconds) * 100;
          providerDiskDifferencePercent =
            (providerDiskDifferenceSeconds / meter.acceptedSeconds) * 100;
        }
        const capacityCrossCheckDifference = Math.abs(providerMemorySeconds - providerDiskSeconds);
        const capacityCrossCheckScale = Math.max(1, providerMemorySeconds, providerDiskSeconds);
        if (
          capacityCrossCheckDifference / capacityCrossCheckScale >
          CAPACITY_CROSS_CHECK_RELATIVE_TOLERANCE
        ) {
          status = 'compared';
          statusDetail =
            'Provider memory and disk allocation equivalents differ; review both variances.';
        } else {
          status = 'compared';
          statusDetail = 'Provider memory and disk allocation equivalents agree.';
        }
      }
    }

    return {
      instanceId: meter.providerInstanceId ?? [...meter.meterInstanceIds].sort()[0] ?? 'unknown',
      providerInstanceId: meter.providerInstanceId,
      meterInstanceIds: [...meter.meterInstanceIds].sort(),
      services: [...meter.services].sort(),
      providerApplicationIds,
      skuIds: [...meter.skuIds].sort(),
      intervalIds: [...meter.intervalIds].sort(),
      intervalCount: meter.intervalIds.size,
      meterAcceptedSeconds: meter.acceptedSeconds,
      meterStartedAt: meter.startedAt,
      meterEndedAt: meter.endedAt,
      providerMemorySeconds,
      providerDiskSeconds,
      providerMemoryDifferenceSeconds,
      providerMemoryDifferencePercent,
      providerDiskDifferenceSeconds,
      providerDiskDifferencePercent,
      provisionedMemoryBytes,
      provisionedDiskBytes,
      providerCpuTimeSec: matchedProvider?.usage.cpuTimeSec ?? null,
      providerAllocatedMemoryByteSeconds: matchedProvider?.usage.allocatedMemory ?? null,
      providerAllocatedDiskByteSeconds: matchedProvider?.usage.allocatedDisk ?? null,
      providerTxBytes: matchedProvider?.usage.txBytes ?? null,
      status,
      statusDetail,
    };
  });
}

type UsageReconciliationInput = z.infer<typeof usageReconciliationSchema>;
type QueryContainerUsageAnalytics = typeof queryContainerUsageAnalytics;

export async function reconcileUsageWithCloudflare(
  input: UsageReconciliationInput,
  queryProvider: QueryContainerUsageAnalytics = queryContainerUsageAnalytics
) {
  const meterSegments = await db
    .select({
      intervalId: container_usage_interval.id,
      service: container_usage_interval.service,
      instanceId: container_usage_interval.instance_id,
      skuId: container_usage_interval.cloud_billing_sku_id,
      metadata: container_usage_interval.metadata,
      startedAt: container_usage_interval.started_at,
      lastSeenAt: container_usage_interval.last_seen_at,
      stoppedAt: container_usage_interval.stopped_at,
      acceptedSeconds:
        sql<number>`coalesce(sum(${container_usage_segment.usage_seconds}), 0)`.mapWith(Number),
    })
    .from(container_usage_interval)
    .leftJoin(
      container_usage_segment,
      eq(container_usage_interval.id, container_usage_segment.interval_id)
    )
    .where(
      and(
        eq(container_usage_interval.subject_type, input.subjectType),
        eq(container_usage_interval.subject_id, input.subjectId),
        inArray(container_usage_interval.id, input.intervalIds),
        lt(container_usage_interval.started_at, input.end),
        gt(container_usage_interval.last_seen_at, input.start)
      )
    )
    .groupBy(
      container_usage_interval.id,
      container_usage_interval.service,
      container_usage_interval.instance_id,
      container_usage_interval.cloud_billing_sku_id,
      container_usage_interval.metadata,
      container_usage_interval.started_at,
      container_usage_interval.last_seen_at,
      container_usage_interval.stopped_at
    )
    .orderBy(asc(container_usage_interval.started_at), asc(container_usage_interval.id));

  const grouped = new Map<string, MeterReconciliationRow>();
  for (const meterSegment of meterSegments) {
    addMeterReconciliationRow(grouped, {
      ...meterSegment,
      startedAt: new Date(meterSegment.startedAt).toISOString(),
      endedAt: new Date(meterSegment.stoppedAt ?? meterSegment.lastSeenAt).toISOString(),
    });
  }
  const meterRows = [...grouped.values()];
  const providerRuns = meterRows.flatMap(row =>
    row.providerInstanceId
      ? [
          {
            key: row.key,
            instanceId: row.providerInstanceId,
            start: new Date(Date.parse(row.startedAt) - PROVIDER_BOUNDARY_PADDING_MS).toISOString(),
            end: new Date(Date.parse(row.endedAt) + PROVIDER_BOUNDARY_PADDING_MS).toISOString(),
          },
        ]
      : []
  );
  if (providerRuns.length > MAX_RECONCILIATION_RUNS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `The selected records contain ${providerRuns.length} Cloudflare runs (maximum ${MAX_RECONCILIATION_RUNS}).`,
    });
  }

  let provider: ContainerUsageAnalyticsResult | null = null;
  if (providerRuns.length > 0) {
    try {
      provider = await queryProvider({ runs: providerRuns });
    } catch (error) {
      if (error instanceof ContainerUsageAnalyticsError) {
        throw new TRPCError({
          code: providerErrorCode(error),
          message: error.message,
          cause: error,
        });
      }
      throw error;
    }
  }

  const rows = normalizedReconciliationRows(meterRows, provider);
  const countStatus = (status: ReconciliationStatus) =>
    rows.filter(row => row.status === status).length;
  const totalMeterSeconds = rows.reduce((total, row) => total + row.meterAcceptedSeconds, 0);
  return {
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    start: input.start,
    end: input.end,
    generatedAt: new Date().toISOString(),
    comparison: {
      available: true as const,
      method: 'capacity_equivalent' as const,
      description: COMPARISON_METHOD,
    },
    totals: {
      meterAcceptedSeconds: totalMeterSeconds,
      intervalCount: new Set(meterSegments.map(row => row.intervalId)).size,
      meterRuns: rows.length,
      queriedCloudflareRuns: providerRuns.length,
    },
    counts: {
      compared: countStatus('compared'),
      missing: countStatus('missing_from_cloudflare'),
      ambiguous: countStatus('ambiguous_application'),
      partial: countStatus('provider_partial'),
      comparisonUnavailable: countStatus('comparison_unavailable'),
    },
    provider: {
      requested: provider !== null,
      partial: provider?.partial ?? false,
      issues: provider?.issues ?? [],
      rawResponses: provider?.rawResponses ?? [],
    },
    rows,
  };
}

export const cloudBillingSkusRouter = createTRPCRouter({
  list: adminProcedure.query(async (): Promise<SerializedCloudBillingSku[]> => {
    const rows = await db
      .select()
      .from(cloud_billing_sku)
      .orderBy(desc(cloud_billing_sku.created_at));
    return rows.map(serializeCloudBillingSku);
  }),

  searchUsageIntervals: adminProcedure.input(usageSearchSchema).query(async ({ input }) => {
    const predicates: SQL[] = [];
    if (input.search.kind === 'recent') {
      const sharedPredicates: SQL[] = [];
      if (input.closeReason || input.skuId) {
        const recentCutoff = new Date(Date.now() - BILLING_HEALTH_WINDOW_MS).toISOString();
        sharedPredicates.push(gt(container_usage_interval.last_seen_at, recentCutoff));
      }
      if (input.closeReason) {
        sharedPredicates.push(eq(container_usage_interval.close_reason, input.closeReason));
      }
      if (input.skuId) {
        sharedPredicates.push(eq(container_usage_interval.cloud_billing_sku_id, input.skuId));
      }
      if (input.status || input.closeReason) {
        const statusPredicate = eq(container_usage_interval.status, input.status ?? 'closed');
        const rows = await db
          .select()
          .from(container_usage_interval)
          .where(and(statusPredicate, ...sharedPredicates))
          .orderBy(desc(container_usage_interval.last_seen_at), desc(container_usage_interval.id))
          .limit(input.limit);
        return { items: rows.map(serializeUsageInterval), nextCursor: null };
      }
      const recentByStatus = (status: 'open' | 'closed') =>
        db
          .select()
          .from(container_usage_interval)
          .where(and(eq(container_usage_interval.status, status), ...sharedPredicates))
          .orderBy(desc(container_usage_interval.last_seen_at), desc(container_usage_interval.id))
          .limit(input.limit);
      const rows = await recentByStatus('open')
        .unionAll(recentByStatus('closed'))
        .orderBy(sql`"last_seen_at" DESC`, sql`"id" DESC`)
        .limit(input.limit);
      return { items: rows.map(serializeUsageInterval), nextCursor: null };
    }
    if (input.search.kind === 'interval') {
      predicates.push(eq(container_usage_interval.id, input.search.id));
    } else if (input.search.kind === 'session') {
      // session_id is the authoritative, dedicated interval column. The bounded
      // time range keeps this unindexed support lookup selective until an index
      // can be added in a separate schema change.
      predicates.push(
        eq(container_usage_interval.session_id, input.search.id),
        gte(container_usage_interval.started_at, input.search.start),
        lt(container_usage_interval.started_at, input.search.end)
      );
    } else {
      predicates.push(
        eq(container_usage_interval.subject_type, input.search.subjectType),
        eq(container_usage_interval.subject_id, input.search.subjectId),
        lt(container_usage_interval.started_at, input.search.end),
        sql`exists (
          select 1 from ${container_usage_segment}
          where ${container_usage_segment.interval_id} = ${container_usage_interval.id}
            and ${container_usage_segment.received_at} >= ${input.search.start}
            and ${container_usage_segment.received_at} < ${input.search.end}
        )`
      );
    }
    if (input.status) predicates.push(eq(container_usage_interval.status, input.status));
    if (input.closeReason) {
      predicates.push(eq(container_usage_interval.close_reason, input.closeReason));
    }
    if (input.skuId) {
      predicates.push(eq(container_usage_interval.cloud_billing_sku_id, input.skuId));
    }
    if (input.cursor) {
      const startedAt = input.cursor.startedAt;
      const sameTimestamp = and(
        eq(container_usage_interval.started_at, startedAt),
        lt(container_usage_interval.id, input.cursor.id)
      );
      const cursorPredicate = sameTimestamp
        ? or(lt(container_usage_interval.started_at, startedAt), sameTimestamp)
        : lt(container_usage_interval.started_at, startedAt);
      if (cursorPredicate) predicates.push(cursorPredicate);
    }

    const rows = await db
      .select()
      .from(container_usage_interval)
      .where(and(...predicates))
      .orderBy(desc(container_usage_interval.started_at), desc(container_usage_interval.id))
      .limit(input.limit + 1);
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(serializeUsageInterval),
      nextCursor:
        hasMore && last
          ? { startedAt: new Date(last.started_at).toISOString(), id: last.id }
          : null,
    };
  }),

  searchUsageCharges: adminProcedure.input(chargeSearchSchema).query(async ({ input }) => {
    const predicates: SQL[] = [
      gte(compute_usage_charge.created_at, input.start),
      lt(compute_usage_charge.created_at, input.end),
    ];
    if (input.userId) predicates.push(eq(compute_usage_charge.user_id, input.userId));
    if (input.organizationId) {
      predicates.push(eq(compute_usage_charge.organization_id, input.organizationId));
    }
    if (input.intervalId) {
      predicates.push(
        eq(compute_usage_charge.usage_source, 'container_usage_segment'),
        sql`${compute_usage_charge.usage_source_id} in (
          select ${container_usage_segment.idempotency_key} from ${container_usage_segment}
          where ${container_usage_segment.interval_id} = ${input.intervalId}
        )`
      );
    }
    if (input.sessionId) predicates.push(eq(container_usage_interval.session_id, input.sessionId));
    if (input.skuId) predicates.push(eq(compute_usage_charge.cloud_billing_sku_id, input.skuId));
    if (input.cursor) {
      predicates.push(
        or(
          lt(compute_usage_charge.created_at, input.cursor.createdAt),
          and(
            eq(compute_usage_charge.created_at, input.cursor.createdAt),
            sql`(${compute_usage_charge.usage_source}, ${compute_usage_charge.usage_source_id}) < (${input.cursor.usageSource}, ${input.cursor.usageSourceId})`
          )
        ) ?? sql`false`
      );
    }
    const rows = await db
      .select({
        usageSource: compute_usage_charge.usage_source,
        usageSourceId: compute_usage_charge.usage_source_id,
        userId: compute_usage_charge.user_id,
        organizationId: compute_usage_charge.organization_id,
        skuId: compute_usage_charge.cloud_billing_sku_id,
        quantity: compute_usage_charge.quantity,
        rate: compute_usage_charge.rate_cents_per_unit,
        amountMicrodollars: compute_usage_charge.amount_microdollars,
        createdAt: compute_usage_charge.created_at,
        service: container_usage_interval.service,
        intervalId: container_usage_interval.id,
        sessionId: container_usage_interval.session_id,
      })
      .from(compute_usage_charge)
      .leftJoin(
        container_usage_segment,
        and(
          eq(compute_usage_charge.usage_source, 'container_usage_segment'),
          eq(compute_usage_charge.usage_source_id, container_usage_segment.idempotency_key)
        )
      )
      .leftJoin(
        container_usage_interval,
        eq(container_usage_segment.interval_id, container_usage_interval.id)
      )
      .where(and(...predicates))
      .orderBy(
        desc(compute_usage_charge.created_at),
        desc(compute_usage_charge.usage_source),
        desc(compute_usage_charge.usage_source_id)
      )
      .limit(input.limit + 1);
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(serializeUsageCharge),
      nextCursor:
        hasMore && last
          ? {
              createdAt: new Date(last.createdAt).toISOString(),
              usageSource: last.usageSource,
              usageSourceId: last.usageSourceId,
            }
          : null,
    };
  }),

  listUsageSegments: adminProcedure.input(segmentSearchSchema).query(async ({ input }) => {
    const [interval] = await db
      .select({ id: container_usage_interval.id, metadata: container_usage_interval.metadata })
      .from(container_usage_interval)
      .where(eq(container_usage_interval.id, input.intervalId))
      .limit(1);
    if (!interval) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Usage interval not found' });
    }
    const predicates = [eq(container_usage_segment.interval_id, input.intervalId)];
    if (input.afterSeq) predicates.push(gt(container_usage_segment.seq, input.afterSeq));
    const rows = await db
      .select()
      .from(container_usage_segment)
      .where(and(...predicates))
      .orderBy(container_usage_segment.seq)
      .limit(input.limit + 1);
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    return {
      metadata: parseUsageMetadata(interval.metadata),
      items: page.map(serializeUsageSegment),
      nextCursor: hasMore ? (page.at(-1)?.seq ?? null) : null,
    };
  }),

  getUsageSummary: adminProcedure.input(usageSummarySchema).query(async ({ input }) => {
    const rows = await db
      .select({
        skuId: container_usage_interval.cloud_billing_sku_id,
        skuName: cloud_billing_sku.name,
        rateCentsPerSecond: cloud_billing_sku.rate_cents_per_unit,
        acceptedSeconds:
          sql<number>`coalesce(sum(${container_usage_segment.usage_seconds}), 0)`.mapWith(Number),
        intervals: sql<number>`count(distinct ${container_usage_interval.id})`.mapWith(Number),
        estimatedCents:
          sql<string>`coalesce(sum(${container_usage_segment.usage_seconds}::numeric * ${cloud_billing_sku.rate_cents_per_unit}), 0)::text`.mapWith(
            String
          ),
        totalAcceptedSeconds:
          sql<number>`sum(sum(${container_usage_segment.usage_seconds})) over ()`.mapWith(Number),
        totalEstimatedCents:
          sql<string>`sum(sum(${container_usage_segment.usage_seconds}::numeric * ${cloud_billing_sku.rate_cents_per_unit})) over ()::text`.mapWith(
            String
          ),
      })
      .from(container_usage_segment)
      .innerJoin(
        container_usage_interval,
        eq(container_usage_segment.interval_id, container_usage_interval.id)
      )
      .innerJoin(
        cloud_billing_sku,
        eq(container_usage_interval.cloud_billing_sku_id, cloud_billing_sku.id)
      )
      .where(
        and(
          eq(container_usage_interval.subject_type, input.subjectType),
          eq(container_usage_interval.subject_id, input.subjectId),
          sql`${container_usage_segment.received_at} >= ${input.start}`,
          lt(container_usage_segment.received_at, input.end)
        )
      )
      .groupBy(
        container_usage_interval.cloud_billing_sku_id,
        cloud_billing_sku.name,
        cloud_billing_sku.rate_cents_per_unit
      )
      .orderBy(container_usage_interval.cloud_billing_sku_id);
    const items = rows.map(row => ({
      skuId: row.skuId,
      skuName: row.skuName,
      rateCentsPerSecond: normalizeCloudBillingSkuRate(row.rateCentsPerSecond),
      acceptedSeconds: row.acceptedSeconds,
      estimatedCents: normalizeCloudBillingSkuRate(row.estimatedCents),
      intervals: row.intervals,
    }));
    const totals = rows[0];
    return {
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      start: input.start,
      end: input.end,
      items,
      acceptedSeconds: totals?.totalAcceptedSeconds ?? 0,
      estimatedCents: normalizeCloudBillingSkuRate(totals?.totalEstimatedCents ?? '0'),
    };
  }),

  reconcileUsageWithCloudflare: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason:
          'mutation-typed read: compares metered usage with Cloudflare analytics and writes nothing',
      },
    })
    .input(usageReconciliationSchema)
    .mutation(async ({ input }) => reconcileUsageWithCloudflare(input)),

  usageHealth: adminProcedure.query(async () => {
    const end = new Date();
    const start = new Date(end.getTime() - BILLING_HEALTH_WINDOW_MS);
    const staleBefore = new Date(end.getTime() - STALE_OPEN_INTERVAL_MS);
    const [openRows, segmentRows, closeReasonRows] = await Promise.all([
      db
        .select({
          open: sql<number>`count(*)`.mapWith(Number),
          stale:
            sql<number>`count(*) FILTER (WHERE ${container_usage_interval.last_seen_at} < ${staleBefore.toISOString()})`.mapWith(
              Number
            ),
        })
        .from(container_usage_interval)
        .where(eq(container_usage_interval.status, 'open')),
      db
        .select({
          segments: sql<number>`count(*)`.mapWith(Number),
          intervalsReported:
            sql<number>`count(distinct ${container_usage_segment.interval_id})`.mapWith(Number),
          reportedSeconds:
            sql<number>`coalesce(sum(${container_usage_segment.reported_seconds}), 0)`.mapWith(
              Number
            ),
          acceptedSeconds:
            sql<number>`coalesce(sum(${container_usage_segment.usage_seconds}), 0)`.mapWith(Number),
          clippedSeconds:
            sql<number>`coalesce(sum(${container_usage_segment.reported_seconds} - ${container_usage_segment.usage_seconds}), 0)`.mapWith(
              Number
            ),
          clippedSegments:
            sql<number>`count(*) FILTER (WHERE ${container_usage_segment.usage_seconds} < ${container_usage_segment.reported_seconds})`.mapWith(
              Number
            ),
        })
        .from(container_usage_segment)
        .where(
          and(
            gt(container_usage_segment.received_at, start.toISOString()),
            lt(container_usage_segment.received_at, end.toISOString())
          )
        ),
      db
        .select({
          reason: container_usage_interval.close_reason,
          count: sql<number>`count(*)`.mapWith(Number),
        })
        .from(container_usage_interval)
        .where(
          and(
            eq(container_usage_interval.status, 'closed'),
            gt(container_usage_interval.last_seen_at, start.toISOString()),
            lt(container_usage_interval.last_seen_at, end.toISOString())
          )
        )
        .groupBy(container_usage_interval.close_reason)
        .orderBy(desc(sql`count(*)`)),
    ]);
    const closeReasons = closeReasonRows.map(row => ({
      reason: row.reason ?? 'unknown',
      count: row.count,
    }));
    return {
      generatedAt: end.toISOString(),
      periodStart: start.toISOString(),
      intervalsReported: segmentRows[0]?.intervalsReported ?? 0,
      openIntervals: openRows[0]?.open ?? 0,
      staleOpenIntervals: openRows[0]?.stale ?? 0,
      closedIntervalsWithRecentActivity: closeReasons.reduce((total, row) => total + row.count, 0),
      unconfirmedIntervalsWithRecentActivity:
        closeReasons.find(row => row.reason === 'unconfirmed')?.count ?? 0,
      segments: segmentRows[0]?.segments ?? 0,
      reportedSeconds: segmentRows[0]?.reportedSeconds ?? 0,
      acceptedSeconds: segmentRows[0]?.acceptedSeconds ?? 0,
      clippedSeconds: segmentRows[0]?.clippedSeconds ?? 0,
      clippedSegments: segmentRows[0]?.clippedSegments ?? 0,
      closeReasonsByLastActivity: closeReasons,
    };
  }),

  create: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'cloud_billing_sku.create',
        target: inputFieldTarget('other', 'id'),
      },
    })
    .input(createCloudBillingSkuInputSchema)
    .mutation(async ({ input, ctx }): Promise<SerializedCloudBillingSku> => {
      try {
        const [created] = await db
          .insert(cloud_billing_sku)
          .values({
            id: input.id,
            name: input.name,
            description: input.description,
            unit: input.unit,
            rate_cents_per_unit: input.rate_cents_per_unit,
            created_by_user_id: ctx.user.id,
          })
          .returning();
        return serializeCloudBillingSku(created);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'A billing SKU with this ID exists' });
        }
        throw error;
      }
    }),

  disable: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'cloud_billing_sku.disable',
        target: inputFieldTarget('other', 'id'),
      },
    })
    .input(z.object({ id: cloudBillingSkuIdSchema }))
    .mutation(async ({ input }): Promise<SerializedCloudBillingSku> => {
      const [updated] = await db
        .update(cloud_billing_sku)
        .set({ accepts_new_usage: false })
        .where(eq(cloud_billing_sku.id, input.id))
        .returning();
      if (!updated) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Billing SKU not found' });
      }
      return serializeCloudBillingSku(updated);
    }),
});
