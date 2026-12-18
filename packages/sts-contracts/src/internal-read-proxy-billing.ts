import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';

export const INTERNAL_READ_PROXY_BILLING_MAX_SPAN_DAYS = 31;
export const INTERNAL_READ_PROXY_BILLING_MAX_ROWS = 500;

const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD date');

function parseUtcDateMs(date: string): number {
  const parsed = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return Number.NaN;
  const roundTrip = new Date(parsed).toISOString().slice(0, 10);
  return roundTrip === date ? parsed : Number.NaN;
}

function refineDateWindow(
  value: { startDate: string; endDate: string },
  ctx: z.RefinementCtx
): void {
  const startMs = parseUtcDateMs(value.startDate);
  const endMs = parseUtcDateMs(value.endDate);
  if (!Number.isFinite(startMs)) {
    ctx.addIssue({ code: 'custom', path: ['startDate'], message: 'invalid calendar date' });
    return;
  }
  if (!Number.isFinite(endMs)) {
    ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'invalid calendar date' });
    return;
  }
  if (endMs < startMs) {
    ctx.addIssue({
      code: 'custom',
      path: ['endDate'],
      message: 'endDate must be on or after startDate',
    });
    return;
  }
  const spanDays = Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  if (spanDays > INTERNAL_READ_PROXY_BILLING_MAX_SPAN_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['endDate'],
      message: `date window cannot exceed ${INTERNAL_READ_PROXY_BILLING_MAX_SPAN_DAYS} days`,
    });
  }
}

export const InternalReadProxyBillingCloudflareKindSchema = z.enum([
  'billable',
  'workers',
  'durable_objects',
  'kv',
  'r2',
  'd1',
  'queues',
  'containers',
]);
export type InternalReadProxyBillingCloudflareKind = z.infer<
  typeof InternalReadProxyBillingCloudflareKindSchema
>;

export const InternalReadProxyBillingCloudflareUsageRequestSchema = z
  .strictObject({
    kind: InternalReadProxyBillingCloudflareKindSchema,
    startDate: IsoDateSchema,
    endDate: IsoDateSchema,
  })
  .superRefine(refineDateWindow);
export type InternalReadProxyBillingCloudflareUsageRequest = z.infer<
  typeof InternalReadProxyBillingCloudflareUsageRequestSchema
>;

export const InternalReadProxyBillingVercelChargesRequestSchema = z
  .strictObject({
    startDate: IsoDateSchema,
    endDate: IsoDateSchema,
  })
  .superRefine(refineDateWindow);
export type InternalReadProxyBillingVercelChargesRequest = z.infer<
  typeof InternalReadProxyBillingVercelChargesRequestSchema
>;

export const InternalReadProxyBillingAwsGroupBySchema = z.enum([
  'service_usage_type',
  'service_instance_type',
  'service',
]);
export type InternalReadProxyBillingAwsGroupBy = z.infer<
  typeof InternalReadProxyBillingAwsGroupBySchema
>;

export const InternalReadProxyBillingAwsCostRequestSchema = z
  .strictObject({
    startDate: IsoDateSchema,
    endDate: IsoDateSchema,
    granularity: z.enum(['DAILY', 'MONTHLY']).default('DAILY'),
    groupBy: InternalReadProxyBillingAwsGroupBySchema.default('service_usage_type'),
  })
  .superRefine((value, ctx) => {
    refineDateWindow(value, ctx);
    if (value.granularity !== 'MONTHLY') return;
    const endMs = parseUtcDateMs(value.endDate);
    if (!Number.isFinite(endMs)) return;
    const nextDay = new Date(endMs + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (!value.startDate.endsWith('-01') || !nextDay.endsWith('-01')) {
      ctx.addIssue({
        code: 'custom',
        path: ['granularity'],
        message: 'MONTHLY granularity requires full calendar-month aligned startDate and endDate',
      });
    }
  });
export type InternalReadProxyBillingAwsCostRequest = z.infer<
  typeof InternalReadProxyBillingAwsCostRequestSchema
>;

export const InternalReadProxyBillingAxiomIngestRequestSchema = z
  .strictObject({
    startDate: IsoDateSchema,
    endDate: IsoDateSchema,
  })
  .superRefine(refineDateWindow);
export type InternalReadProxyBillingAxiomIngestRequest = z.infer<
  typeof InternalReadProxyBillingAxiomIngestRequestSchema
>;

const BillingOkBase = {
  status: z.literal('ok'),
  durationMs: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
};

const RowCappedBillingOkBase = {
  ...BillingOkBase,
  rowCount: BillingOkBase.rowCount.max(INTERNAL_READ_PROXY_BILLING_MAX_ROWS),
};

export const BillingCloudflareRowSchema = z.strictObject({
  resource: z.string(),
  category: z.string(),
  unit: z.string(),
  quantity: z.number().finite(),
  secondaryQuantity: z.number().finite().optional(),
  billedCost: z.number().finite().optional(),
  effectiveCost: z.number().finite().optional(),
  currency: z.string().optional(),
});
export type BillingCloudflareRow = z.infer<typeof BillingCloudflareRowSchema>;

export const BillingVercelChargeRowSchema = z.strictObject({
  projectName: z.string(),
  serviceCategory: z.string(),
  serviceName: z.string(),
  skuId: z.string(),
  regionId: z.string(),
  chargeCategory: z.string(),
  consumedUnit: z.string(),
  consumedQuantity: z.number().finite(),
  pricingUnit: z.string(),
  billedCost: z.number().finite(),
  effectiveCost: z.number().finite(),
  listCost: z.number().finite(),
});
export type BillingVercelChargeRow = z.infer<typeof BillingVercelChargeRowSchema>;

export const BillingAwsCostRowSchema = z.strictObject({
  periodStart: z.string(),
  periodEnd: z.string(),
  service: z.string(),
  dimension: z.string(),
  unblendedCost: z.number().finite(),
  currency: z.string(),
  usageQuantity: z.number().finite(),
});
export type BillingAwsCostRow = z.infer<typeof BillingAwsCostRowSchema>;

export const BillingAxiomIngestRowSchema = z.strictObject({
  dataset: z.string(),
  totalBytes: z.number().finite().nonnegative(),
  hours: z.number().int().nonnegative(),
});
export type BillingAxiomIngestRow = z.infer<typeof BillingAxiomIngestRowSchema>;

function refineBillingRowCount(
  result: { status: string; rowCount?: number; rows?: readonly unknown[] },
  ctx: z.RefinementCtx
): void {
  if (result.status === 'ok' && result.rowCount !== result.rows?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['rowCount'],
      message: 'rowCount must equal rows.length',
    });
  }
}

export const InternalReadProxyBillingCloudflareUsageResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...RowCappedBillingOkBase,
      kind: InternalReadProxyBillingCloudflareKindSchema,
      effectiveStartDate: IsoDateSchema.optional(),
      effectiveEndDate: IsoDateSchema.optional(),
      rows: z.array(BillingCloudflareRowSchema).max(INTERNAL_READ_PROXY_BILLING_MAX_ROWS),
    }),
    InternalReadProxyServiceErrorSchema,
  ])
  .superRefine(refineBillingRowCount);
export type InternalReadProxyBillingCloudflareUsageResult = z.infer<
  typeof InternalReadProxyBillingCloudflareUsageResultSchema
>;

export const InternalReadProxyBillingVercelChargesResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...BillingOkBase,
      rows: z.array(BillingVercelChargeRowSchema),
    }),
    InternalReadProxyServiceErrorSchema,
  ])
  .superRefine(refineBillingRowCount);
export type InternalReadProxyBillingVercelChargesResult = z.infer<
  typeof InternalReadProxyBillingVercelChargesResultSchema
>;

export const InternalReadProxyBillingAwsCostResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...RowCappedBillingOkBase,
      rows: z.array(BillingAwsCostRowSchema).max(INTERNAL_READ_PROXY_BILLING_MAX_ROWS),
    }),
    InternalReadProxyServiceErrorSchema,
  ])
  .superRefine(refineBillingRowCount);
export type InternalReadProxyBillingAwsCostResult = z.infer<
  typeof InternalReadProxyBillingAwsCostResultSchema
>;

export const InternalReadProxyBillingAxiomIngestResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...RowCappedBillingOkBase,
      rows: z.array(BillingAxiomIngestRowSchema).max(INTERNAL_READ_PROXY_BILLING_MAX_ROWS),
    }),
    InternalReadProxyServiceErrorSchema,
  ])
  .superRefine(refineBillingRowCount);
export type InternalReadProxyBillingAxiomIngestResult = z.infer<
  typeof InternalReadProxyBillingAxiomIngestResultSchema
>;
