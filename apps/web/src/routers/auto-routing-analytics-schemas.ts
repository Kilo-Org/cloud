import * as z from 'zod';

import { SUBTASK_TYPE_LABELS, TASK_TYPE_LABELS } from '@kilocode/usage-contracts';
import {
  BreakdownOutputSchema,
  DimensionSchema,
  MAX_FILTER_VALUES,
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
  'Task and subtask labels come from the Auto routing rollup. They are read hourly, never from daily rollups, so long ranges are slower than general usage reads. Hours whose routing rollup has not been checked against the current general usage build, and hours read live, report their usage under `unknown`. Labels for a past hour can therefore change from `unknown` to a task label, or back, when the check runs again or goes stale. Totals are unchanged unless a task filter is applied.';

/**
 * What `taskLabelsAvailableSince` means. Output schemas are not published to
 * MCP, so this text is also appended to the summaries of the three procedures.
 */
export const TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION =
  'Reads that use a task or subtask dimension or filter also return `taskLabelsAvailableSince`, with one of three outcomes. It is the earliest hour, from the start of usage history that reads accept, whose task labels are verified against the current general usage build. It is null when there is no such hour. It is left out when it could not be looked up, and the rest of the response is unaffected. Usage before it is reported under `unknown`, except for an hour that is checked or goes stale while the read runs, since the value is read separately. It concerns task labels only and is global, the same for every scope, window and filter. It can move later between reads when that hour goes stale, or earlier when older hours are backfilled. A window after it can still be all `unknown`, because later hours that are not verified, and hours read live, are `unknown` too. Sales demo scopes read live usage only, so their usage stays `unknown`.';

const TASK_LABELS_AVAILABLE_SINCE_FIELDS = {
  taskLabelsAvailableSince: z.iso
    .datetime()
    .nullable()
    .optional()
    .describe(TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION),
};

/**
 * How task and subtask filters behave, published with each filter field. The
 * filters match the labels a read reports, including `unknown`.
 */
export const TASK_FILTER_DESCRIPTION =
  'Filters match the task and subtask labels the read reports, so filtered totals do not reconcile with usageAnalytics. Usage reported under `unknown`, which includes all usage of hours that are unchecked, stale or read live, is left out by include filters unless `unknown` is listed, and kept by exclude filters unless `unknown` is listed. Because labels of a past hour can change, filtered totals can change between reads. Filters on different fields all apply, and any task and subtask combination is accepted. A read with a task filter also returns `taskLabelsAvailableSince`.';

/** The label `unknown` usage is reported under, accepted as a filter value. */
export const UNKNOWN_TASK_LABEL = 'unknown';

function taskFilterValues<Label extends string>(labels: readonly Label[], meaning: string) {
  return z
    .array(z.enum([...labels, UNKNOWN_TASK_LABEL]))
    .max(MAX_FILTER_VALUES)
    .optional()
    .describe(`${meaning} ${TASK_FILTER_DESCRIPTION}`);
}

/**
 * The shared filters plus task and subtask filters. Values follow the
 * append-only taxonomy of `@kilocode/usage-contracts`, so a new label changes
 * the published enum, which the MCP catalog check catches.
 */
export const AutoRoutingFiltersSchema = UsageAnalyticsFiltersSchema.extend({
  taskTypes: taskFilterValues(TASK_TYPE_LABELS, 'Only usage whose task label is one of these.'),
  subtaskTypes: taskFilterValues(
    SUBTASK_TYPE_LABELS,
    'Only usage whose subtask label is one of these.'
  ),
  excludedTaskTypes: taskFilterValues(
    TASK_TYPE_LABELS,
    'Leave out usage whose task label is one of these.'
  ),
  excludedSubtaskTypes: taskFilterValues(
    SUBTASK_TYPE_LABELS,
    'Leave out usage whose subtask label is one of these.'
  ),
});
export type AutoRoutingFilters = z.infer<typeof AutoRoutingFiltersSchema>;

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

export const AutoRoutingTimeseriesInputSchema = AutoRoutingFiltersSchema.extend({
  metric: MetricSchema,
  splitBy: AutoRoutingDimensionSchema.optional().describe(
    `Splits the series by a task, subtask or usage dimension. ${TASK_LABELS_DESCRIPTION}`
  ),
});

export const AutoRoutingBreakdownInputSchema = AutoRoutingFiltersSchema.extend({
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

export const AutoRoutingTableInputSchema = AutoRoutingFiltersSchema.extend({
  groupBy: z
    .array(AutoRoutingDimensionSchema)
    .max(3)
    .describe(`Up to three task, subtask or usage dimensions. ${TASK_LABELS_DESCRIPTION}`),
  limit: z.number().int().min(1).max(10_000).default(1000),
});
