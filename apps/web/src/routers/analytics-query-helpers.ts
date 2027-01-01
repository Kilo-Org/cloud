import { sql, type SQL } from 'drizzle-orm';
import {
  dimensionColumn,
  groupedUsageSql,
  metricSql,
  type UsageDimensionRegistry,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import { breakdownUserLabel, stringValue, toSafeNumber } from '@/lib/usage-analytics/read';
import { TIMESERIES_QUERY_LIMIT } from '@/routers/timeseries-limits';
import type {
  CostSource,
  Granularity,
  Metric,
  SummaryOutput,
  UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

type SqlBase<D extends string> = {
  source: UsageSource;
  costSource: CostSource;
  registry: UsageDimensionRegistry<D>;
};

export function ratioSafe(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export function mapSummaryRow(
  row: Record<string, unknown> | undefined,
  filters: UsageAnalyticsFilters
): Omit<SummaryOutput, 'freeRequestCount' | 'byokRequestCount' | 'distinctBots'> {
  const n = (key: string) => toSafeNumber(row?.[key]);
  const costMicrodollars = n('cost');
  const requestCount = n('request_count');
  const inputTokens = n('input_tokens');
  const outputTokens = n('output_tokens');
  const cacheHitTokens = n('cache_hit_tokens');
  const errorCount = n('error_count');
  const totalLatencyMs = n('latency_ms_sum');
  const latencyCount = n('latency_count');
  const totalGenerationTimeMs = n('generation_time_ms_sum');
  const generationTimeCount = n('generation_time_count');
  const totalTokens = inputTokens + outputTokens;
  return {
    costMicrodollars,
    requestCount,
    inputTokens,
    outputTokens,
    cacheWriteTokens: n('cache_write_tokens'),
    cacheHitTokens,
    errorCount,
    cancelledCount: n('cancelled_count'),
    totalLatencyMs,
    totalGenerationTimeMs,
    latencyCount,
    generationTimeCount,
    totalTokens,
    distinctUsers: n('distinct_users'),
    errorRate: ratioSafe(errorCount, requestCount),
    avgLatencyMs: ratioSafe(totalLatencyMs, latencyCount),
    avgGenerationTimeMs: ratioSafe(totalGenerationTimeMs, generationTimeCount),
    costPerRequest: ratioSafe(costMicrodollars, requestCount),
    tokensPerRequest: ratioSafe(totalTokens, requestCount),
    cacheHitRatio: ratioSafe(cacheHitTokens, inputTokens + cacheHitTokens),
    outputInputRatio: ratioSafe(outputTokens, inputTokens),
    effectiveGranularity: filters.granularity,
  };
}

export function buildTimeseriesSql<D extends string>(
  options: SqlBase<D> & { granularity: Granularity; metric: Metric; splitBy?: D }
): SQL {
  return groupedUsageSql({
    ...options,
    dimensions: options.splitBy ? [options.splitBy] : [],
    select: sql`${metricSql(options.metric)} AS value`,
    orderBy: options.splitBy ? sql`1, 2` : sql`1`,
    limit: TIMESERIES_QUERY_LIMIT,
  });
}

export function mapTimeseriesRows(rows: Record<string, unknown>[], splitBy?: string) {
  const labelColumn = splitBy ? dimensionColumn(splitBy) : undefined;
  return rows.map(row => ({
    datetime: stringValue(row.bucket),
    value: toSafeNumber(row.value),
    label: labelColumn && typeof row[labelColumn] === 'string' ? row[labelColumn] : undefined,
  }));
}

export function buildBreakdownSql<D extends string>(
  options: SqlBase<D> & { metric: Metric; dimension: D; limit: number }
): SQL {
  return groupedUsageSql({
    ...options,
    granularity: null,
    dimensions: [options.dimension],
    select: sql`${metricSql(options.metric)} AS value`,
    orderBy: sql`value DESC, 1`,
    limit: options.limit,
  });
}

export function mapBreakdownValues(
  rows: Record<string, unknown>[],
  dimension: string
): { values: { key: string; value: number }[]; totalValue: number } {
  const keyColumn = dimensionColumn(dimension);
  const values = rows.map(row => ({
    key: stringValue(row[keyColumn]),
    value: toSafeNumber(row.value),
  }));
  // Percentages are relative to the *returned* rows (limited by input.limit).
  // They will not reflect the true share when the result set is capped.
  return { values, totalValue: values.reduce((sum, row) => sum + row.value, 0) };
}

export function formatBreakdown(
  values: readonly { key: string; value: number }[],
  totalValue: number,
  effectiveGranularity: UsageAnalyticsFilters['granularity'],
  userLabelsById?: Map<string, { id: string; name: string | null; email: string | null }>
) {
  return {
    breakdown: values.map(row => ({
      key: row.key,
      label: breakdownUserLabel(row.key, userLabelsById),
      value: row.value,
      percentage: totalValue > 0 ? (row.value / totalValue) * 100 : 0,
    })),
    totalValue,
    effectiveGranularity,
  };
}

export function buildTableSql<D extends string>(
  options: SqlBase<D> & { granularity: Granularity; groupBy: readonly D[]; limit: number }
): SQL {
  return groupedUsageSql({
    ...options,
    dimensions: options.groupBy,
    select: sql`
              COALESCE(SUM(agg.cost), 0)::float8 AS cost,
              COALESCE(SUM(agg.request_count), 0)::float8 AS request_count,
              COALESCE(SUM(agg.input_tokens), 0)::float8 AS input_tokens,
              COALESCE(SUM(agg.output_tokens), 0)::float8 AS output_tokens,
              COALESCE(SUM(agg.cache_write_tokens), 0)::float8 AS cache_write_tokens,
              COALESCE(SUM(agg.cache_hit_tokens), 0)::float8 AS cache_hit_tokens,
              COALESCE(SUM(agg.error_count), 0)::float8 AS error_count`,
    orderBy: sql`1 DESC, cost DESC`,
    limit: options.limit,
  });
}

export function mapTableRows(rows: Record<string, unknown>[], groupBy: readonly string[]) {
  return rows.map(row => {
    const dimensions = Object.fromEntries(
      groupBy.map(dimension => [dimension, stringValue(row[dimensionColumn(dimension)])])
    );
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
  });
}
