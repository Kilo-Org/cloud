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
  AutoRoutingTableInputSchema,
  AutoRoutingTimeseriesInputSchema,
  type AutoRoutingDimension,
} from '@/routers/auto-routing-analytics-schemas';
import {
  BreakdownOutputSchema,
  TableOutputSchema,
  TimeseriesOutputSchema,
  type UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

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
