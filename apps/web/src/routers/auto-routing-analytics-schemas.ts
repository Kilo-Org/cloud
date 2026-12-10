import * as z from 'zod';

import {
  DimensionSchema,
  MAX_SCOPE_ORGANIZATION_IDS,
  MetricSchema,
  SummaryOutputSchema,
  UsageAnalyticsFiltersSchema,
} from '@/routers/usage-analytics-schemas';

/**
 * How task and subtask labels behave, published with every task dimension so
 * API and MCP callers see it.
 */
export const TASK_LABELS_DESCRIPTION =
  'Task and subtask labels come from the Auto routing rollup. They are read hourly, never from daily rollups, so long ranges are slower than general usage reads. Hours whose routing rollup has not been checked against the current general usage build, and hours read live, report their usage under `unknown`. Labels for a past hour can therefore change from `unknown` to a task label, or back, when the check runs again or goes stale. Totals are unchanged.';

export const AutoRoutingDimensionSchema = z.enum([
  'taskType',
  'subtaskType',
  ...DimensionSchema.options,
]);
export type AutoRoutingDimension = z.infer<typeof AutoRoutingDimensionSchema>;

export const AutoRoutingBreakdownDimensionSchema = z.enum([
  ...AutoRoutingDimensionSchema.options,
  'organization',
]);
export type AutoRoutingBreakdownDimension = z.infer<typeof AutoRoutingBreakdownDimensionSchema>;

/** Enough rows for every subtask label and `unknown`. */
export const DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT = 100;

export const AutoRoutingTimeseriesInputSchema = UsageAnalyticsFiltersSchema.extend({
  metric: MetricSchema,
  splitBy: AutoRoutingDimensionSchema.optional().describe(
    `Splits the series by a task, subtask or usage dimension. ${TASK_LABELS_DESCRIPTION}`
  ),
});

export const AutoRoutingBreakdownInputSchema = UsageAnalyticsFiltersSchema.extend({
  dimension: AutoRoutingBreakdownDimensionSchema.describe(
    `The task, subtask or usage dimension to rank. ${TASK_LABELS_DESCRIPTION}`
  ),
  metric: z.enum(['cost', 'requests', 'tokens']),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SCOPE_ORGANIZATION_IDS)
    .default(DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT)
    .describe(
      'Rows to return, largest first. The default includes every subtask label and `unknown`. At most 100, except for the organization dimension.'
    ),
}).refine(input => input.dimension === 'organization' || input.limit <= 100, {
  message: 'Limit cannot exceed 100 for this breakdown dimension',
  path: ['limit'],
});

/** The Auto aliases the summary counts as Auto: the built-in Efficient and Frontier strategies. */
export const AUTO_SELECTION_MODELS = ['kilo-auto/efficient', 'kilo-auto/frontier'] as const;

/**
 * How the summary splits usage by selection, published with it so API and MCP
 * callers see it.
 */
export const USAGE_SELECTION_DESCRIPTION =
  'Usage is split by the Auto alias recorded with it. `auto` is usage whose saved Auto alias is the Efficient or Frontier strategy (`kilo-auto/efficient`, `kilo-auto/frontier`). `manual` is usage with no Auto alias recorded (no alias or the empty alias); it is not proof that the caller chose the model. Proven manual selection is tracked in AISAGE-1560 and AISAGE-1561. `unknown` is usage with any other saved alias, such as a custom pool, the organization alias or another `kilo-auto/` value. `classifier` is the charges of the Auto routing classifier itself, which belong to no selection. The four buckets add up to the totals, which equal `usageAnalytics.getSummary` for the same filters; for the usage of deleted users this requires AISAGE-1556 (T23c). The summary reads hourly rollups, never daily ones, so long ranges are slower than general usage reads.';

export const UsageSelectionBucketSchema = z.object({
  requestCount: z.number(),
  costMicrodollars: z.number(),
  errorCount: z.number(),
  /** Cost per request, in the summary's cost source; zero for a bucket with no requests. */
  costPerRequest: z.number(),
  /** Requests that completed without a recorded error. */
  requestsWithoutErrors: z.number(),
});
export type UsageSelectionBucket = z.infer<typeof UsageSelectionBucketSchema>;

export const USAGE_SELECTIONS = ['auto', 'manual', 'unknown', 'classifier'] as const;
export type UsageSelection = (typeof USAGE_SELECTIONS)[number];

export const UsageSelectionBreakdownSchema = z
  .object({
    auto: UsageSelectionBucketSchema,
    manual: UsageSelectionBucketSchema,
    unknown: UsageSelectionBucketSchema,
    classifier: UsageSelectionBucketSchema,
  })
  .describe(USAGE_SELECTION_DESCRIPTION);
export type UsageSelectionBreakdown = z.infer<typeof UsageSelectionBreakdownSchema>;

/**
 * The Usage summary's totals, without the free and BYOK request counts, which
 * the routing rollup does not hold, and the selection split. Every bucket is
 * present, zero-filled when it has no usage.
 */
export const AutoRoutingSummaryOutputSchema = SummaryOutputSchema.omit({
  freeRequestCount: true,
  byokRequestCount: true,
}).extend({
  usageSelection: UsageSelectionBreakdownSchema,
});
export type AutoRoutingSummaryOutput = z.infer<typeof AutoRoutingSummaryOutputSchema>;

export const AutoRoutingTableInputSchema = UsageAnalyticsFiltersSchema.extend({
  groupBy: z
    .array(AutoRoutingDimensionSchema)
    .max(3)
    .describe(`Up to three task, subtask or usage dimensions. ${TASK_LABELS_DESCRIPTION}`),
  limit: z.number().int().min(1).max(10_000).default(1000),
});
