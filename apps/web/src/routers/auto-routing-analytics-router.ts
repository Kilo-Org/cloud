import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import { sql, type SQL } from 'drizzle-orm';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { getTaskLabelsAvailableSince } from '@/lib/auto-routing-analytics/task-labels-available-since';
import {
  AUTO_ROUTING_DIMENSIONS,
  hasTaskFilters,
  taskRowSource,
} from '@/lib/auto-routing-analytics/task-row-source';
import {
  dimensionColumn,
  groupedUsageSql,
  metricSql,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import {
  authorizeAndPlan,
  queryUsage,
  stringValue,
  toSafeNumber,
  type UsagePlan,
} from '@/lib/usage-analytics/read';
import {
  AutoRoutingBreakdownInputSchema,
  AutoRoutingBreakdownOutputSchema,
  AutoRoutingTableInputSchema,
  AutoRoutingTableOutputSchema,
  AutoRoutingTimeseriesInputSchema,
  AutoRoutingTimeseriesOutputSchema,
  type AutoRoutingBreakdownDimension,
  type AutoRoutingDimension,
  type AutoRoutingFilters,
} from '@/routers/auto-routing-analytics-schemas';

/**
 * Reads usage with task labels, narrowed by the task filters. Labels are
 * checked per hour, so the read never uses `usage_daily`. A task-filtered read
 * gets a `_tasks` query label, so timing logs tell those reads apart.
 */
function queryTaskUsage(
  options: {
    ctx: TRPCContext;
    filters: AutoRoutingFilters;
    plan: UsagePlan;
    route: string;
    queryLabel: string;
  },
  statement: (source: UsageSource) => SQL
) {
  const { filters, queryLabel } = options;
  return queryUsage(
    {
      ...options,
      queryLabel: hasTaskFilters(filters) ? `${queryLabel}_tasks` : queryLabel,
      groupsByHour: true,
      source: taskRowSource(filters),
    },
    statement
  );
}

const TASK_DIMENSIONS: ReadonlySet<AutoRoutingBreakdownDimension> = new Set([
  'taskType',
  'subtaskType',
]);

/**
 * `taskLabelsAvailableSince` for a read that uses a task or subtask dimension
 * or filter, and nothing for any other read. If the lookup fails, the field is
 * left out, the read still returns its usage, and one line logs the route and
 * the error code or name.
 */
async function taskLabelsAvailability(
  dimensions: readonly (AutoRoutingBreakdownDimension | undefined)[],
  filters: AutoRoutingFilters,
  route: string
): Promise<{ taskLabelsAvailableSince?: string | null }> {
  const usesTaskLabels =
    hasTaskFilters(filters) ||
    dimensions.some(dimension => dimension && TASK_DIMENSIONS.has(dimension));
  if (!usesTaskLabels) return {};
  try {
    return { taskLabelsAvailableSince: await getTaskLabelsAvailableSince(route) };
  } catch (error) {
    // Only the error code or name: the message can carry query details.
    const reason =
      error instanceof TRPCError ? error.code : error instanceof Error ? error.name : 'unknown';
    console.error(JSON.stringify({ type: 'task_labels_available_since_omitted', route, reason }));
    return {};
  }
}

/**
 * Auto routing analytics: Usage Analytics reads that can also group and filter
 * by the task and subtask labels of Auto routing. They take the same filters,
 * plus task and subtask filters, and are authorized the same way as
 * `usageAnalytics`. They return its shapes, plus `taskLabelsAvailableSince` when a read uses a
 * task or subtask dimension or filter and the lookup succeeds.
 */
export const autoRoutingAnalyticsRouter = createTRPCRouter({
  getTimeseries: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingTimeseriesInputSchema)
    .output(AutoRoutingTimeseriesOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getTimeseries';
      const plan = await authorizeAndPlan(ctx, input, route);
      const { splitBy } = input;
      const availability = taskLabelsAvailability([splitBy], input, route);
      if (!plan) {
        return { timeseries: [], effectiveGranularity: input.granularity, ...(await availability) };
      }

      const [rows, labels] = await Promise.all([
        queryTaskUsage(
          {
            ctx,
            filters: input,
            plan,
            route,
            queryLabel: `timeseries_${input.granularity}${splitBy ? `_split_${splitBy}` : ''}`,
          },
          source =>
            groupedUsageSql({
              source,
              costSource: input.costSource,
              granularity: input.granularity,
              dimensions: splitBy ? [splitBy] : [],
              registry: AUTO_ROUTING_DIMENSIONS,
              select: sql`${metricSql(input.metric)} AS value`,
              orderBy: splitBy ? sql`1, 2` : sql`1`,
            })
        ),
        availability,
      ]);

      return {
        timeseries: rows.map(row => {
          const label = splitBy ? row[dimensionColumn(splitBy)] : undefined;
          return {
            datetime: stringValue(row.bucket),
            value: toSafeNumber(row.value),
            label: typeof label === 'string' ? label : undefined,
          };
        }),
        effectiveGranularity: input.granularity,
        ...labels,
      };
    }),

  getBreakdown: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingBreakdownInputSchema)
    .output(AutoRoutingBreakdownOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getBreakdown';
      const plan = await authorizeAndPlan(ctx, input, route);
      const availability = taskLabelsAvailability([input.dimension], input, route);
      if (!plan) {
        return {
          breakdown: [],
          totalValue: 0,
          effectiveGranularity: input.granularity,
          ...(await availability),
        };
      }

      const keyColumn = dimensionColumn(input.dimension);
      const [rows, labels] = await Promise.all([
        queryTaskUsage(
          { ctx, filters: input, plan, route, queryLabel: `breakdown_by_${input.dimension}` },
          source =>
            groupedUsageSql({
              source,
              costSource: input.costSource,
              granularity: null,
              dimensions: [input.dimension],
              registry: AUTO_ROUTING_DIMENSIONS,
              select: sql`${metricSql(input.metric)} AS value`,
              orderBy: sql`value DESC, 1`,
              limit: input.limit,
            })
        ),
        availability,
      ]);

      const values = rows.map(row => {
        return { key: stringValue(row[keyColumn]), value: toSafeNumber(row.value) };
      });
      // Percentages are relative to the *returned* rows (limited by input.limit).
      const totalValue = values.reduce((s, r) => s + r.value, 0);

      return {
        breakdown: values.map(r => ({
          key: r.key,
          label: r.key,
          value: r.value,
          percentage: totalValue > 0 ? (r.value / totalValue) * 100 : 0,
        })),
        totalValue,
        effectiveGranularity: input.granularity,
        ...labels,
      };
    }),

  getTable: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingTableInputSchema)
    .output(AutoRoutingTableOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getTable';
      const plan = await authorizeAndPlan(ctx, input, route);
      const groupBy: AutoRoutingDimension[] = [...new Set(input.groupBy)];
      const availability = taskLabelsAvailability(groupBy, input, route);
      if (!plan) {
        return { rows: [], effectiveGranularity: input.granularity, ...(await availability) };
      }

      const [rows, labels] = await Promise.all([
        queryTaskUsage(
          {
            ctx,
            filters: input,
            plan,
            route,
            queryLabel: `table_${input.granularity}_groupby_${groupBy.join('+') || 'none'}`,
          },
          source =>
            groupedUsageSql({
              source,
              costSource: input.costSource,
              granularity: input.granularity,
              dimensions: groupBy,
              registry: AUTO_ROUTING_DIMENSIONS,
              select: sql`
              COALESCE(SUM(agg.cost), 0)::float8 AS cost,
              COALESCE(SUM(agg.request_count), 0)::float8 AS request_count,
              COALESCE(SUM(agg.input_tokens), 0)::float8 AS input_tokens,
              COALESCE(SUM(agg.output_tokens), 0)::float8 AS output_tokens,
              COALESCE(SUM(agg.cache_write_tokens), 0)::float8 AS cache_write_tokens,
              COALESCE(SUM(agg.cache_hit_tokens), 0)::float8 AS cache_hit_tokens,
              COALESCE(SUM(agg.error_count), 0)::float8 AS error_count`,
              orderBy: sql`1 DESC, cost DESC`,
              limit: input.limit,
            })
        ),
        availability,
      ]);

      return {
        rows: rows.map(row => {
          const dimensions: Record<string, string> = {};
          for (const dimension of groupBy) {
            dimensions[dimension] = stringValue(row[dimensionColumn(dimension)]);
          }
          return {
            datetime: stringValue(row.bucket),
            dimensions,
            costMicrodollars: toSafeNumber(row.cost),
            requestCount: toSafeNumber(row.request_count),
            inputTokens: toSafeNumber(row.input_tokens),
            outputTokens: toSafeNumber(row.output_tokens),
            cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
            cacheHitTokens: toSafeNumber(row.cache_hit_tokens),
            errorCount: toSafeNumber(row.error_count),
          };
        }),
        effectiveGranularity: input.granularity,
        ...labels,
      };
    }),
});
