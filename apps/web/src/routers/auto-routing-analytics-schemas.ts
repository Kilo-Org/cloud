import * as z from 'zod';

import {
  BreakdownOutputSchema,
  DimensionSchema,
  MAX_SCOPE_ORGANIZATION_IDS,
  MetricSchema,
  TableOutputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
} from '@/routers/usage-analytics-schemas';

/**
 * How task and subtask labels behave, published with every task dimension so
 * API and MCP callers see it.
 */
export const TASK_LABELS_DESCRIPTION =
  'Task and subtask labels come from the Auto routing rollup. They are read hourly, never from daily rollups, so long ranges are slower than general usage reads. Hours whose routing rollup has not been checked against the current general usage build, and hours read live, report their usage under `unknown`. Labels for a past hour can therefore change from `unknown` to a task label, or back, when the check runs again or goes stale. Totals are unchanged.';

/**
 * What `taskLabelsAvailableSince` means. Output schemas are not published to
 * MCP, so this text is also appended to the summaries of the three procedures.
 */
export const TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION =
  'Reads that use a task or subtask dimension also return `taskLabelsAvailableSince`, with one of three outcomes. It is the earliest hour, from the start of usage history that reads accept, whose task labels are verified against the current general usage build. It is null when there is no such hour. It is left out when it could not be looked up, and the rest of the response is unaffected. Usage before it is reported under `unknown`, except for an hour that is checked or goes stale while the read runs, since the value is read separately. It concerns task labels only and is global, the same for every scope, window and filter. It can move later between reads when that hour goes stale, or earlier when older hours are backfilled. A window after it can still be all `unknown`, because later hours that are not verified, and hours read live, are `unknown` too. Sales demo scopes read live usage only, so their usage stays `unknown`.';

const TASK_LABELS_AVAILABLE_SINCE_FIELDS = {
  taskLabelsAvailableSince: z.iso
    .datetime()
    .nullable()
    .optional()
    .describe(TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION),
};

export const AutoRoutingTimeseriesOutputSchema = TimeseriesOutputSchema.extend(
  TASK_LABELS_AVAILABLE_SINCE_FIELDS
);
export const AutoRoutingBreakdownOutputSchema = BreakdownOutputSchema.extend(
  TASK_LABELS_AVAILABLE_SINCE_FIELDS
);
export const AutoRoutingTableOutputSchema = TableOutputSchema.extend(
  TASK_LABELS_AVAILABLE_SINCE_FIELDS
);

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

export const AutoRoutingTableInputSchema = UsageAnalyticsFiltersSchema.extend({
  groupBy: z
    .array(AutoRoutingDimensionSchema)
    .max(3)
    .describe(`Up to three task, subtask or usage dimensions. ${TASK_LABELS_DESCRIPTION}`),
  limit: z.number().int().min(1).max(10_000).default(1000),
});
