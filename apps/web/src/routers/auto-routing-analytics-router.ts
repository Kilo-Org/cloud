import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { sql, type SQL } from 'drizzle-orm';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import {
  AUTO_ROUTING_DIMENSIONS,
  taskRowSource,
} from '@/lib/auto-routing-analytics/task-row-source';
import { usageSelectionSql } from '@/lib/auto-routing-analytics/usage-selection';
import {
  dimensionColumn,
  groupedUsageSql,
  measureSumsSql,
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
  AutoRoutingSummaryOutputSchema,
  AutoRoutingTableInputSchema,
  AutoRoutingTimeseriesInputSchema,
  USAGE_SELECTIONS,
  type AutoRoutingDimension,
  type AutoRoutingSummaryOutput,
  type UsageSelection,
  type UsageSelectionBucket,
} from '@/routers/auto-routing-analytics-schemas';
import {
  BreakdownOutputSchema,
  TableOutputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
  type UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

function ratioSafe(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function selectionBucket(row: Record<string, unknown> | undefined): UsageSelectionBucket {
  const costMicrodollars = toSafeNumber(row?.cost);
  const requestCount = toSafeNumber(row?.request_count);
  const errorCount = toSafeNumber(row?.error_count);
  return {
    requestCount,
    costMicrodollars,
    errorCount,
    costPerRequest: ratioSafe(costMicrodollars, requestCount),
    requestsWithoutErrors: Math.max(requestCount - errorCount, 0),
  };
}

function isUsageSelection(value: unknown): value is UsageSelection {
  return (USAGE_SELECTIONS as readonly unknown[]).includes(value);
}

/**
 * The summary of the rows of the summary statement: the totals row and one row
 * per selection with usage. Zeros for a missing row.
 */
function summaryFromRows(
  rows: Record<string, unknown>[],
  filters: UsageAnalyticsFilters
): AutoRoutingSummaryOutput {
  const row = rows.find(r => r.is_total === true);
  const bySelection = new Map<UsageSelection, Record<string, unknown>>();
  for (const r of rows) {
    if (r !== row && isUsageSelection(r.selection)) bySelection.set(r.selection, r);
  }

  const costMicrodollars = toSafeNumber(row?.cost);
  const requestCount = toSafeNumber(row?.request_count);
  const inputTokens = toSafeNumber(row?.input_tokens);
  const outputTokens = toSafeNumber(row?.output_tokens);
  const cacheWriteTokens = toSafeNumber(row?.cache_write_tokens);
  const cacheHitTokens = toSafeNumber(row?.cache_hit_tokens);
  const errorCount = toSafeNumber(row?.error_count);
  const totalLatencyMs = toSafeNumber(row?.latency_ms_sum);
  const latencyCount = toSafeNumber(row?.latency_count);
  const totalGenerationTimeMs = toSafeNumber(row?.generation_time_ms_sum);
  const generationTimeCount = toSafeNumber(row?.generation_time_count);
  const totalTokens = inputTokens + outputTokens;

  return {
    costMicrodollars,
    requestCount,
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheHitTokens,
    errorCount,
    cancelledCount: toSafeNumber(row?.cancelled_count),
    totalLatencyMs,
    totalGenerationTimeMs,
    latencyCount,
    generationTimeCount,
    totalTokens,
    distinctUsers: toSafeNumber(row?.distinct_users),
    errorRate: ratioSafe(errorCount, requestCount),
    avgLatencyMs: ratioSafe(totalLatencyMs, latencyCount),
    avgGenerationTimeMs: ratioSafe(totalGenerationTimeMs, generationTimeCount),
    costPerRequest: ratioSafe(costMicrodollars, requestCount),
    tokensPerRequest: ratioSafe(totalTokens, requestCount),
    cacheHitRatio: ratioSafe(cacheHitTokens, inputTokens + cacheHitTokens),
    outputInputRatio: ratioSafe(outputTokens, inputTokens),
    effectiveGranularity: filters.granularity,
    usageSelection: {
      auto: selectionBucket(bySelection.get('auto')),
      manual: selectionBucket(bySelection.get('manual')),
      unknown: selectionBucket(bySelection.get('unknown')),
      classifier: selectionBucket(bySelection.get('classifier')),
    },
  };
}

/**
 * Reads usage with task labels. Labels are checked per hour, so the read never
 * uses `usage_daily`.
 */
function queryTaskUsage(
  options: {
    ctx: TRPCContext;
    filters: UsageAnalyticsFilters;
    plan: UsagePlan;
    route: string;
    queryLabel: string;
  },
  statement: (source: UsageSource) => SQL
) {
  return queryUsage({ ...options, groupsByHour: true, source: taskRowSource }, statement);
}

/**
 * Auto routing analytics: Usage Analytics reads that can also group by the
 * task and subtask labels of Auto routing. They take the same filters, are
 * authorized the same way and return the same shapes as `usageAnalytics`.
 */
export const autoRoutingAnalyticsRouter = createTRPCRouter({
  /**
   * The Usage summary's totals, split by the Auto alias recorded
   * (`USAGE_SELECTION_DESCRIPTION`). One statement returns the totals and one
   * row per selection, so the buckets add up to the totals.
   */
  getSummary: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(UsageAnalyticsFiltersSchema)
    .output(AutoRoutingSummaryOutputSchema)
    .query(async ({ input, ctx }): Promise<AutoRoutingSummaryOutput> => {
      const route = 'autoRoutingAnalytics.getSummary';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return summaryFromRows([], input);

      const rows = await queryTaskUsage(
        { ctx, filters: input, plan, route, queryLabel: 'summary' },
        source => sql`
          SELECT
            GROUPING(u.selection) = 1 AS is_total,
            u.selection,
            ${measureSumsSql(input.costSource)},
            COUNT(DISTINCT u.user_numeric_id) AS distinct_users
          FROM (SELECT u.*, ${usageSelectionSql()} AS selection FROM ${source.from}) u
          GROUP BY GROUPING SETS ((u.selection), ())
        `
      );
      return summaryFromRows(rows, input);
    }),

  getTimeseries: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingTimeseriesInputSchema)
    .output(TimeseriesOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getTimeseries';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return { timeseries: [], effectiveGranularity: input.granularity };

      const { splitBy } = input;
      const rows = await queryTaskUsage(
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
      );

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
      };
    }),

  getBreakdown: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingBreakdownInputSchema)
    .output(BreakdownOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getBreakdown';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return { breakdown: [], totalValue: 0, effectiveGranularity: input.granularity };

      const keyColumn = dimensionColumn(input.dimension);
      const rows = await queryTaskUsage(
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
      );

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
      };
    }),

  getTable: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(AutoRoutingTableInputSchema)
    .output(TableOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'autoRoutingAnalytics.getTable';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return { rows: [], effectiveGranularity: input.granularity };

      const groupBy: AutoRoutingDimension[] = [...new Set(input.groupBy)];
      const rows = await queryTaskUsage(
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
      );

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
      };
    }),
});
