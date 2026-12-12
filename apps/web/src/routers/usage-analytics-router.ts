import { KILO_API_UTS_SCOPES, KWF_USAGE_GRANT } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { and, asc, eq, exists, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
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
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { timedUsageQuery } from '@/lib/usage-query';
import { getUsageCoverage, type UsageCoverage } from '@/lib/usage-analytics/coverage';
import {
  dimensionConditions,
  groupedUsageSql,
  liveScopeOf,
  liveUsageCoverage,
  loadDailyDays,
  measureSumsSql,
  metricSql,
  planRollupSegments,
  resolveHourWindow,
  resolveNumericIds,
  rollupReadCoverage,
  scopeConditions,
  scopeIdsToResolve,
  splitAtBuiltEnd,
  usageSourceSql,
  type HourWindow,
  type RollupSegment,
  type UsageReadMode,
  type UsageRows,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import {
  BreakdownInputSchema,
  BreakdownOutputSchema,
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  CoverageInputSchema,
  CoverageOutputSchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  MAX_SCOPE_ORGANIZATION_IDS,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
  type CoverageOutput,
  type Dimension,
  type SummaryOutput,
  type UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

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
  Dimension,
  Granularity,
  Metric,
  SummaryOutput,
  UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

const botSelfUsageInput = z.object({
  organizationId: z.uuid(),
  viewAs: z.literal('self'),
  organizationIds: z.undefined().optional(),
  personalScope: z.literal('personal-only').optional(),
  userIds: z.undefined().optional(),
  excludedUserIds: z.undefined().optional(),
});

/** True when the filters target one or more organizations (vs personal usage). */
function isOrgScope(filters: UsageAnalyticsFilters): boolean {
  return Boolean(filters.organizationId) || (filters.organizationIds?.length ?? 0) > 0;
}

async function ensureScopeAccess(ctx: TRPCContext, filters: UsageAnalyticsFilters): Promise<void> {
  // The account-wide scope names no organization, and a credential bound to one acts only in
  // it. A named scope is decided by the organization checks below.
  if (!filters.organizationId && (filters.organizationIds?.length ?? 0) === 0) {
    assertSignedOrganizationScope(ctx, undefined);
  }

  const userId = ctx.user.id;

  // Multi-org aggregate ("All Organizations"): always org-wide, and the caller
  // must be owner/billing_manager of every org in the list. A parent owner has
  // inherited owner/billing access to children, so this passes for the parent
  // plus all of its children while rejecting any org they cannot administer.
  // Batched into a fixed number of queries so a large org list cannot fan out
  // into one authorization query per id.
  if (filters.organizationIds && filters.organizationIds.length > 0) {
    await ensureOrganizationsAccess(ctx, filters.organizationIds, ORGANIZATION_BILLING_ROLES);
    return;
  }

  if (filters.organizationId) {
    const requiredRoles = filters.viewAs === 'org-wide' ? ORGANIZATION_BILLING_ROLES : undefined;
    await ensureOrganizationAccess(ctx, filters.organizationId, requiredRoles);

    if (filters.viewAs === 'self') {
      const allUserFilterValues = [...(filters.userIds ?? []), ...(filters.excludedUserIds ?? [])];
      if (allUserFilterValues.some(v => v !== userId)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Self-scope analytics can only filter to own user.',
        });
      }
    }
    return;
  }

  const allUserFilterValues = [...(filters.userIds ?? []), ...(filters.excludedUserIds ?? [])];
  if (allUserFilterValues.some(v => v !== userId)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Personal analytics can only filter to own user.',
    });
  }
}

// ---------------------------------------------------------------------------
// Query execution
// ---------------------------------------------------------------------------

/** The organizations a scope names, `organizationIds` first; null for personal usage. */
function scopeOrganizationIds(scope: {
  organizationId?: string;
  organizationIds?: string[];
}): string[] | null {
  if (scope.organizationIds && scope.organizationIds.length > 0) return scope.organizationIds;
  return scope.organizationId ? [scope.organizationId] : null;
}

/**
 * Whether the account or the earliest of the organizations was created before
 * `coverageStart`, so part of its usage is likely not built yet.
 */
async function scopeExistedBefore(
  scope: { userId: string } | { organizationIds: string[] },
  coverageStart: string
): Promise<boolean> {
  const createdBefore = sql`min(created_at) < ${coverageStart}::timestamptz`;
  const result =
    'userId' in scope
      ? await readDb.execute<{ existed: boolean | null }>(
          sql`SELECT ${createdBefore} AND count(*) > 0 AS existed FROM kilocode_users WHERE id = ${scope.userId}`
        )
      : await readDb.execute<{ existed: boolean | null }>(
          sql`SELECT ${createdBefore} AND count(*) > 0 AS existed FROM organizations WHERE id = ANY(${sql.param(scope.organizationIds)}::uuid[])`
        );
  return result.rows[0]?.existed === true;
}

/**
 * Whether every organization a scope names is a sales demo. The rollups leave
 * out a sales demo organization's usage, which is synthetic and re-seeded
 * daily, so such a scope reads its live usage instead. A scope that mixes demo
 * and other organizations stays on the rollups, without the demo usage, so a
 * live read never covers another organization.
 */
async function isSalesDemoScope(organizationIds: string[]): Promise<boolean> {
  const result = await readDb.execute<{ sales_demo: boolean | null }>(sql`
    SELECT bool_and(${isSalesDemoSettings(sql`settings`)}) AND count(*) = ${new Set(organizationIds).size} AS sales_demo
    FROM organizations
    WHERE id = ANY(${sql.param(organizationIds)}::uuid[])
  `);
  return result.rows[0]?.sales_demo === true;
}

/**
 * Runs a lookup that does not depend on access alongside the access check, and
 * returns its result only once access is granted. A denied caller gets the
 * denial even when the lookup fails first.
 */
async function alongsideAccess<T>(access: Promise<void>, lookup: Promise<T> | T): Promise<T> {
  const settled = Promise.resolve(lookup).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  await access;
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}

// A refusal rechecks coverage this fresh, so a caller retrying from the start
// one instance advertised is not refused by another's older cached window.
const COVERAGE_MAX_AGE_FOR_REFUSAL_MS = 30_000;

function startsBeforeCoverage(filters: UsageAnalyticsFilters, coverage: UsageCoverage) {
  return Date.parse(filters.startDate) < Date.parse(coverage.startDate);
}

// The rollup builds an hour about 3h15m after it ends, so this covers the
// normal lag with room for a few missed runs, and keeps a live read within a
// few hours of production usage.
const MAX_LIVE_MS_IN_PRODUCTION = 8 * 60 * 60 * 1000;

// The share of a read's statement timeout the live read of unbuilt hours may
// use. A read that runs out of it gets the whole timeout to read the built
// hours only.
const LIVE_TIMEOUT_SHARE = 0.5;

// Failures of the live read that reading the built hours instead avoids:
// statement timeout, lock timeout, and a replica's recovery conflict.
const LIVE_FALLBACK_SQLSTATES: ReadonlySet<string> = new Set(['57014', '55P03', '40001']);

/**
 * How many hours after the built ones a read may read live. Unbounded outside
 * production, such as on staging, where the rollup may not run but there is
 * little usage to scan.
 */
function maxLiveMs(): number | null {
  const production =
    process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production';
  return production ? MAX_LIVE_MS_IN_PRODUCTION : null;
}

/** The readable coverage of a scope that is not a sales demo, from the built coverage. */
async function readableCoverage(options?: { maxAgeMs: number }) {
  return rollupReadCoverage(await getUsageCoverage(options), Date.now(), {
    maxLiveMs: maxLiveMs(),
  });
}

function partialHistoryMessage(filters: UsageAnalyticsFilters, coverage: UsageCoverage) {
  if (Date.parse(filters.endDate) <= Date.parse(coverage.startDate)) {
    return `Usage history is only available from ${coverage.startDate}, and this range ends before it. Request a range that ends after it, or set allowPartialHistory to accept empty totals.`;
  }
  return `Usage history is only available from ${coverage.startDate}, so totals from an earlier startDate would be incomplete. Request a startDate on or after it, or set allowPartialHistory to accept partial totals.`;
}

/**
 * What a request reads: the rollups over the part of a window before
 * `builtEnd` and live usage after it, or the live usage of sales demo
 * organizations.
 */
type UsagePlan =
  | { mode: 'rollup'; window: HourWindow; builtEnd: string }
  | { mode: 'live'; window: HourWindow; organizationIds: string[] };

/**
 * Authorizes the request, then returns what it reads, over a window widened to
 * the granularity's buckets and clamped to the readable coverage. Null means
 * the window holds no readable history, so there is nothing to query.
 *
 * Unless the caller accepts partial totals, a request whose `startDate` is
 * before built history is refused when the scope existed before then: such
 * totals would look complete while missing usage that is not backfilled yet.
 * Hours not built yet at the recent end are read live (`rollupReadCoverage`),
 * so they never refuse one.
 *
 * A sales demo scope reads live usage, which has no build lag or backfill, so
 * it is clamped to `liveUsageCoverage` and never refused.
 */
async function authorizeAndPlan(
  ctx: TRPCContext,
  filters: UsageAnalyticsFilters,
  route: string
): Promise<UsagePlan | null> {
  const organizationIds = scopeOrganizationIds(filters);
  const salesDemo = await alongsideAccess(
    ensureScopeAccess(ctx, filters),
    organizationIds ? isSalesDemoScope(organizationIds) : false
  );
  if (organizationIds && salesDemo) {
    const window = resolveHourWindow(filters, liveUsageCoverage(Date.now()));
    return window && { mode: 'live', window, organizationIds };
  }
  let { coverage, builtEnd } = await readableCoverage();
  if (!filters.allowPartialHistory && startsBeforeCoverage(filters, coverage)) {
    ({ coverage, builtEnd } = await readableCoverage({
      maxAgeMs: COVERAGE_MAX_AGE_FOR_REFUSAL_MS,
    }));
    if (startsBeforeCoverage(filters, coverage)) {
      const existedBefore = await scopeExistedBefore(
        organizationIds ? { organizationIds } : { userId: ctx.user.id },
        coverage.startDate
      );
      if (existedBefore) {
        console.log(
          JSON.stringify({
            type: 'usage_query_rejected',
            route,
            scope: isOrgScope(filters) ? 'org' : 'user',
            reason: 'partial_history',
            coverageStart: coverage.startDate,
          })
        );
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: partialHistoryMessage(filters, coverage),
        });
      }
    }
  }
  const window = resolveHourWindow(filters, coverage);
  return window && { mode: 'rollup', window, builtEnd };
}

/**
 * The rollup runs a window reads. A statement that groups by hour reads
 * `usage_hourly` only. Otherwise the window's whole UTC days that
 * `usage_daily` holds as built are read from it, about a third of the rows,
 * and the rest of the window, such as the newest hours whose day is not
 * complete, from `usage_hourly`. That includes the totals and breakdowns of
 * an hourly view, which do not group by its buckets.
 */
async function rollupSegments(
  tx: typeof readDb,
  groupsByHour: boolean,
  window: HourWindow
): Promise<RollupSegment[]> {
  if (groupsByHour) {
    return [{ table: 'usage_hourly', start: window.start, end: window.end }];
  }
  return planRollupSegments(window, await loadDailyDays(tx, window));
}

/** The rows a plan reads. */
async function planRows(
  tx: typeof readDb,
  filters: UsageAnalyticsFilters,
  groupsByHour: boolean,
  plan: UsagePlan,
  ctxUserId: string
): Promise<UsageRows> {
  if (plan.mode === 'live') {
    return {
      rollup: [],
      live: { kind: 'sales-demo', window: plan.window, organizationIds: plan.organizationIds },
    };
  }
  const { built, unbuilt } = splitAtBuiltEnd(plan.window, plan.builtEnd);
  return {
    rollup: built ? await rollupSegments(tx, groupsByHour, built) : [],
    live: unbuilt && { kind: 'unbuilt', window: unbuilt, scope: liveScopeOf(filters, ctxUserId) },
  };
}

/**
 * Runs one read of a plan's rows on a replica under the scope's statement
 * timeout. Text ids in the scope and filters are mapped to numeric ids, and the
 * built `usage_daily` days are found, first, in the same snapshot, so the main
 * statement filters on indexed integers and reads each day as it was built.
 */
async function queryUsage(
  {
    ctx,
    filters,
    plan,
    route,
    queryLabel,
    groupsByHour,
  }: {
    ctx: TRPCContext;
    filters: UsageAnalyticsFilters;
    plan: UsagePlan;
    route: string;
    queryLabel: string;
    /** Whether the statement groups rows by hour, so it cannot read `usage_daily`. */
    groupsByHour: boolean;
  },
  statement: (source: UsageSource) => SQL
): Promise<Record<string, unknown>[]> {
  return timedUsageQuery(
    {
      db: readDb,
      route,
      queryLabel,
      scope: isOrgScope(filters) ? 'org' : 'user',
      period: `${filters.startDate}/${filters.endDate}`,
      omitErrorMessage: true,
      snapshot: true,
    },
    async (tx, { timeoutMs }) => {
      const ids = await resolveNumericIds(tx, scopeIdsToResolve(filters, ctx.user.id));
      const scope = scopeConditions(filters, ctx.user.id, ids);
      if (!scope) return [];
      const conditions = (mode: UsageReadMode) => [...scope, ...dimensionConditions(filters, mode)];
      const rows = await planRows(tx, filters, groupsByHour, plan, ctx.user.id);
      if (rows.live?.kind !== 'unbuilt') {
        const result = await tx.execute<Record<string, unknown>>(
          statement(usageSourceSql(rows, conditions))
        );
        return result.rows;
      }

      // Reading the unbuilt hours live scans one row per request, which can be
      // slow while those rows are not cached, and on a replica can conflict
      // with recovery. Rather than fail the read, give the live read part of
      // the time and, when it fails that way, read `usage_hourly` instead, as
      // before the unbuilt hours were read live. That still counts an hour
      // built after the coverage this read planned with was cached.
      try {
        return await tx.transaction(async savepoint => {
          // A 0 timeout is no timeout, so a positive one is never rounded down to it.
          const liveTimeoutMs =
            timeoutMs === 0 ? 0 : Math.max(1, Math.trunc(timeoutMs * LIVE_TIMEOUT_SHARE));
          await savepoint.execute(sql.raw(`SET LOCAL statement_timeout = '${liveTimeoutMs}'`));
          const result = await savepoint.execute<Record<string, unknown>>(
            statement(usageSourceSql(rows, conditions))
          );
          return result.rows;
        });
      } catch (error) {
        const code = getPostgresErrorCode(error);
        if (code === null || !LIVE_FALLBACK_SQLSTATES.has(code)) throw error;
        console.log(
          JSON.stringify({
            type: 'usage_query_live_fallback',
            route,
            queryLabel,
            scope: isOrgScope(filters) ? 'org' : 'user',
            postgresCode: code,
          })
        );
      }
      const unbuilt: RollupSegment = { table: 'usage_hourly', ...rows.live.window };
      const result = await tx.execute<Record<string, unknown>>(
        statement(usageSourceSql({ rollup: [...rows.rollup, unbuilt], live: null }, conditions))
      );
      return result.rows;
    }
  );
}

/**
 * Convert an aggregate value (PostgreSQL returns bigint and numeric as strings)
 * to a JS number. Values above `MAX_SAFE_INTEGER` are logged as a warning but
 * still returned so the UI does not crash.
 */
function toSafeNumber(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (Math.abs(n) > Number.MAX_SAFE_INTEGER) {
    console.warn(
      `usage-analytics: aggregate ${String(value)} exceeds Number.MAX_SAFE_INTEGER; precision lost.`
    );
  }
  return n;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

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
// User list (for org context)
// ---------------------------------------------------------------------------

const MAX_USER_LABEL_LOOKUP_IDS = 1_000;

const UserListInputSchema = z.object({
  organizationIds: z.array(z.uuid()).min(1).max(MAX_SCOPE_ORGANIZATION_IDS),
  userIds: z.array(z.string()).max(MAX_USER_LABEL_LOOKUP_IDS),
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

function orgUserLabelVisibility(organizationIds: string[]) {
  const currentMembership = readDb
    .select({ one: sql`1` })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, kilocode_users.id),
        inArray(organization_memberships.organization_id, organizationIds)
      )
    );

  // The removal and the parent membership must belong to the same child-parent pair.
  // A parent membership alone must not expose someone who never belonged to the child.
  const formerChildMembership = readDb
    .select({ one: sql`1` })
    .from(organization_membership_removals)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_membership_removals.organization_id)
    )
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        organizationIdColumn: parentOrganizationsTable.id,
        kiloUserId: organization_membership_removals.kilo_user_id,
      })
    )
    .where(
      and(
        eq(organization_membership_removals.kilo_user_id, kilocode_users.id),
        inArray(organization_membership_removals.organization_id, organizationIds)
      )
    );

  return or(exists(currentMembership), exists(formerChildMembership));
}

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
});

function parseLegacyOAuthUserId(
  userId: string
): { provider: AuthProviderId; providerAccountId: string } | null {
  if (!userId.startsWith('oauth/')) return null;
  const separatorIndex = userId.indexOf(':');
  if (separatorIndex <= 'oauth/'.length) return null;

  const provider = userId.slice('oauth/'.length, separatorIndex);
  const providerAccountId = userId.slice(separatorIndex + 1);
  if (providerAccountId === '') return null;

  switch (provider) {
    case 'apple':
    case 'email':
    case 'google':
    case 'github':
    case 'gitlab':
    case 'linkedin':
    case 'discord':
    case 'fake-login':
    case 'workos':
      return { provider, providerAccountId };
    default:
      return null;
  }
}

function legacyOAuthProviderKey(provider: AuthProviderId, providerAccountId: string): string {
  return `${provider}:${providerAccountId}`;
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
      if (!plan) return summaryFromRow(undefined, input);

      const [row] = await queryUsage(
        { ctx, filters: input, plan, route, queryLabel: 'summary', groupsByHour: false },
        source => sql`
          SELECT
            ${measureSumsSql(input.costSource)},
            COALESCE(SUM(u.request_count) FILTER (WHERE u.is_free), 0) AS free_request_count,
            COALESCE(SUM(u.request_count) FILTER (WHERE u.is_user_byok), 0) AS byok_request_count,
            COUNT(DISTINCT u.user_numeric_id) AS distinct_users
          FROM ${source.from}
        `
      );
      return summaryFromRow(row, input);
    }),

  getTimeseries: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(TimeseriesInputSchema)
    .output(TimeseriesOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getTimeseries';
      const plan = await authorizeAndPlan(ctx, input, route);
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
          })
      );

      return {
        timeseries: rows.map(row => {
          const label = splitBy ? row[`dim_${splitBy}`] : undefined;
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
    .input(BreakdownInputSchema)
    .output(BreakdownOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getBreakdown';
      const plan = await authorizeAndPlan(ctx, input, route);
      if (!plan) return { breakdown: [], totalValue: 0, effectiveGranularity: input.granularity };

      const keyColumn = `dim_${input.dimension}`;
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

      const values = rows.map(row => {
        return { key: stringValue(row[keyColumn]), value: toSafeNumber(row.value) };
      });
      // Percentages are relative to the *returned* rows (limited by input.limit).
      // They will not reflect the true share when the result set is capped.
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
    .use(async ({ ctx, getRawInput, next }) => {
      // Check the explicit selectors before the normal schema supplies defaults.
      if (ctx.userBearerClientId === KWF_USAGE_GRANT.workload) {
        const parsed = botSelfUsageInput.safeParse(await getRawInput());
        if (
          !parsed.success ||
          parsed.data.organizationId.toLowerCase() !== ctx.signedOrganizationId
        ) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Internal bot usage must be self only',
          });
        }
      }
      return next();
    })
    .input(TableInputSchema)
    .output(TableOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getTable';
      const plan = await authorizeAndPlan(ctx, input, route);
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
            dimensions[dimension] = stringValue(row[`dim_${dimension}`]);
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
    .query(async ({ input, ctx }) => {
      const { poolLimit, ...filtersInput } = input;
      const filters: UsageAnalyticsFilters = { ...filtersInput, benchmarkProjects: true };
      const route = 'usageAnalytics.getBenchmarkCharges';
      const empty = {
        status: 'empty' as const,
        totalCostMicrodollars: 0,
        totalRequestCount: 0,
        pools: [],
        hasMorePools: false,
      };
      const plan = await authorizeAndPlan(ctx, filters, route);
      if (!plan) return empty;

      // `per_model` groups to one row per (pool, concrete model). `pooled` adds
      // each pool's totals as window sums, so a model row carries the pool total
      // it was part of. `ranked` ranks models within their pool and pools by
      // total, both with a deterministic tie-break, and the outer WHERE applies
      // the transport cap. Windows are computed before that WHERE, so a capped
      // pool still reports its true total: `otherModels*` is a real remainder,
      // never the result of clamping.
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

      if (pools.length === 0) return empty;

      return {
        status: 'ok' as const,
        totalCostMicrodollars: pools.reduce((sum, p) => sum + p.costMicrodollars, 0),
        totalRequestCount: pools.reduce((sum, p) => sum + p.requestCount, 0),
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
            pool.costMicrodollars - pool.models.reduce((sum, m) => sum + m.costMicrodollars, 0),
          otherModelsRequestCount:
            pool.requestCount - pool.models.reduce((sum, m) => sum + m.requestCount, 0),
        })),
        hasMorePools,
      };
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

      return {
        organizationId: org.id,
        organizationName: org.name,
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
      const canSeeAllMembers = organizationIds.every(orgId => {
        const role = accessByOrg.get(orgId);
        return role === 'owner' || role === 'billing_manager';
      });
      const allowedIds = canSeeAllMembers
        ? input.userIds
        : input.userIds.filter(id => id === ctx.user.id);

      if (allowedIds.length === 0) return { users: [] };

      const visibility = orgUserLabelVisibility(organizationIds);
      const rows = await readDb
        .select({
          id: kilocode_users.id,
          name: kilocode_users.google_user_name,
          email: kilocode_users.google_user_email,
        })
        .from(kilocode_users)
        .where(and(inArray(kilocode_users.id, allowedIds), visibility));

      const usersById = new Map(
        rows.map(r => [
          r.id,
          {
            id: r.id,
            name: r.name,
            email: r.email,
          },
        ])
      );

      // An alias can map to a different account. Self-only lookups must use the canonical ID.
      const legacyLookups = allowedIds
        .filter(id => canSeeAllMembers && !usersById.has(id))
        .map(id => ({ id, parsed: parseLegacyOAuthUserId(id) }))
        .filter((lookup): lookup is { id: string; parsed: NonNullable<typeof lookup.parsed> } =>
          Boolean(lookup.parsed)
        );

      if (legacyLookups.length > 0) {
        const legacyIdsByProviderKey = new Map(
          legacyLookups.map(lookup => [
            legacyOAuthProviderKey(lookup.parsed.provider, lookup.parsed.providerAccountId),
            lookup.id,
          ])
        );
        const legacyConditions = legacyLookups.map(lookup =>
          and(
            eq(user_auth_provider.provider, lookup.parsed.provider),
            eq(user_auth_provider.provider_account_id, lookup.parsed.providerAccountId)
          )
        );
        const legacyWhere = or(...legacyConditions);

        if (legacyWhere) {
          const legacyRows = await readDb
            .select({
              provider: user_auth_provider.provider,
              providerAccountId: user_auth_provider.provider_account_id,
              name: kilocode_users.google_user_name,
              email: kilocode_users.google_user_email,
            })
            .from(user_auth_provider)
            .innerJoin(kilocode_users, eq(user_auth_provider.kilo_user_id, kilocode_users.id))
            .where(and(legacyWhere, visibility));

          for (const row of legacyRows) {
            const id = legacyIdsByProviderKey.get(
              legacyOAuthProviderKey(row.provider, row.providerAccountId)
            );
            if (!id) continue;
            usersById.set(id, {
              id,
              name: row.name,
              email: row.email,
            });
          }
        }
      }

      return {
        users: allowedIds.flatMap(id => {
          const user = usersById.get(id);
          return user ? [user] : [];
        }),
      };
    }),
});
