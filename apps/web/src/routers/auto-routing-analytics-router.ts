import type { AutoRouter } from '@kilocode/auto-routing-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import { sql, type SQL } from 'drizzle-orm';
import type * as z from 'zod';
import {
  baseProcedure,
  createTRPCRouter,
  requireStaffAuthority,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  readTurnComparison,
  TurnComparisonInputSchema,
  TurnComparisonOutputSchema,
} from '@/lib/auto-routing-analytics/read-turn-comparison';
import { getCachedSavingsBaselines } from '@/lib/auto-routing-analytics/savings-baseline-cache';
import { estimateSavingsBreakdown } from '@/lib/auto-routing-analytics/savings-breakdown';
import {
  baselineCostPerAnswerMicrodollars,
  estimateDailySavings,
  savingsRouter,
  type SavingsAnswerRow,
  type SavingsCell,
  type SavingsEstimate,
} from '@/lib/auto-routing-analytics/savings-estimate';
import {
  estimatePeriodSavings,
  type PeriodClassifierCharges,
  type PeriodSavings,
} from '@/lib/auto-routing-analytics/savings-period';
import {
  readSavingsCoverage,
  readSavingsStart,
  savingsRead,
  savingsRowSource,
  type SavingsSplit,
} from '@/lib/auto-routing-analytics/savings-row-source';
import { getTaskLabelsAvailableSince } from '@/lib/auto-routing-analytics/task-labels-available-since';
import {
  AUTO_ROUTING_DIMENSIONS,
  hasTaskFilters,
  taskRowSource,
} from '@/lib/auto-routing-analytics/task-row-source';
import { loadUsageSelectionSql } from '@/lib/auto-routing-analytics/usage-selection';
import {
  dimensionColumn,
  groupedUsageSql,
  measureSumsSql,
  metricSql,
  splitAtBuiltEnd,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import {
  authorizeAndPlan,
  breakdownUserLabel,
  isOrgScope,
  isSalesDemoScope,
  queryUsage,
  resolveBreakdownUserLabels,
  scopeOrganizationIds,
  stringValue,
  toSafeNumber,
  type UsagePlan,
} from '@/lib/usage-analytics/read';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import { timedUsageQuery } from '@/lib/usage-query';
import {
  AutoRoutingBreakdownInputSchema,
  AutoRoutingBreakdownOutputSchema,
  AutoRoutingSummaryOutputSchema,
  AutoRoutingTableInputSchema,
  AutoRoutingTableOutputSchema,
  AutoRoutingTimeseriesInputSchema,
  AutoRoutingTimeseriesOutputSchema,
  DailySavingsInputSchema,
  DailySavingsOutputSchema,
  SavingsBreakdownInputSchema,
  SavingsBreakdownOutputSchema,
  SavingsInputSchema,
  SavingsOutputSchema,
  USAGE_SELECTIONS,
  type AutoRoutingBreakdownDimension,
  type AutoRoutingDimension,
  type AutoRoutingFilters,
  type AutoRoutingSummaryOutput,
  type DailySavingsOutput,
  type SavingsBreakdownOutput,
  type SavingsOutput,
  type UsageSelection,
  type UsageSelectionBucket,
  type UsageSelectionUserBucket,
} from '@/routers/auto-routing-analytics-schemas';
import { assertTimeseriesRowLimit, TIMESERIES_QUERY_LIMIT } from '@/routers/timeseries-limits';
import {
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

function selectionUserBucket(row: Record<string, unknown> | undefined): UsageSelectionUserBucket {
  return { ...selectionBucket(row), distinctUsers: toSafeNumber(row?.distinct_users) };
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
      auto: selectionUserBucket(bySelection.get('auto')),
      manual: selectionUserBucket(bySelection.get('manual')),
      unknown: selectionUserBucket(bySelection.get('unknown')),
      classifier: selectionBucket(bySelection.get('classifier')),
    },
  };
}

const TASK_DIMENSIONS: ReadonlySet<AutoRoutingBreakdownDimension> = new Set([
  'taskType',
  'subtaskType',
]);

/**
 * Whether a read uses a task or subtask dimension or filter, and therefore
 * needs the task-labelled hourly rows. Any other read can use `usage_daily`
 * for complete UTC days when it does not group by hour.
 */
function usesTaskLabels(
  dimensions: readonly (AutoRoutingBreakdownDimension | undefined)[],
  filters: AutoRoutingFilters
): boolean {
  return (
    hasTaskFilters(filters) ||
    dimensions.some(dimension => dimension && TASK_DIMENSIONS.has(dimension))
  );
}

/**
 * Reads usage with task labels, narrowed by the task filters when they are
 * used. Labels are checked per hour, so a read that uses them never uses
 * `usage_daily`. A task-filtered read gets a `_tasks` query label, so timing
 * logs tell those reads apart.
 */
function queryTaskUsage(
  options: {
    ctx: TRPCContext;
    filters: AutoRoutingFilters;
    plan: UsagePlan;
    route: string;
    queryLabel: string;
    dimensions: readonly (AutoRoutingBreakdownDimension | undefined)[];
    groupsByHour: boolean;
  },
  statement: (source: UsageSource) => SQL
) {
  const { filters, queryLabel, dimensions, groupsByHour, ...rest } = options;
  const taskLabels = usesTaskLabels(dimensions, filters);
  return queryUsage(
    {
      ...rest,
      filters,
      queryLabel: hasTaskFilters(filters) ? `${queryLabel}_tasks` : queryLabel,
      groupsByHour: taskLabels ? true : groupsByHour,
      ...(taskLabels ? { source: taskRowSource(filters) } : {}),
    },
    statement
  );
}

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
  if (!usesTaskLabels(dimensions, filters)) return {};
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

const EMPTY_DAILY_SAVINGS: DailySavingsOutput = {
  dataAvailableSince: null,
  days: [],
  cells: [],
  notEstimatedCostMicrodollars: 0,
  baselines: [],
  baselineUnavailableReason: null,
};

/**
 * Whether the caller may see the baseline model name: a Kilo admin whose staff
 * admission passes (current role, network, browser session and, where step-up
 * is enforced, a recent passkey). Token and bearer callers, including the MCP
 * server, never pass. A refused or failed admission hides the name rather than
 * failing the read. Organization roles and support grants never qualify on
 * their own.
 */
async function canSeeBaselineModel(ctx: TRPCContext): Promise<boolean> {
  if (!ctx.user.is_admin) return false;
  try {
    await requireStaffAuthority(ctx, {
      actionClass: 'platform_read',
      target: { kind: 'none', id: null },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The baselines that estimate `cells`, each with the subtasks of those cells it has a pair for.
 * The baseline model key is omitted unless `canSeeBaselineModel` admits the caller; the output is
 * built per request, so the shared baseline cache is never changed.
 */
async function baselinesOutput(
  ctx: TRPCContext,
  routerBaselines: Readonly<Record<AutoRouter, SavingsBaseline | null>>,
  cells: readonly Pick<SavingsCell, 'router' | 'subtask'>[]
) {
  const showModel =
    Object.values(routerBaselines).some(Boolean) && (await canSeeBaselineModel(ctx));
  return Object.values(routerBaselines).flatMap(baseline => {
    if (!baseline) return [];
    const subtasks = new Set(
      cells.filter(cell => cell.router === baseline.router).map(cell => cell.subtask)
    );
    return [
      {
        router: baseline.router,
        ...(showModel && { model: baseline.model }),
        benchmarkVersion: baseline.benchmarkVersion,
        minAccuracy: baseline.minAccuracy,
        subtasks: [...subtasks].flatMap(subtask => {
          const pair = baseline.subtasks[subtask];
          const costPerAnswerMicrodollars = baselineCostPerAnswerMicrodollars(baseline, subtask);
          return pair && costPerAnswerMicrodollars !== null
            ? [{ subtask, accuracy: pair.accuracy, costPerAnswerMicrodollars }]
            : [];
        }),
      },
    ];
  });
}

const USAGE_READ_FAILED = 'Usage data temporarily unavailable';

/**
 * `isSalesDemoScope` with a failure logged without its message and returned as the generic read
 * error of `timedUsageQuery`, since a database error message names the query and its parameters.
 */
async function readIsSalesDemoScope(
  organizationIds: string[],
  route: string,
  queryLabel: string
): Promise<boolean> {
  try {
    return await isSalesDemoScope(organizationIds);
  } catch {
    console.error(
      JSON.stringify({
        type: 'usage_query_error',
        route,
        queryLabel: `${queryLabel}_sales_demo`,
        scope: 'org',
        reason: 'query_failed',
      })
    );
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: USAGE_READ_FAILED });
  }
}

/**
 * The confirmed answers and hour coverage of a savings read, from one
 * statement, with the current baselines. Access is decided by
 * `authorizeAndPlan` alone, and the window ends at the built end. A live
 * window and a sales demo scope read as empty without a savings start; a
 * window without built hours reads as empty with it. The window is widened to
 * whole UTC days unless `granularity` is `hour`. With `classifierCharges`, the
 * same statement also reads the classifier charges.
 */
async function readSavings(
  ctx: TRPCContext,
  input: z.infer<typeof DailySavingsInputSchema>,
  route: string,
  queryLabel: string,
  {
    split,
    classifierCharges = false,
    granularity = 'day',
  }: { split?: SavingsSplit; classifierCharges?: boolean; granularity?: 'hour' | 'day' } = {}
) {
  const filters: UsageAnalyticsFilters = { ...input, granularity, costSource: 'cost' };
  const plan = await authorizeAndPlan(ctx, filters, route, organizationIds =>
    readIsSalesDemoScope(organizationIds, route, queryLabel)
  );
  if (plan?.mode === 'live') return { empty: true as const, dataAvailableSince: null };
  if (!plan) {
    // A null plan is also how a sales demo scope reads a window without live hours.
    const organizationIds = scopeOrganizationIds(filters);
    if (organizationIds && (await readIsSalesDemoScope(organizationIds, route, queryLabel))) {
      return { empty: true as const, dataAvailableSince: null };
    }
    return { empty: true as const, dataAvailableSince: await readSavingsStart() };
  }
  const built = splitAtBuiltEnd(plan.window, plan.builtEnd).built;
  if (!built) return { empty: true as const, dataAvailableSince: await readSavingsStart() };

  const [savingsStart, baselines] = await Promise.all([
    readSavingsStart(),
    getCachedSavingsBaselines(),
  ]);
  const read = savingsRead(built, savingsStart, { split, classifierCharges });
  const rows = await queryUsage(
    {
      ctx,
      filters,
      plan: { ...plan, window: built },
      route,
      queryLabel,
      groupsByHour: true,
      source: savingsRowSource(savingsStart),
    },
    read.statement
  );
  // A scope that matches nothing has no rows, so it has no answers or classifier charges, and its
  // coverage cannot disagree with them.
  const result = read.result(rows) ?? {
    answers: [],
    classifierCharges: [],
    coverage: await timedUsageQuery(
      {
        db: readDb,
        route,
        queryLabel: `${queryLabel}_coverage`,
        scope: isOrgScope(filters) ? 'org' : 'user',
        period: `${filters.startDate}/${filters.endDate}`,
        omitErrorMessage: true,
      },
      tx => readSavingsCoverage(tx, built, savingsStart)
    ),
  };
  const routerBaselines =
    baselines.status === 'ok' ? baselines.baselines : { efficient: null, frontier: null };
  return { empty: false as const, ...result, built, savingsStart, baselines, routerBaselines };
}

const DAY_MS = 24 * 60 * 60 * 1000;

type ShownBaseline = Awaited<ReturnType<typeof baselinesOutput>>[number];

/** The baseline model key of `baselinesOutput`, which is present only for an admitted admin. */
function baselineModelKey(shown: ShownBaseline | undefined): { model?: string } {
  if (!shown) return {};
  const {
    router: _router,
    benchmarkVersion: _version,
    minAccuracy: _bar,
    subtasks: _s,
    ...key
  } = shown;
  return key;
}

/**
 * Rethrows the partial history refusal of `authorizeAndPlan` with a way to recover that
 * `getSavings` accepts: it has no `allowPartialHistory`, so the only one is a later start, with an
 * end after it, since a range wholly before coverage needs a new end too. Any other error is
 * rethrown as is.
 */
function rephrasePartialHistoryRefusal(error: unknown): never {
  if (!(error instanceof TRPCError) || error.code !== 'PRECONDITION_FAILED') throw error;
  const coverageStart = /available from (\S+?),/.exec(error.message)?.[1];
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: coverageStart
      ? `Usage history is only available from ${coverageStart}, so savings from an earlier startDate would be incomplete. Choose a window that starts on or after ${coverageStart} and ends after its start.`
      : 'Usage history does not reach back to this startDate, so savings would be incomplete. Choose a window that starts on or after the date usage history begins and ends after its start.',
  });
}

const sumCost = (answers: readonly SavingsAnswerRow[]) =>
  answers.reduce((sum, answer) => sum + answer.answerCostMicrodollars, 0);

/**
 * The `getSavings` output for `router`, from one period estimate. A tier is unavailable when a
 * built day has a null cumulative cost, which `buildPeriodSavings` gives only for an unavailable
 * baseline or no match with paid answers; the daily series then starts at null instead of zero.
 */
function savingsOutput(input: {
  router: AutoRouter;
  window: { startDate: string; endDate: string };
  built: { start: string; end: string };
  savingsStart: string | null;
  answers: readonly SavingsAnswerRow[];
  estimate: SavingsEstimate;
  period: PeriodSavings;
  charges: PeriodClassifierCharges;
  baseline: SavingsBaseline | null;
  shown: ShownBaseline | undefined;
  baselineUnavailableReason: SavingsOutput['baselineUnavailableReason'];
}): SavingsOutput {
  const { router, window, period, charges } = input;
  const tierAnswers = input.answers.filter(answer => savingsRouter(answer.autoModel) === router);
  const answerSpend = sumCost(tierAnswers);
  const { summary, days } = period.routers[router];
  const unavailable = days.some(
    day => day.builtHourCount > 0 && day.cumulativeActualAnswerCostMicrodollars === null
  );
  const matchedByDay = new Map<string, number>();
  for (const cell of input.estimate.cells) {
    if (cell.router !== router || cell.baselineCostMicrodollars === null) continue;
    matchedByDay.set(cell.day, (matchedByDay.get(cell.day) ?? 0) + (cell.answerCount ?? 0));
  }
  let matched = 0;
  const daily = days.map(day => {
    matched += matchedByDay.get(day.day) ?? 0;
    const cumulativeActual = day.cumulativeActualAnswerCostMicrodollars;
    return {
      day: day.day,
      at: new Date(
        Math.min(Date.parse(`${day.day}T00:00:00.000Z`) + DAY_MS, Date.parse(input.built.end))
      ).toISOString(),
      actualAnswerCost: cumulativeActual,
      estimatedAnswerCost: day.cumulativeEstimatedAnswerCostMicrodollars,
      matchedAnswerCount: cumulativeActual === null ? null : matched,
      builtHourCount: day.builtHourCount,
      partial: day.partial,
    };
  });
  const usageStart =
    input.savingsStart && Math.max(Date.parse(input.built.start), Date.parse(input.savingsStart));
  const routerCharges = charges.routers[router];
  const origin = unavailable ? null : 0;
  return {
    router,
    dataAvailableSince: input.savingsStart,
    usageWindow:
      period.builtHourCount > 0 && usageStart && usageStart < Date.parse(input.built.end)
        ? { startDate: new Date(usageStart).toISOString(), endDate: input.built.end }
        : null,
    answerSpendMicrodollars: answerSpend,
    classifierChargesMicrodollars: routerCharges.chargesMicrodollars,
    unlabelledClassifierChargesMicrodollars: routerCharges.unlabelledChargesMicrodollars,
    totalAutoSpendMicrodollars: answerSpend + routerCharges.chargesMicrodollars,
    notEstimatedCostMicrodollars: answerSpend - (summary.actualAnswerCostMicrodollars ?? 0),
    unattributedAnswerCostMicrodollars: sumCost(
      input.answers.filter(answer => savingsRouter(answer.autoModel) === null)
    ),
    unattributedClassifierChargesMicrodollars: charges.unattributed.chargesMicrodollars,
    baselines: [
      {
        kind: 'kilo-wide',
        ...baselineModelKey(input.shown),
        benchmarkVersion: input.baseline?.benchmarkVersion ?? null,
        minimumBenchmarkAccuracy: input.baseline?.minAccuracy ?? null,
        totals: {
          actualAnswerCost: summary.actualAnswerCostMicrodollars,
          estimatedAnswerCost: summary.estimatedAnswerCostMicrodollars,
          estimatedSavings: summary.estimatedSavingsMicrodollars,
        },
        coverage: {
          totalAnswerCount: tierAnswers.reduce((sum, answer) => sum + answer.answerCount, 0),
          matchedAnswerCount: matched,
          builtHourCount: period.builtHourCount,
          expectedHourCount: period.expectedHourCount,
        },
        daily: [
          {
            day: null,
            at: window.startDate,
            actualAnswerCost: origin,
            estimatedAnswerCost: origin,
            matchedAnswerCount: origin,
            builtHourCount: 0,
            partial: false,
          },
          ...daily,
        ],
      },
    ],
    baselineUnavailableReason: input.baselineUnavailableReason,
  };
}

/**
 * Auto routing analytics: Usage Analytics reads that can also group and filter
 * by the task and subtask labels of Auto routing. They take the same filters
 * and are authorized the same way as `usageAnalytics`. `getTimeseries`,
 * `getBreakdown` and `getTable` also take task and subtask filters, and return
 * its shapes plus `taskLabelsAvailableSince` when a read uses a task or subtask
 * dimension or filter and the lookup succeeds. `getSummary` takes Usage filters
 * only and does not return `taskLabelsAvailableSince`.
 */
export const autoRoutingAnalyticsRouter = createTRPCRouter({
  // The initial comparison is web tRPC only. MCP and UTS bearer exposure need separate admission.
  getTurnComparison: baseProcedure
    .meta({ mcpExcluded: true })
    .use(({ next }) => {
      if (process.env.AUTO_ROUTING_TURN_COMPARISON_ENABLED !== 'true') {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Turn comparison is unavailable' });
      }
      return next();
    })
    .input(TurnComparisonInputSchema)
    .output(TurnComparisonOutputSchema)
    .query(({ input, ctx }) => readTurnComparison(ctx, input)),

  /**
   * The Usage summary's totals, split by selection
   * (`USAGE_SELECTION_DESCRIPTION`). One statement returns the totals and one
   * row per selection. Each bucket carries cost, requests and errors, which add
   * up to the totals, and figures derived from them (`costPerRequest`,
   * `requestsWithoutErrors`). The Auto, manual and unknown buckets also carry
   * their distinct users, which do not add up to the total: a user active in
   * more than one bucket counts in each. Tokens and latency are totals only.
   * Manual estimates direct gateway usage from 2026-11-24 UTC. The retained
   * fields can make historical Edit look like eligible FIM.
   */
  getSummary: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(UsageAnalyticsFiltersSchema)
    .output(AutoRoutingSummaryOutputSchema)
    .query(async ({ input, ctx }): Promise<AutoRoutingSummaryOutput> => {
      const route = 'autoRoutingAnalytics.getSummary';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return summaryFromRows([], input);

      // Only sales demos use a live plan. Ordinary live hours belong to a rollup plan.
      const selection = await loadUsageSelectionSql({ isSalesDemo: plan.mode === 'live' });
      const rows = await queryTaskUsage(
        {
          ctx,
          filters: input,
          plan,
          route,
          queryLabel: 'summary',
          dimensions: [],
          groupsByHour: false,
        },
        // Distinct users are counted per grouping set over the whole period, so
        // a user active in several selections counts once in each of them and
        // once in the totals.
        source => sql`
          SELECT
            GROUPING(u.selection) = 1 AS is_total,
            u.selection,
            ${measureSumsSql(input.costSource)},
            COUNT(DISTINCT u.user_numeric_id) AS distinct_users
          FROM (SELECT u.*, ${selection} AS selection FROM ${source.from}) u
          GROUP BY GROUPING SETS ((u.selection), ())
        `
      );
      return summaryFromRows(rows, input);
    }),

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
            dimensions: [splitBy],
            groupsByHour: input.granularity === 'hour',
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
              limit: TIMESERIES_QUERY_LIMIT,
            })
        ),
        availability,
      ]);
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
          {
            ctx,
            filters: input,
            plan,
            route,
            queryLabel: `breakdown_by_${input.dimension}`,
            dimensions: [input.dimension],
            groupsByHour: false,
          },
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

      // `authorizeAndPlan` already authorized the scope and decided whether
      // the caller is owner/billing_manager of it, so a user breakdown resolves
      // labels without a second authorization check.
      const organizationIds = scopeOrganizationIds(input);
      const userLabelsById =
        input.dimension === 'user' && organizationIds
          ? await resolveBreakdownUserLabels({
              organizationIds,
              userIds: values.map(r => r.key),
              canSeeAllMembers: plan.canSeeAllMembers,
              callerUserId: ctx.user.id,
            })
          : undefined;

      return {
        breakdown: values.map(r => ({
          key: r.key,
          label: breakdownUserLabel(r.key, userLabelsById),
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
            dimensions: groupBy,
            groupsByHour: input.granularity === 'hour',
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

  /**
   * Estimated savings per UTC day, subtask and router. Access is decided by
   * `authorizeAndPlan` alone; the savings row source applies the scope it
   * authorized. Built hours only: the window ends at the built end, so today
   * counts its settled hours. A window without built hours, such as live hours
   * only or a window after now, has no days but still reports
   * `dataAvailableSince`. Sales demo scopes read as empty. The answers and the
   * coverage come from one statement, so they count the same verified hours.
   * The baseline model key is omitted unless `canSeeBaselineModel` admits the
   * caller; the response is built per request, so the shared baseline cache is
   * never changed, and the tRPC route marks it `private, no-store`.
   */
  getDailySavings: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(DailySavingsInputSchema)
    .output(DailySavingsOutputSchema)
    .query(async ({ input, ctx }): Promise<DailySavingsOutput> => {
      const read = await readSavings(
        ctx,
        input,
        'autoRoutingAnalytics.getDailySavings',
        'daily_savings'
      );
      if (read.empty)
        return { ...EMPTY_DAILY_SAVINGS, dataAvailableSince: read.dataAvailableSince };
      const { answers, coverage, savingsStart, baselines, routerBaselines } = read;
      const estimate = estimateDailySavings({
        answers,
        coverage,
        baselines: routerBaselines,
        dataAvailableSince: savingsStart,
      });

      return {
        dataAvailableSince: savingsStart,
        ...estimate,
        baselines: await baselinesOutput(ctx, routerBaselines, estimate.cells),
        baselineUnavailableReason: baselines.status === 'ok' ? null : baselines.reason,
      };
    }),
  /**
   * The daily savings split by agent mode or served model (`SAVINGS_BREAKDOWN_DESCRIPTION`).
   * It reads the answers and coverage as `getDailySavings` does, in one statement that also
   * groups by the split, and derives the totals from the same rows, so the groups reconcile
   * with the totals of the same response. Cells where a group has no answers are left out.
   */
  getSavingsBreakdown: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(SavingsBreakdownInputSchema)
    .output(SavingsBreakdownOutputSchema)
    .query(async ({ input, ctx }): Promise<SavingsBreakdownOutput> => {
      const { splitBy, limit, ...filters } = input;
      const read = await readSavings(
        ctx,
        filters,
        'autoRoutingAnalytics.getSavingsBreakdown',
        `savings_breakdown_by_${splitBy}`,
        { split: splitBy }
      );
      if (read.empty) {
        return {
          dataAvailableSince: read.dataAvailableSince,
          days: [],
          totals: { cells: [], notEstimatedCostMicrodollars: 0 },
          groups: [],
          baselines: [],
          baselineUnavailableReason: null,
        };
      }
      const { answers, coverage, savingsStart, baselines, routerBaselines } = read;
      const { totals, groups } = estimateSavingsBreakdown({
        answers: answers.map(answer => ({ ...answer, value: answer.value ?? null })),
        coverage,
        baselines: routerBaselines,
        dataAvailableSince: savingsStart,
        answeredGroupCellsOnly: true,
        limit,
      });
      return {
        dataAvailableSince: savingsStart,
        days: totals.days,
        totals: {
          cells: totals.cells,
          notEstimatedCostMicrodollars: totals.notEstimatedCostMicrodollars,
        },
        groups: groups.map(group => ({
          label: group.label,
          billedCostMicrodollars: group.billedCostMicrodollars,
          notEstimatedCostMicrodollars: group.notEstimatedCostMicrodollars,
          cells: group.cells.flatMap(({ cumulativeSavingsMicrodollars: _, answerCount, ...cell }) =>
            answerCount ? [{ ...cell, answerCount }] : []
          ),
        })),
        baselines: await baselinesOutput(ctx, routerBaselines, totals.cells),
        baselineUnavailableReason: baselines.status === 'ok' ? null : baselines.reason,
      };
    }),
  /**
   * Period savings of one organization for one Auto tier (`SAVINGS_DESCRIPTION`), read org-wide
   * and authorized as `getDailySavings`, over the exact hours of the window. The answers, coverage
   * and classifier charges come from one statement, so they count the same verified hours. Usage
   * filters are not accepted. The baseline model key is omitted unless `canSeeBaselineModel`
   * admits the caller, and the tRPC route marks the response `private, no-store`.
   */
  getSavings: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(SavingsInputSchema)
    .output(SavingsOutputSchema)
    .query(async ({ input, ctx }): Promise<SavingsOutput> => {
      const { router, organizationId, startDate, endDate } = input;
      const read = await readSavings(
        ctx,
        { organizationId, startDate, endDate, viewAs: 'org-wide', personalScope: 'personal-only' },
        'autoRoutingAnalytics.getSavings',
        `savings_${router}`,
        { classifierCharges: true, granularity: 'hour' }
      ).catch(rephrasePartialHistoryRefusal);
      if (read.empty) {
        return {
          router,
          dataAvailableSince: read.dataAvailableSince,
          usageWindow: null,
          answerSpendMicrodollars: 0,
          classifierChargesMicrodollars: 0,
          unlabelledClassifierChargesMicrodollars: 0,
          totalAutoSpendMicrodollars: 0,
          notEstimatedCostMicrodollars: 0,
          unattributedAnswerCostMicrodollars: 0,
          unattributedClassifierChargesMicrodollars: 0,
          baselines: [],
          baselineUnavailableReason: null,
        };
      }
      const { answers, coverage, classifierCharges, savingsStart, baselines, routerBaselines } =
        read;
      const {
        estimate,
        period,
        classifierCharges: charges,
      } = estimatePeriodSavings({
        answers,
        coverage,
        classifierCharges,
        baselines: routerBaselines,
        dataAvailableSince: savingsStart,
      });
      const baseline = routerBaselines[router];
      const [shown] = await baselinesOutput(
        ctx,
        router === 'efficient'
          ? { efficient: baseline, frontier: null }
          : { efficient: null, frontier: baseline },
        []
      );
      return savingsOutput({
        router,
        window: { startDate, endDate },
        built: read.built,
        savingsStart,
        answers,
        estimate,
        period,
        charges,
        baseline,
        shown,
        baselineUnavailableReason: baselines.status === 'ok' ? null : baselines.reason,
      });
    }),
});
