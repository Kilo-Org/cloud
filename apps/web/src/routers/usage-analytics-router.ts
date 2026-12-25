import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  assertOrganizationsSso,
  ensureOrganizationAccess,
  ensureOrganizationsAccess,
  getOrganizationsAccessRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import { parseBenchmarkProjectId } from '@kilocode/auto-routing-contracts';
import {
  dimensionColumn,
  groupedUsageSql,
  liveUsageCoverage,
  measureSumsSql,
  metricSql,
  resolveBotNumericIds,
} from '@/lib/usage-analytics/query';
import {
  alongsideAccess,
  authorizeAndPlan,
  breakdownUserLabel,
  canSeeAllMemberLabels,
  isSalesDemoScope,
  MAX_USER_LABEL_LOOKUP_IDS,
  queryUsage,
  readableCoverage,
  resolveBreakdownUserLabels,
  resolveVisibleOrgUsers,
  scopeExistedBefore,
  scopeOrganizationIds,
  stringValue,
  toSafeNumber,
  type UsagePlan,
} from '@/lib/usage-analytics/read';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import {
  BreakdownInputSchema,
  BreakdownOutputSchema,
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  CoverageInputSchema,
  CoverageOutputSchema,
  DashboardInputSchema,
  DashboardOutputSchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  MAX_SCOPE_ORGANIZATION_IDS,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
  type BreakdownDimension,
  type CoverageOutput,
  type DashboardOutput,
  type Dimension,
  type SummaryOutput,
  type UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';
import { assertTimeseriesRowLimit, TIMESERIES_QUERY_LIMIT } from '@/routers/timeseries-limits';

export {
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  BenchmarkPoolChargeSchema,
  BreakdownInputSchema,
  BreakdownDimensionSchema,
  BreakdownOutputSchema,
  CostSourceSchema,
  CoverageInputSchema,
  CoverageOutputSchema,
  DashboardInputSchema,
  DashboardOutputSchema,
  DimensionSchema,
  GranularitySchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  MAX_BENCHMARK_POOLS,
  MAX_FILTER_VALUES,
  MAX_FILTER_VALUE_LENGTH,
  MAX_SCOPE_ORGANIZATION_IDS,
  MetricSchema,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
} from '@/routers/usage-analytics-schemas';
export type {
  BenchmarkChargesOutput,
  BenchmarkPoolCharge,
  BreakdownDimension,
  CostSource,
  CoverageOutput,
  DashboardInput,
  DashboardOutput,
  Dimension,
  Granularity,
  Metric,
  SummaryOutput,
  UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function ratioSafe(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return numerator / denominator;
}

function summaryFromRow(
  row: Record<string, unknown> | undefined,
  filters: UsageAnalyticsFilters
): SummaryOutput {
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
    freeRequestCount: toSafeNumber(row?.free_request_count),
    byokRequestCount: toSafeNumber(row?.byok_request_count),
    totalLatencyMs,
    totalGenerationTimeMs,
    latencyCount,
    generationTimeCount,
    totalTokens,
    distinctUsers: toSafeNumber(row?.distinct_users),
    distinctBots: toSafeNumber(row?.distinct_bots),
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

// ---------------------------------------------------------------------------
// Shared widget queries
// ---------------------------------------------------------------------------

type TimeseriesQueryInput = z.infer<typeof TimeseriesInputSchema>;
type BreakdownQueryInput = z.infer<typeof BreakdownInputSchema>;
type TableQueryInput = z.infer<typeof TableInputSchema>;
type BreakdownOutput = DashboardOutput['featureBreakdown'];
type TimeseriesOutput = DashboardOutput['timeseries'];
type TableOutput = DashboardOutput['table'];
type BenchmarkChargesOutput = DashboardOutput['benchmarkCharges'];
type BreakdownValues = { values: { key: string; value: number }[]; totalValue: number };

/** How many widget reads one dashboard request runs at once against the read pool. */
export const DASHBOARD_QUERY_CONCURRENCY = 4;

async function runWithConcurrency(
  tasks: readonly (() => Promise<void>)[],
  limit: number
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const index = next++;
      const task = tasks[index];
      if (!task) return;
      await task();
    }
  });
  await Promise.all(workers);
}

async function computeSummary(
  ctx: TRPCContext,
  input: UsageAnalyticsFilters,
  plan: UsagePlan | null,
  route: string
): Promise<SummaryOutput> {
  if (!plan) return summaryFromRow(undefined, input);

  const orgWide = (input.organizationIds?.length ?? 0) > 0 || input.viewAs === 'org-wide';
  const [row] = await queryUsage(
    {
      ctx,
      filters: input,
      plan,
      route,
      queryLabel: 'summary',
      groupsByHour: false,
      resolveBots: orgWide,
    },
    (source, bots) => sql`
      SELECT
        ${measureSumsSql(input.costSource)},
        COALESCE(SUM(u.request_count) FILTER (WHERE u.is_free), 0) AS free_request_count,
        COALESCE(SUM(u.request_count) FILTER (WHERE u.is_user_byok), 0) AS byok_request_count,
        COUNT(DISTINCT u.user_numeric_id) AS distinct_users${
          orgWide && bots.length > 0
            ? sql`,
        COUNT(DISTINCT u.user_numeric_id) FILTER (WHERE u.user_numeric_id = ANY(${sql.param([...bots])}::int[])) AS distinct_bots`
            : sql``
        }
      FROM ${source.from}
    `
  );
  return summaryFromRow(row, input);
}

async function computeTimeseries(
  ctx: TRPCContext,
  input: TimeseriesQueryInput,
  plan: UsagePlan | null,
  route: string
): Promise<TimeseriesOutput> {
  if (!plan) return { timeseries: [], effectiveGranularity: input.granularity };

  const { splitBy } = input;
  const rows = await queryUsage(
    {
      ctx,
      filters: input,
      plan,
      route,
      queryLabel: `timeseries_${input.granularity}${splitBy ? `_split_${splitBy}` : ''}`,
      groupsByHour: input.granularity === 'hour',
    },
    source =>
      groupedUsageSql({
        source,
        costSource: input.costSource,
        granularity: input.granularity,
        dimensions: splitBy ? [splitBy] : [],
        select: sql`${metricSql(input.metric)} AS value`,
        orderBy: splitBy ? sql`1, 2` : sql`1`,
        limit: TIMESERIES_QUERY_LIMIT,
      })
  );
  assertTimeseriesRowLimit(rows.length);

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
}

async function computeBreakdownValues(
  ctx: TRPCContext,
  input: BreakdownQueryInput,
  plan: UsagePlan | null,
  route: string
): Promise<BreakdownValues> {
  if (!plan) return { values: [], totalValue: 0 };

  const keyColumn = dimensionColumn(input.dimension);
  const rows = await queryUsage(
    {
      ctx,
      filters: input,
      plan,
      route,
      queryLabel: `breakdown_by_${input.dimension}`,
      groupsByHour: false,
    },
    source =>
      groupedUsageSql({
        source,
        costSource: input.costSource,
        granularity: null,
        dimensions: [input.dimension],
        select: sql`${metricSql(input.metric)} AS value`,
        orderBy: sql`value DESC, 1`,
        limit: input.limit,
      })
  );

  const values = rows.map(row => ({
    key: stringValue(row[keyColumn]),
    value: toSafeNumber(row.value),
  }));
  // Percentages are relative to the *returned* rows (limited by input.limit).
  // They will not reflect the true share when the result set is capped.
  const totalValue = values.reduce((sum, row) => sum + row.value, 0);
  return { values, totalValue };
}

function formatBreakdown(
  values: BreakdownValues['values'],
  totalValue: number,
  effectiveGranularity: UsageAnalyticsFilters['granularity'],
  userLabelsById?: Map<string, { id: string; name: string | null; email: string | null }>
): BreakdownOutput {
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

async function computeTable(
  ctx: TRPCContext,
  input: TableQueryInput,
  plan: UsagePlan | null,
  route: string
): Promise<TableOutput> {
  if (!plan) return { rows: [], effectiveGranularity: input.granularity };

  const groupBy: Dimension[] = [...new Set(input.groupBy)];
  const rows = await queryUsage(
    {
      ctx,
      filters: input,
      plan,
      route,
      queryLabel: `table_${input.granularity}_groupby_${groupBy.join('+') || 'none'}`,
      groupsByHour: input.granularity === 'hour',
    },
    source =>
      groupedUsageSql({
        source,
        costSource: input.costSource,
        granularity: input.granularity,
        dimensions: groupBy,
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
}

const EMPTY_BENCHMARK_CHARGES: BenchmarkChargesOutput = {
  status: 'empty',
  totalCostMicrodollars: 0,
  totalRequestCount: 0,
  pools: [],
  hasMorePools: false,
};

async function computeBenchmarkCharges(
  ctx: TRPCContext,
  filtersInput: UsageAnalyticsFilters,
  plan: UsagePlan | null,
  route: string,
  poolLimit: number
): Promise<BenchmarkChargesOutput> {
  if (!plan) return EMPTY_BENCHMARK_CHARGES;

  const filters: UsageAnalyticsFilters = { ...filtersInput, benchmarkProjects: true };
  const rows = await queryUsage(
    { ctx, filters, plan, route, queryLabel: 'benchmark_charges', groupsByHour: false },
    source => {
      const perModel = groupedUsageSql({
        source,
        costSource: filters.costSource,
        granularity: null,
        dimensions: ['project', 'model'],
        select: sql`
        COALESCE(SUM(agg.cost), 0)::float8 AS cost,
        COALESCE(SUM(agg.request_count), 0)::float8 AS request_count`,
        orderBy: sql`1, 2`,
      });
      return sql`
      WITH per_model AS (${perModel}),
      pooled AS (
        SELECT
          dim_project AS pool,
          dim_model AS model,
          cost,
          request_count,
          SUM(cost) OVER (PARTITION BY dim_project) AS pool_cost,
          SUM(request_count) OVER (PARTITION BY dim_project) AS pool_request_count
        FROM per_model
      ),
      ranked AS (
        SELECT
          pool,
          model,
          cost,
          request_count,
          pool_cost,
          pool_request_count,
          ROW_NUMBER() OVER (PARTITION BY pool ORDER BY cost DESC, model ASC) AS model_rank,
          DENSE_RANK() OVER (ORDER BY pool_cost DESC, pool ASC) AS pool_rank
        FROM pooled
      )
      SELECT pool, model, cost, request_count, pool_cost, pool_request_count, pool_rank
      FROM ranked
      WHERE pool_rank <= ${poolLimit + 1}
        AND model_rank <= ${MAX_BENCHMARK_MODELS_PER_POOL}
      ORDER BY pool_rank, model_rank
    `;
    }
  );

  type PoolAccumulator = {
    /** Stored identifier, echoed verbatim: it is the stable row key. */
    projectId: string;
    parts: NonNullable<ReturnType<typeof parseBenchmarkProjectId>>;
    costMicrodollars: number;
    requestCount: number;
    models: { model: string; costMicrodollars: number; requestCount: number }[];
  };

  // Rows arrive ordered by pool_rank then model_rank, so a Map preserves the
  // server's ranking and each pool's model order without re-sorting here.
  const pools: PoolAccumulator[] = [];
  const byPool = new Map<string, PoolAccumulator>();
  let hasMorePools = false;

  for (const row of rows) {
    const projectId = stringValue(row.pool);
    const parts = parseBenchmarkProjectId(projectId);
    // A reserved value that is not a pool id (the platform id, or a
    // malformed value) is not this view's: it is dropped whole, never
    // partially rendered.
    if (!parts) continue;

    if (toSafeNumber(row.pool_rank) > poolLimit) {
      hasMorePools = true;
      continue;
    }

    let pool = byPool.get(projectId);
    if (!pool) {
      pool = {
        projectId,
        parts,
        costMicrodollars: toSafeNumber(row.pool_cost),
        requestCount: toSafeNumber(row.pool_request_count),
        models: [],
      };
      byPool.set(projectId, pool);
      pools.push(pool);
    }

    pool.models.push({
      model: stringValue(row.model),
      costMicrodollars: toSafeNumber(row.cost),
      requestCount: toSafeNumber(row.request_count),
    });
  }

  if (pools.length === 0) return EMPTY_BENCHMARK_CHARGES;

  return {
    status: 'ok',
    totalCostMicrodollars: pools.reduce((sum, pool) => sum + pool.costMicrodollars, 0),
    totalRequestCount: pools.reduce((sum, pool) => sum + pool.requestCount, 0),
    pools: pools.map(pool => ({
      projectId: pool.projectId,
      poolSlug: pool.parts.slug,
      routerId: pool.parts.routerId,
      poolScope: pool.parts.scope,
      costMicrodollars: pool.costMicrodollars,
      requestCount: pool.requestCount,
      models: pool.models,
      // The same snapshot's pool total minus its listed models. Both sides
      // come from one statement, so this remainder is never negative.
      otherModelsCostMicrodollars:
        pool.costMicrodollars - pool.models.reduce((sum, model) => sum + model.costMicrodollars, 0),
      otherModelsRequestCount:
        pool.requestCount - pool.models.reduce((sum, model) => sum + model.requestCount, 0),
    })),
    hasMorePools,
  };
}

// ---------------------------------------------------------------------------
// User list (for org context)
// ---------------------------------------------------------------------------

const UserListInputSchema = z.object({
  organizationIds: z.array(z.uuid()).min(1).max(MAX_SCOPE_ORGANIZATION_IDS),
  userIds: z.array(z.string()).max(MAX_USER_LABEL_LOOKUP_IDS).optional(),
});

const UserListOutputSchema = z.object({
  users: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
  ),
});

// ---------------------------------------------------------------------------
// Scope organizations (org usage page Scope selector)
// ---------------------------------------------------------------------------

const ScopeOrganizationsInputSchema = z.object({
  organizationId: z.uuid(),
});

const ScopeOrganizationSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
});

const ScopeOrganizationsOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  /** Direct child organizations, sorted by name. Empty when not a parent org. */
  children: z.array(ScopeOrganizationSchema),
  /**
   * Whether the organization has had a bot account, or any child has when the
   * caller may read all of them.
   */
  hasBots: z.boolean(),
});

/**
 * Access to a parent does not cover its children for a credential bound to the
 * parent, or for a session a child's SSO policy refuses. Such a caller cannot
 * read the children's usage either, so only the parent is looked up.
 */
async function botLookupOrganizationIds(
  ctx: TRPCContext,
  organizationId: string,
  childIds: string[]
): Promise<string[]> {
  if (childIds.length === 0) return [organizationId];
  const organizationIds = [organizationId, ...childIds];
  try {
    await ensureOrganizationsAccess(ctx, organizationIds, ORGANIZATION_BILLING_ROLES);
    return organizationIds;
  } catch (error) {
    if (error instanceof TRPCError) return [organizationId];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Router definition
// ---------------------------------------------------------------------------

export const usageAnalyticsRouter = createTRPCRouter({
  /**
   * The window of readable usage history: built history, then the hours not
   * built yet, which are read live, through the current hour. Every other
   * analytics query is clamped to it, so clients can bound their date pickers
   * instead of showing empty history as zero usage.
   */
  getCoverage: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CoverageInputSchema)
    .output(CoverageOutputSchema)
    .query(async ({ input, ctx }): Promise<CoverageOutput> => {
      const organizationIds = input ? scopeOrganizationIds(input) : null;
      const ensureAccess = async () => {
        if (input?.organizationIds && input.organizationIds.length > 0) {
          await ensureOrganizationsAccess(ctx, input.organizationIds, ORGANIZATION_BILLING_ROLES);
        } else if (input?.organizationId) {
          await ensureOrganizationAccess(ctx, input.organizationId);
        } else {
          assertSignedOrganizationScope(ctx, undefined);
        }
      };

      const salesDemo = await alongsideAccess(
        ensureAccess(),
        organizationIds ? isSalesDemoScope(organizationIds) : false
      );
      if (salesDemo) {
        return { ...liveUsageCoverage(Date.now()), historyIncomplete: false };
      }
      const { coverage } = await readableCoverage();
      return {
        ...coverage,
        historyIncomplete: await scopeExistedBefore(
          organizationIds ? { organizationIds } : { userId: ctx.user.id },
          coverage.startDate
        ),
      };
    }),

  getSummary: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(UsageAnalyticsFiltersSchema)
    .output(SummaryOutputSchema)
    .query(async ({ input, ctx }): Promise<SummaryOutput> => {
      const route = 'usageAnalytics.getSummary';
      const plan = await authorizeAndPlan(ctx, input, route);
      return computeSummary(ctx, input, plan, route);
    }),

  getTimeseries: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(TimeseriesInputSchema)
    .output(TimeseriesOutputSchema)
    .query(async ({ input, ctx }): Promise<TimeseriesOutput> => {
      const route = 'usageAnalytics.getTimeseries';
      const plan = await authorizeAndPlan(ctx, input, route);
      return computeTimeseries(ctx, input, plan, route);
    }),

  getBreakdown: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(BreakdownInputSchema)
    .output(BreakdownOutputSchema)
    .query(async ({ input, ctx }): Promise<BreakdownOutput> => {
      const route = 'usageAnalytics.getBreakdown';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return { breakdown: [], totalValue: 0, effectiveGranularity: input.granularity };

      const { values, totalValue } = await computeBreakdownValues(ctx, input, plan, route);
      // `authorizeAndPlan` already authorized the scope and decided whether
      // the caller is owner/billing_manager of it, so a user breakdown resolves
      // labels without a second authorization check.
      const organizationIds = scopeOrganizationIds(input);
      const userLabelsById =
        input.dimension === 'user' && organizationIds
          ? await resolveBreakdownUserLabels({
              organizationIds,
              userIds: values.map(row => row.key),
              canSeeAllMembers: plan.canSeeAllMembers,
              callerUserId: ctx.user.id,
            })
          : undefined;
      return formatBreakdown(values, totalValue, input.granularity, userLabelsById);
    }),

  getTable: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(TableInputSchema)
    .output(TableOutputSchema)
    .query(async ({ input, ctx }): Promise<TableOutput> => {
      const route = 'usageAnalytics.getTable';
      const plan = await authorizeAndPlan(ctx, input, route);
      return computeTable(ctx, input, plan, route);
    }),

  /**
   * One request for every widget in the detailed usage dashboard. Authorizes
   * and plans the shared filters once, runs the widget reads with bounded
   * concurrency, and resolves user labels inline for the user breakdown and
   * any user-grouped or user-split results.
   */
  getDashboard: baseProcedure
    .input(DashboardInputSchema)
    .output(DashboardOutputSchema)
    .query(async ({ input, ctx }): Promise<DashboardOutput> => {
      const route = 'usageAnalytics.getDashboard';
      return withUsageReadScope(async () => {
        const plan = await authorizeAndPlan(ctx, input, route);
        if (!plan) {
          const emptyBreakdown = {
            breakdown: [],
            totalValue: 0,
            effectiveGranularity: input.granularity,
          };
          return {
            summary: summaryFromRow(undefined, input),
            timeseries: { timeseries: [], effectiveGranularity: input.granularity },
            featureBreakdown: emptyBreakdown,
            modelBreakdown: emptyBreakdown,
            projectBreakdown: emptyBreakdown,
            ...(input.includeUserBreakdown ? { userBreakdown: emptyBreakdown } : {}),
            benchmarkCharges: EMPTY_BENCHMARK_CHARGES,
            table: { rows: [], effectiveGranularity: input.granularity },
            users: [],
          };
        }

        let summary!: SummaryOutput;
        let timeseries!: TimeseriesOutput;
        let feature!: BreakdownValues;
        let model!: BreakdownValues;
        let project!: BreakdownValues;
        let user: BreakdownValues | undefined;
        let benchmarkCharges!: BenchmarkChargesOutput;
        let table!: TableOutput;

        const breakdownInput = (
          dimension: BreakdownDimension,
          limit: number
        ): BreakdownQueryInput => ({
          ...input,
          dimension,
          metric: 'cost',
          limit,
        });

        const tasks: (() => Promise<void>)[] = [
          async () => {
            summary = await computeSummary(ctx, input, plan, route);
          },
          async () => {
            timeseries = await computeTimeseries(ctx, input, plan, route);
          },
          async () => {
            feature = await computeBreakdownValues(
              ctx,
              breakdownInput('feature', input.featureLimit),
              plan,
              route
            );
          },
          async () => {
            model = await computeBreakdownValues(
              ctx,
              breakdownInput('model', input.modelLimit),
              plan,
              route
            );
          },
          async () => {
            project = await computeBreakdownValues(
              ctx,
              breakdownInput('project', input.projectLimit),
              plan,
              route
            );
          },
          async () => {
            benchmarkCharges = await computeBenchmarkCharges(
              ctx,
              input,
              plan,
              route,
              input.poolLimit
            );
          },
          async () => {
            table = await computeTable(
              ctx,
              { ...input, groupBy: input.tableGroupBy, limit: input.tableLimit },
              plan,
              route
            );
          },
        ];
        if (input.includeUserBreakdown) {
          tasks.push(async () => {
            user = await computeBreakdownValues(
              ctx,
              breakdownInput('user', input.userLimit),
              plan,
              route
            );
          });
        }

        await runWithConcurrency(tasks, DASHBOARD_QUERY_CONCURRENCY);

        const userIds = new Set<string>();
        if (user) {
          for (const item of user.values) {
            if (item.key) userIds.add(item.key);
          }
        }
        if (input.splitBy === 'user') {
          for (const point of timeseries.timeseries) {
            if (point.label) userIds.add(point.label);
          }
        }
        if (input.tableGroupBy.includes('user')) {
          for (const row of table.rows) {
            const userId = row.dimensions.user;
            if (userId) userIds.add(userId);
          }
        }

        const organizationIds = scopeOrganizationIds(input);
        const userLabelsById =
          organizationIds && userIds.size > 0
            ? await resolveBreakdownUserLabels({
                organizationIds,
                userIds: [...userIds],
                canSeeAllMembers: plan.canSeeAllMembers,
                callerUserId: ctx.user.id,
              })
            : undefined;

        return {
          summary,
          timeseries,
          featureBreakdown: formatBreakdown(feature.values, feature.totalValue, input.granularity),
          modelBreakdown: formatBreakdown(model.values, model.totalValue, input.granularity),
          projectBreakdown: formatBreakdown(project.values, project.totalValue, input.granularity),
          ...(user
            ? {
                userBreakdown: formatBreakdown(
                  user.values,
                  user.totalValue,
                  input.granularity,
                  userLabelsById
                ),
              }
            : {}),
          benchmarkCharges,
          table,
          users: userLabelsById ? [...userLabelsById.values()] : [],
        };
      });
    }),

  /**
   * Auto-routing benchmark charges: the reserved benchmark project namespace
   * grouped into saved pools, each with its concrete-model split.
   *
   * This is a narrowed view of the ordinary usage rows (same date window, same
   * access) rather than a second billing source: it reuses the Project and Model
   * dimensions the dashboard already reads, so a benchmark charge appears in one
   * place with one set of numbers.
   *
   * ONE statement. Pooling and its model split must come from one snapshot: two
   * independent queries could aggregate different row sets (an hour rebuilt
   * between them), which would make a pool's models exceed the pool total and
   * put a negative number in `otherModels*`. A single statement with window
   * aggregates makes that divergence impossible, and lets the transport cap stay
   * inside the database instead of trimming numbers after they were summed.
   */
  getBenchmarkCharges: baseProcedure
    .input(BenchmarkChargesInputSchema)
    .output(BenchmarkChargesOutputSchema)
    .query(async ({ input, ctx }): Promise<BenchmarkChargesOutput> => {
      const { poolLimit, ...filtersInput } = input;
      const filters: UsageAnalyticsFilters = { ...filtersInput, benchmarkProjects: true };
      const route = 'usageAnalytics.getBenchmarkCharges';
      const plan = await authorizeAndPlan(ctx, filters, route);
      return computeBenchmarkCharges(ctx, filtersInput, plan, route, poolLimit);
    }),

  /**
   * Returns the org plus its direct child organizations, for the org usage
   * page's Scope selector. Restricted to owner/billing_manager because that is
   * who may view org-wide usage and (via inheritance) child-org usage. Members
   * never see the expanded scope list, so they cannot enumerate children here.
   */
  getScopeOrganizations: baseProcedure
    .input(ScopeOrganizationsInputSchema)
    .output(ScopeOrganizationsOutputSchema)
    .query(async ({ input, ctx }) => {
      await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);

      const [org] = await readDb
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
        .limit(1);

      if (!org) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      // Exclude soft-deleted children so they never appear in the scope list or
      // get folded into the All Organizations aggregate.
      const children = await readDb
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          and(
            eq(organizations.parent_organization_id, input.organizationId),
            isNull(organizations.deleted_at)
          )
        )
        .orderBy(asc(organizations.name));
      const bots = await resolveBotNumericIds(
        readDb,
        await botLookupOrganizationIds(
          ctx,
          org.id,
          children.map(child => child.id)
        )
      );

      return {
        organizationId: org.id,
        organizationName: org.name,
        hasBots: bots.length > 0,
        children: children.map(child => ({
          organizationId: child.id,
          organizationName: child.name,
        })),
      };
    }),

  /**
   * Look up user names and emails for a set of user IDs that belong to the
   * given orgs. Used by the UI to decorate per-user breakdowns, filters, and
   * table rows — including the multi-org "All Organizations" aggregate view,
   * where a parent owner resolves users across the parent and its children.
   *
   * Returns current members of the requested orgs, plus former members of a
   * requested child org who still belong to its parent. Other parent members
   * are not visible from the child.
   *
   * Callers who are not owner/billing_manager of *every* requested org can only
   * resolve their own id — they have no legitimate need to see other members'
   * name/email from this endpoint.
   */
  resolveOrgUsers: baseProcedure
    .input(UserListInputSchema)
    .output(UserListOutputSchema)
    .query(async ({ input, ctx }) => {
      // The same organization may arrive in either UUID case: one canonical spelling drives the
      // tenant check, the role map and the visibility query, so a spelled-up id resolves exactly
      // as the lowercase id it names.
      const organizationIds = [...new Set(input.organizationIds.map(id => id.toLowerCase()))];
      // A support grant can authorize labels for one organization. Aggregate
      // lookups still require membership in every organization with grants enabled.
      const accessByOrg =
        organizationIds.length === 1
          ? new Map([[organizationIds[0], await ensureOrganizationAccess(ctx, organizationIds[0])]])
          : await getOrganizationsAccessRoles(ctx, organizationIds);

      // Require access to every requested org. Roles come from memberships,
      // plus the platform-admin elevation the helper documents.
      const hasAccessToAll = organizationIds.every(orgId => accessByOrg.has(orgId));
      if (!hasAccessToAll) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'You do not have access to this organization',
        });
      }

      if (organizationIds.length > 1) await assertOrganizationsSso(ctx, organizationIds);

      // Only owner/billing_manager of *every* requested org may resolve other
      // members; anyone else can resolve only their own id.
      const canSeeAllMembers = organizationIds.every(orgId =>
        canSeeAllMemberLabels(accessByOrg.get(orgId))
      );

      return {
        users: await resolveVisibleOrgUsers({
          organizationIds,
          userIds: input.userIds,
          canSeeAllMembers,
          callerUserId: ctx.user.id,
        }),
      };
    }),
});
