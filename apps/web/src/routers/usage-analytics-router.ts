import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { and, asc, eq, exists, inArray, isNull, or, sql } from 'drizzle-orm';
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
  isSalesDemoScope,
  queryUsage,
  readableCoverage,
  scopeExistedBefore,
  scopeOrganizationIds,
  stringValue,
  toSafeNumber,
  type UsagePlan,
} from '@/lib/usage-analytics/read';
import {
  BreakdownInputSchema,
  BreakdownOutputSchema,
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  CoverageInputSchema,
  CoverageOutputSchema,
  DASHBOARD_BREAKDOWN_LIMITS,
  DashboardInputSchema,
  DashboardOutputSchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  MAX_BENCHMARK_POOLS,
  MAX_SCOPE_ORGANIZATION_IDS,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
  type BenchmarkChargesOutput,
  type BreakdownDimension,
  type BreakdownOutput,
  type CoverageOutput,
  type DashboardInput,
  type DashboardOutput,
  type DashboardQueryError,
  type DashboardWidget,
  type Dimension,
  type Metric,
  type SummaryOutput,
  type TableOutput,
  type TimeseriesOutput,
  type UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';
import { assertTimeseriesRowLimit, TIMESERIES_QUERY_LIMIT } from '@/routers/timeseries-limits';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';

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
  DASHBOARD_BREAKDOWN_LIMITS,
  DashboardInputSchema,
  DashboardOutputSchema,
  DashboardQueryErrorSchema,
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
  BreakdownOutput,
  CostSource,
  CoverageOutput,
  DashboardOutput,
  DashboardQueryError,
  DashboardWidget,
  Dimension,
  Granularity,
  Metric,
  SummaryOutput,
  TableOutput,
  TimeseriesOutput,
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
// User list (for org context)
// ---------------------------------------------------------------------------

const MAX_USER_LABEL_LOOKUP_IDS = 1_000;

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

// Member ids visible for user labels, driven from the membership side so the
// unfiltered preload joins by those ids instead of scanning `kilocode_users`
// with a correlated visibility predicate per row.
function orgUserLabelVisibleMemberIds(organizationIds: string[]) {
  const currentMembers = readDb
    .select({ id: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .where(inArray(organization_memberships.organization_id, organizationIds));

  const formerChildMembers = readDb
    .select({ id: organization_membership_removals.kilo_user_id })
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
    .where(inArray(organization_membership_removals.organization_id, organizationIds));

  return currentMembers.union(formerChildMembers);
}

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

/**
 * Resolves visible organization-member labels for `userIds` (or a bounded
 * preload of every visible member when omitted). Callers who are not
 * owner/billing_manager of every requested org only resolve their own id.
 */
async function resolveOrgUserLabels(
  ctx: TRPCContext,
  organizationIdsInput: string[],
  userIds: string[] | undefined
): Promise<{ id: string; name: string | null; email: string | null }[]> {
  // The same organization may arrive in either UUID case: one canonical spelling drives the
  // tenant check, the role map and the visibility query, so a spelled-up id resolves exactly
  // as the lowercase id it names.
  const organizationIds = [...new Set(organizationIdsInput.map(id => id.toLowerCase()))];
  if (organizationIds.length === 0) return [];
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
  const visibility = orgUserLabelVisibility(organizationIds);

  // Omitting `userIds` asks for an initial bounded preload of every visible
  // member. Non-admin callers still only learn about themselves.
  const allowedIds: string[] | undefined = canSeeAllMembers
    ? userIds
    : userIds === undefined
      ? [ctx.user.id]
      : userIds.filter(id => id === ctx.user.id);

  if (allowedIds !== undefined && allowedIds.length === 0) return [];

  const columns = {
    id: kilocode_users.id,
    name: kilocode_users.google_user_name,
    email: kilocode_users.google_user_email,
  };
  let rows: { id: string; name: string | null; email: string | null }[];
  if (allowedIds === undefined) {
    const visibleMembers = orgUserLabelVisibleMemberIds(organizationIds).as('visible_org_members');
    rows = await readDb
      .select(columns)
      .from(visibleMembers)
      .innerJoin(kilocode_users, eq(kilocode_users.id, visibleMembers.id))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  } else {
    rows = await readDb
      .select(columns)
      .from(kilocode_users)
      .where(and(inArray(kilocode_users.id, allowedIds), visibility))
      .limit(MAX_USER_LABEL_LOOKUP_IDS);
  }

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
  const legacyLookups = (allowedIds ?? [])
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

  if (allowedIds === undefined) {
    return Array.from(usersById.values());
  }
  return allowedIds.flatMap(id => {
    const user = usersById.get(id);
    return user ? [user] : [];
  });
}

function userLabelValue(user: { name: string | null; email: string | null }): string | null {
  return user.email || user.name || null;
}

async function runSummaryQuery(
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

async function runTimeseriesQuery(
  ctx: TRPCContext,
  input: UsageAnalyticsFilters & { metric: Metric; splitBy?: Dimension },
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

async function runBreakdownQuery(
  ctx: TRPCContext,
  input: UsageAnalyticsFilters & {
    dimension: BreakdownDimension;
    metric: 'cost' | 'requests' | 'tokens';
    limit: number;
  },
  plan: UsagePlan | null,
  route: string
): Promise<BreakdownOutput> {
  if (!plan) return { breakdown: [], totalValue: 0, effectiveGranularity: input.granularity };
  const dimension = input.dimension;
  const keyColumn = dimensionColumn(dimension);
  const rows = await queryUsage(
    {
      ctx,
      filters: input as UsageAnalyticsFilters,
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
        dimensions: [dimension],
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
}

async function resolveBreakdownUserLabels(
  ctx: TRPCContext,
  input: UsageAnalyticsFilters & { dimension: string },
  output: BreakdownOutput
): Promise<BreakdownOutput> {
  if (input.dimension !== 'user' || output.breakdown.length === 0) return output;
  const organizationIds = scopeOrganizationIds(input);
  if (!organizationIds) return output;
  const keys = [
    ...new Set(output.breakdown.map(item => item.key).filter(key => key.length > 0)),
  ].slice(0, MAX_USER_LABEL_LOOKUP_IDS);
  if (keys.length === 0) return output;
  const users = await resolveOrgUserLabels(ctx, organizationIds, keys);
  const labels = new Map(
    users.flatMap(user => {
      const label = userLabelValue(user);
      return label ? [[user.id, label] as const] : [];
    })
  );
  return {
    ...output,
    breakdown: output.breakdown.map(item => ({
      ...item,
      label: labels.get(item.key) ?? item.label,
    })),
  };
}

async function runTableQuery(
  ctx: TRPCContext,
  input: UsageAnalyticsFilters & { groupBy: Dimension[]; limit: number },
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

async function runBenchmarkChargesQuery(
  ctx: TRPCContext,
  filters: UsageAnalyticsFilters,
  poolLimit: number,
  plan: UsagePlan | null,
  route: string
): Promise<BenchmarkChargesOutput> {
  if (!plan) return EMPTY_BENCHMARK_CHARGES;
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
}

const DASHBOARD_FAIL_FAST_ERROR_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'BAD_REQUEST',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

function dashboardError(error: unknown): DashboardQueryError {
  if (error instanceof TRPCError) {
    return {
      code: error.code,
      message: error.message,
      retryable: !DASHBOARD_FAIL_FAST_ERROR_CODES.has(error.code),
    };
  }
  return {
    code: 'INTERNAL_SERVER_ERROR',
    message: 'The usage query could not be loaded.',
    retryable: true,
  };
}

async function isolateDashboardWidget<T>(run: () => Promise<T>): Promise<DashboardWidget<T>> {
  try {
    return { data: await run(), error: null };
  } catch (error) {
    if (error instanceof TRPCError && DASHBOARD_FAIL_FAST_ERROR_CODES.has(error.code)) {
      throw error;
    }
    return { data: null, error: dashboardError(error) };
  }
}

async function runWithConcurrency(tasks: (() => Promise<void>)[], limit: number): Promise<void> {
  let next = 0;
  let failure: unknown = null;
  let hasFailed = false;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (!hasFailed) {
      const index = next++;
      if (index >= tasks.length) return;
      try {
        await tasks[index]();
      } catch (error) {
        if (!hasFailed) {
          hasFailed = true;
          failure = error;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (hasFailed) throw failure;
}

const DASHBOARD_QUERY_CONCURRENCY = 3;

function withUsageReadScopeQuery<TResult>(
  resolver: (opts: { input: DashboardInput; ctx: TRPCContext }) => Promise<TResult>
): (opts: { input: DashboardInput; ctx: TRPCContext }) => Promise<TResult> {
  return opts => withUsageReadScope(() => resolver(opts));
}

async function resolveDashboardUserLabels(
  ctx: TRPCContext,
  organizationIds: string[] | null,
  userIds: Iterable<string>
): Promise<DashboardOutput['users']> {
  if (!organizationIds) return [];
  const ids = Array.from(new Set(userIds))
    .filter(id => id.length > 0)
    .slice(0, MAX_USER_LABEL_LOOKUP_IDS);
  if (ids.length === 0) return [];
  try {
    return await resolveOrgUserLabels(ctx, organizationIds, ids);
  } catch (error) {
    if (error instanceof TRPCError && DASHBOARD_FAIL_FAST_ERROR_CODES.has(error.code)) {
      throw error;
    }
    return [];
  }
}

function emptyDashboardOutput(
  input: UsageAnalyticsFilters,
  includeUserBreakdown: boolean,
  users: DashboardOutput['users'] = []
): DashboardOutput {
  const emptyBreakdown = (): DashboardWidget<BreakdownOutput> => ({
    data: { breakdown: [], totalValue: 0, effectiveGranularity: input.granularity },
    error: null,
  });
  return {
    summary: { data: summaryFromRow(undefined, input), error: null },
    timeseries: {
      data: { timeseries: [], effectiveGranularity: input.granularity },
      error: null,
    },
    featureBreakdown: emptyBreakdown(),
    modelBreakdown: emptyBreakdown(),
    projectBreakdown: emptyBreakdown(),
    userBreakdown: includeUserBreakdown ? emptyBreakdown() : { data: null, error: null },
    benchmarkCharges: { data: EMPTY_BENCHMARK_CHARGES, error: null },
    table: { data: { rows: [], effectiveGranularity: input.granularity }, error: null },
    users,
  };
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
      return runSummaryQuery(ctx, input, plan, route);
    }),

  getTimeseries: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(TimeseriesInputSchema)
    .output(TimeseriesOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getTimeseries';
      const plan = await authorizeAndPlan(ctx, input, route);
      return runTimeseriesQuery(ctx, input, plan, route);
    }),

  getBreakdown: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(BreakdownInputSchema)
    .output(BreakdownOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getBreakdown';
      const plan = await authorizeAndPlan(ctx, input, route);
      const breakdown = await runBreakdownQuery(ctx, input, plan, route);
      return resolveBreakdownUserLabels(ctx, input, breakdown);
    }),

  getTable: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(TableInputSchema)
    .output(TableOutputSchema)
    .query(async ({ input, ctx }) => {
      const route = 'usageAnalytics.getTable';
      const plan = await authorizeAndPlan(ctx, input, route);
      return runTableQuery(ctx, input, plan, route);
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
      const plan = await authorizeAndPlan(ctx, filters, route);
      return runBenchmarkChargesQuery(ctx, filters, poolLimit, plan, route);
    }),

  /**
   * Consolidated dashboard: authorizes and plans once, then reads every widget
   * under bounded concurrency and resolves referenced user labels inline.
   * A widget failure is isolated unless it is an auth, validation, or
   * partial-history refusal, which still fails the whole request fast.
   */
  getDashboard: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(DashboardInputSchema)
    .output(DashboardOutputSchema)
    .query(
      withUsageReadScopeQuery(async ({ input, ctx }): Promise<DashboardOutput> => {
        const route = 'usageAnalytics.getDashboard';
        const { metric, splitBy, groupBy, includeUserBreakdown, ...filters } = input;
        const filtersInput = filters as UsageAnalyticsFilters;
        const plan = await authorizeAndPlan(ctx, filtersInput, route);
        const organizationIds = scopeOrganizationIds(filtersInput);
        if (!plan) {
          const users = await resolveDashboardUserLabels(ctx, organizationIds, [
            ...(filtersInput.userIds ?? []),
            ...(filtersInput.excludedUserIds ?? []),
          ]);
          return emptyDashboardOutput(filtersInput, includeUserBreakdown, users);
        }

        let summary: DashboardWidget<SummaryOutput> = { data: null, error: null };
        let timeseries: DashboardWidget<TimeseriesOutput> = { data: null, error: null };
        let featureBreakdown: DashboardWidget<BreakdownOutput> = { data: null, error: null };
        let modelBreakdown: DashboardWidget<BreakdownOutput> = { data: null, error: null };
        let projectBreakdown: DashboardWidget<BreakdownOutput> = { data: null, error: null };
        let userBreakdown: DashboardWidget<BreakdownOutput> = { data: null, error: null };
        let benchmarkCharges: DashboardWidget<BenchmarkChargesOutput> = {
          data: null,
          error: null,
        };
        let table: DashboardWidget<TableOutput> = { data: null, error: null };

        const breakdownInput = (
          dimension: 'feature' | 'model' | 'project' | 'user',
          limit: number
        ) => ({
          ...filtersInput,
          dimension,
          metric: 'cost' as const,
          limit,
        });
        const tasks: (() => Promise<void>)[] = [
          async () => {
            summary = await isolateDashboardWidget(() =>
              runSummaryQuery(ctx, filtersInput, plan, route)
            );
          },
          async () => {
            timeseries = await isolateDashboardWidget(() =>
              runTimeseriesQuery(ctx, { ...filtersInput, metric, splitBy }, plan, route)
            );
          },
          async () => {
            featureBreakdown = await isolateDashboardWidget(() =>
              runBreakdownQuery(
                ctx,
                breakdownInput('feature', DASHBOARD_BREAKDOWN_LIMITS.feature),
                plan,
                route
              )
            );
          },
          async () => {
            modelBreakdown = await isolateDashboardWidget(() =>
              runBreakdownQuery(
                ctx,
                breakdownInput('model', DASHBOARD_BREAKDOWN_LIMITS.model),
                plan,
                route
              )
            );
          },
          async () => {
            projectBreakdown = await isolateDashboardWidget(() =>
              runBreakdownQuery(
                ctx,
                breakdownInput('project', DASHBOARD_BREAKDOWN_LIMITS.project),
                plan,
                route
              )
            );
          },
          async () => {
            if (!includeUserBreakdown) return;
            userBreakdown = await isolateDashboardWidget(() =>
              runBreakdownQuery(
                ctx,
                breakdownInput('user', DASHBOARD_BREAKDOWN_LIMITS.user),
                plan,
                route
              )
            );
          },
          async () => {
            benchmarkCharges = await isolateDashboardWidget(() =>
              runBenchmarkChargesQuery(
                ctx,
                { ...filtersInput, benchmarkProjects: true },
                MAX_BENCHMARK_POOLS,
                plan,
                route
              )
            );
          },
          async () => {
            table = await isolateDashboardWidget(() =>
              runTableQuery(
                ctx,
                { ...filtersInput, groupBy, limit: DASHBOARD_BREAKDOWN_LIMITS.table },
                plan,
                route
              )
            );
          },
        ];
        await runWithConcurrency(tasks, DASHBOARD_QUERY_CONCURRENCY);

        const referencedUserIds = new Set<string>();
        for (const id of [
          ...(filtersInput.userIds ?? []),
          ...(filtersInput.excludedUserIds ?? []),
        ]) {
          referencedUserIds.add(id);
        }
        for (const item of userBreakdown.data?.breakdown ?? []) {
          if (item.key) referencedUserIds.add(item.key);
        }
        for (const row of table.data?.rows ?? []) {
          const userId = row.dimensions.user;
          if (userId) referencedUserIds.add(userId);
        }
        if (splitBy === 'user') {
          for (const point of timeseries.data?.timeseries ?? []) {
            if (point.label) referencedUserIds.add(point.label);
          }
        }
        const users = await resolveDashboardUserLabels(ctx, organizationIds, referencedUserIds);
        if (users.length > 0) {
          if (userBreakdown.data) {
            const labels = new Map(
              users.flatMap(user => {
                const label = userLabelValue(user);
                return label ? [[user.id, label] as const] : [];
              })
            );
            userBreakdown = {
              ...userBreakdown,
              data: {
                ...userBreakdown.data,
                breakdown: userBreakdown.data.breakdown.map(item => ({
                  ...item,
                  label: labels.get(item.key) ?? item.label,
                })),
              },
            };
          }
        }

        return {
          summary,
          timeseries,
          featureBreakdown,
          modelBreakdown,
          projectBreakdown,
          userBreakdown,
          benchmarkCharges,
          table,
          users,
        };
      })
    ),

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
      return {
        users: await resolveOrgUserLabels(ctx, input.organizationIds, input.userIds),
      };
    }),
});
