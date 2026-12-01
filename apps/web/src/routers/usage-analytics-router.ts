import { TRPCError } from '@trpc/server';
import { USAGE_SOURCE_NOT_CONFIGURED_MESSAGE } from '@kilocode/app-shared/usage-source';
import * as z from 'zod';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  executeSnowflakeStatement,
  resolveSnowflakeConfig,
  type SnowflakeBinding,
} from '@/lib/snowflake';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  ensureOrganizationAccess,
  ensureOrganizationsAccess,
  getOrganizationsAccessRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  BENCHMARK_PROJECT_PREFIX,
  parseBenchmarkProjectId,
} from '@kilocode/auto-routing-contracts';
import {
  BreakdownInputSchema,
  BreakdownOutputSchema,
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  MAX_SCOPE_ORGANIZATION_IDS,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
  type BreakdownDimension,
  type CostSource,
  type Dimension,
  type Granularity,
  type Metric,
  type SummaryOutput,
  type UsageAnalyticsFilters,
  type UsageSelectionBreakdown,
} from '@/routers/usage-analytics-schemas';

export {
  BenchmarkChargesInputSchema,
  BenchmarkChargesOutputSchema,
  BenchmarkPoolChargeSchema,
  BreakdownInputSchema,
  BreakdownDimensionSchema,
  BreakdownOutputSchema,
  CostSourceSchema,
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
  Dimension,
  Granularity,
  Metric,
  SummaryOutput,
  UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

// ---------------------------------------------------------------------------
// Table / tier resolution
// ---------------------------------------------------------------------------

type GranularityTier = 'hourly' | 'daily' | 'monthly';

type TableMeta = {
  tier: GranularityTier;
  /** Effective granularity after auto-downgrade (may differ from requested). */
  effectiveGranularity: Granularity;
};

export function resolveTier(
  granularity: Granularity,
  startDate: string,
  endDate: string
): TableMeta {
  const now = Date.now();
  // The clamp keys on the earliest boundary of the window.
  const earliestMs = Math.min(new Date(startDate).getTime(), new Date(endDate).getTime());
  const ageDays = (now - earliestMs) / (24 * 60 * 60 * 1000);

  if (granularity === 'hour') {
    // Use < 8 rather than <= 7: periodToDateRange('7d') snaps the start to
    // UTC midnight, so ageDays can be up to ~7.99 for a genuine "past week"
    // request. The < 8 threshold keeps all 7-day windows in the hourly tier.
    if (ageDays < 8) {
      return { tier: 'hourly', effectiveGranularity: 'hour' };
    }
    // Auto-downgrade: hourly data is only available for the past 7 days.
    return { tier: 'daily', effectiveGranularity: 'day' };
  }

  if (granularity === 'day' || granularity === 'week') {
    // MICRODOLLAR_USAGE_DAILY holds full history — no age-based downgrade needed.
    return { tier: 'daily', effectiveGranularity: granularity };
  }

  return { tier: 'monthly', effectiveGranularity: 'month' };
}

/**
 * Returns the Snowflake table name for a given tier.
 * Both daily and monthly tiers use MICRODOLLAR_USAGE_DAILY; monthly queries
 * add a DATE_TRUNC('MONTH', usage_day) bucket expression on top.
 */
function getTableName(tier: GranularityTier): string {
  return tier === 'hourly' ? 'MICRODOLLAR_USAGE_HOURLY' : 'MICRODOLLAR_USAGE_DAILY';
}

/** The column that holds the time value for a given tier. */
function getTimeColumn(tier: GranularityTier): string {
  return tier === 'hourly' ? 'usage_hour' : 'usage_date';
}

// ---------------------------------------------------------------------------
// Date helpers
// ---------------------------------------------------------------------------

function ceilIsoToUtcDayExclusive(iso: string): string {
  const d = new Date(iso);
  const dayStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (d.getTime() === dayStartMs) {
    return iso.slice(0, 10);
  }
  return new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10);
}

function floorIsoToUtcMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

function ceilIsoToUtcMonthExclusive(iso: string): string {
  const d = new Date(iso);
  const firstOfMonthMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  if (d.getTime() === firstOfMonthMs) {
    return iso.slice(0, 10);
  }
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return next.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// SQL WHERE clause builder
// ---------------------------------------------------------------------------

/**
 * Accumulates SQL WHERE clauses with positional `?` bindings.
 * Callers push conditions in any order; `sql()` joins them with AND.
 */
export class WhereBuilder {
  readonly clauses: string[] = [];
  readonly bindings: SnowflakeBinding[] = [];

  private push(clause: string, ...bindings: SnowflakeBinding[]) {
    bindings.forEach(b => this.bindings.push(b));
    this.clauses.push(clause);
  }

  addTimestampRange(column: string, gte: string, lt: string): void {
    this.push(
      `${column} >= ? AND ${column} < ?`,
      { type: 'TEXT', value: gte },
      { type: 'TEXT', value: lt }
    );
  }

  addDateRange(column: string, gte: string, lt: string): void {
    this.push(
      `${column} >= ? AND ${column} < ?`,
      { type: 'TEXT', value: gte },
      { type: 'TEXT', value: lt }
    );
  }

  addEq(column: string, value: string): void {
    this.push(`${column} = ?`, { type: 'TEXT', value });
  }

  /** `column LIKE pattern`. Snowflake's default escape character is backslash. */
  addLike(column: string, pattern: string): void {
    this.push(`${column} LIKE ?`, { type: 'TEXT', value: pattern });
  }

  addIsNull(column: string): void {
    this.clauses.push(`${column} IS NULL`);
  }

  addIn(column: string, values: string[]): void {
    const placeholders = values.map(() => '?').join(', ');
    this.push(
      `${column} IN (${placeholders})`,
      ...values.map(v => ({ type: 'TEXT' as const, value: v }))
    );
  }

  addNotIn(column: string, values: string[]): void {
    const placeholders = values.map(() => '?').join(', ');
    this.push(
      `${column} NOT IN (${placeholders})`,
      ...values.map(v => ({ type: 'TEXT' as const, value: v }))
    );
  }

  addNotInOrNull(column: string, values: string[]): void {
    const placeholders = values.map(() => '?').join(', ');
    this.push(
      `(${column} NOT IN (${placeholders}) OR ${column} IS NULL)`,
      ...values.map(v => ({ type: 'TEXT' as const, value: v }))
    );
  }

  sql(): string {
    return this.clauses.length > 0 ? this.clauses.join('\n  AND ') : '1=1';
  }
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

/** True when the filters target one or more organizations (vs personal usage). */
function isOrgScope(filters: UsageAnalyticsFilters): boolean {
  return Boolean(filters.organizationId) || (filters.organizationIds?.length ?? 0) > 0;
}

async function ensureScopeAccess(ctx: TRPCContext, filters: UsageAnalyticsFilters): Promise<void> {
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
// WHERE clause helpers
// ---------------------------------------------------------------------------

function buildDateConditions(
  where: WhereBuilder,
  tier: GranularityTier,
  filters: UsageAnalyticsFilters
): void {
  const timeCol = getTimeColumn(tier);

  if (tier === 'hourly') {
    where.addTimestampRange(timeCol, filters.startDate, filters.endDate);
  } else if (tier === 'daily') {
    where.addDateRange(
      timeCol,
      filters.startDate.slice(0, 10),
      ceilIsoToUtcDayExclusive(filters.endDate)
    );
  } else {
    // monthly — daily table, filter by day boundaries aligned to month
    where.addDateRange(
      timeCol,
      floorIsoToUtcMonth(filters.startDate),
      ceilIsoToUtcMonthExclusive(filters.endDate)
    );
  }
}

export function buildScopeConditions(
  where: WhereBuilder,
  filters: UsageAnalyticsFilters,
  ctxUserId: string
): void {
  if (filters.organizationIds && filters.organizationIds.length > 0) {
    // Aggregate across the parent org and its children. Always org-wide, so
    // honor any explicit user include/exclude filters but never pin to self.
    where.addIn('organization_id', filters.organizationIds);
    if (filters.userIds && filters.userIds.length > 0) {
      where.addIn('kilo_user_id', filters.userIds);
    }
    if (filters.excludedUserIds && filters.excludedUserIds.length > 0) {
      where.addNotIn('kilo_user_id', filters.excludedUserIds);
    }
    return;
  }
  if (filters.organizationId) {
    where.addEq('organization_id', filters.organizationId);
    if (filters.viewAs === 'self') {
      where.addEq('kilo_user_id', ctxUserId);
    } else {
      if (filters.userIds && filters.userIds.length > 0) {
        where.addIn('kilo_user_id', filters.userIds);
      }
      if (filters.excludedUserIds && filters.excludedUserIds.length > 0) {
        where.addNotIn('kilo_user_id', filters.excludedUserIds);
      }
    }
  } else {
    where.addEq('kilo_user_id', ctxUserId);
    if (filters.personalScope === 'personal-only') {
      // DBT coalesces personal Snowflake usage rollups to an empty-string sentinel
      // so incremental merges can match on organization_id.
      where.addEq('organization_id', '');
    }
  }
}

function buildDimensionConditions(where: WhereBuilder, filters: UsageAnalyticsFilters): void {
  const addInIfNonEmpty = (column: string, values: string[] | undefined) => {
    if (values && values.length > 0) where.addIn(column, values);
  };
  const addNotInIfNonEmpty = (column: string, values: string[] | undefined) => {
    if (values && values.length > 0) where.addNotIn(column, values);
  };

  addInIfNonEmpty('feature', filters.features);
  addInIfNonEmpty('model', filters.models);
  addInIfNonEmpty('auto_model', filters.autoModels);
  addInIfNonEmpty('mode', filters.modes);
  addInIfNonEmpty('provider', filters.providers);
  addInIfNonEmpty('inference_provider', filters.inferenceProviders);
  addInIfNonEmpty('project_id', filters.projects);
  addNotInIfNonEmpty('feature', filters.excludedFeatures);
  addNotInIfNonEmpty('model', filters.excludedModels);
  // Excluding named aliases must retain usage that has no router alias.
  if (filters.excludedAutoModels && filters.excludedAutoModels.length > 0) {
    where.addNotInOrNull('auto_model', filters.excludedAutoModels);
  }
  addNotInIfNonEmpty('mode', filters.excludedModes);
  addNotInIfNonEmpty('provider', filters.excludedProviders);
  // Excluding named serving providers must retain usage with no inference
  // provider, mirroring the settled alias exclusion semantics above.
  if (filters.excludedInferenceProviders && filters.excludedInferenceProviders.length > 0) {
    where.addNotInOrNull('inference_provider', filters.excludedInferenceProviders);
  }
  addNotInIfNonEmpty('project_id', filters.excludedProjects);
  // Benchmark charges are a billing category, not a scope widening: the
  // reserved-namespace predicate is ANDed with the scope and date conditions
  // built above, so it only narrows rows the caller may already see. The prefix
  // carries no LIKE metacharacters, so no `ESCAPE` clause is needed.
  if (filters.benchmarkProjects) {
    where.addLike('project_id', `${BENCHMARK_PROJECT_PREFIX} / %`);
  }
}

function buildWhereClause(
  tier: GranularityTier,
  filters: UsageAnalyticsFilters,
  ctxUserId: string,
  includeDimensions: boolean
): WhereBuilder {
  const where = new WhereBuilder();
  buildDateConditions(where, tier, filters);
  buildScopeConditions(where, filters, ctxUserId);
  if (includeDimensions) {
    buildDimensionConditions(where, filters);
  }
  return where;
}

// ---------------------------------------------------------------------------
// Metric SQL expression
// ---------------------------------------------------------------------------

export function costColumnFor(costSource: CostSource): string {
  switch (costSource) {
    case 'cost':
      return 'total_cost_microdollars';
    case 'market':
      return 'total_market_cost_microdollars';
  }
}

export function costSumExprSql(costSource: CostSource): string {
  return `COALESCE(SUM(${costColumnFor(costSource)}), 0)`;
}

function metricExprSql(metric: Metric, tier: GranularityTier, costSource: CostSource): string {
  const costSumExpr = costSumExprSql(costSource);
  switch (metric) {
    case 'cost':
      return costSumExpr;
    case 'requests':
      return 'COALESCE(SUM(request_count), 0)';
    case 'inputTokens':
      return 'COALESCE(SUM(total_input_tokens), 0)';
    case 'outputTokens':
      return 'COALESCE(SUM(total_output_tokens), 0)';
    case 'tokens':
      return 'COALESCE(SUM(total_tokens), 0)';
    case 'errorRate':
      return 'CASE WHEN COALESCE(SUM(request_count), 0) = 0 THEN 0 ELSE COALESCE(SUM(error_count), 0)::FLOAT / SUM(request_count)::FLOAT END';
    case 'avgLatencyMs':
      return 'CASE WHEN COALESCE(SUM(latency_count), 0) = 0 THEN 0 ELSE COALESCE(SUM(total_latency_ms), 0)::FLOAT / SUM(latency_count)::FLOAT END';
    case 'avgGenerationTimeMs': {
      const countExpr = generationTimeCountExprSql(tier);
      return `CASE WHEN COALESCE(SUM(${countExpr}), 0) = 0 THEN 0 ELSE COALESCE(SUM(total_generation_time_ms), 0)::FLOAT / SUM(${countExpr})::FLOAT END`;
    }
    case 'costPerRequest':
      return `CASE WHEN COALESCE(SUM(request_count), 0) = 0 THEN 0 ELSE ${costSumExpr}::FLOAT / SUM(request_count)::FLOAT END`;
    case 'tokensPerRequest':
      return 'CASE WHEN COALESCE(SUM(request_count), 0) = 0 THEN 0 ELSE COALESCE(SUM(total_tokens), 0)::FLOAT / SUM(request_count)::FLOAT END';
    case 'cacheHitRatio':
      return 'CASE WHEN COALESCE(SUM(total_input_tokens + total_cache_hit_tokens), 0) = 0 THEN 0 ELSE COALESCE(SUM(total_cache_hit_tokens), 0)::FLOAT / SUM(total_input_tokens + total_cache_hit_tokens)::FLOAT END';
    case 'outputInputRatio':
      return 'CASE WHEN COALESCE(SUM(total_input_tokens), 0) = 0 THEN 0 ELSE COALESCE(SUM(total_output_tokens), 0)::FLOAT / SUM(total_input_tokens)::FLOAT END';
  }
}

function generationTimeCountExprSql(tier: GranularityTier): string {
  if (tier === 'hourly') {
    return 'IFF(total_generation_time_ms IS NOT NULL, 1, 0)';
  }
  // Daily rollups do not currently carry a generation-time observation count.
  // Derive one only for the window backed by hourly rollups so older daily
  // history does not reuse latency_count as an incorrect denominator.
  return 'IFF(total_generation_time_ms IS NOT NULL AND usage_date >= DATEADD(day, -7, CURRENT_DATE), 1, 0)';
}

// ---------------------------------------------------------------------------
// Auto / manual / unknown selection split (T7)
// ---------------------------------------------------------------------------

/**
 * The requested built-in router aliases this summary counts as Phase 1 Auto.
 * A custom pool (`kilo-auto/custom/*`), the organization alias, and the other
 * served aliases (`balanced`, `free`, `small`) are not Auto here — they land in
 * `unknown` — matching the Phase 1 boundary: Auto is the requested Efficient or
 * Frontier strategy and nothing else.
 */
const PHASE_1_AUTO_MODELS = ['kilo-auto/efficient', 'kilo-auto/frontier'] as const;

/** The `model` value the gateway writes for a router's classifier charge. */
const AUTO_ROUTING_CLASSIFIER_MODEL = 'auto-routing/classifier';

/**
 * The selection a usage row belongs to, as a Snowflake expression that yields
 * NULL for rows excluded from the split (classifier charges) and an otherwise
 * stable integer per bucket: 0 = auto, 1 = manual, 2 = unknown.
 *
 * Manual is a direct model request: no router alias is recorded, so `auto_model`
 * is NULL or the warehouse's empty-string sentinel. Unknown is any alias that is
 * not the requested built-in strategy — a custom pool, the org alias, or another
 * `kilo-auto/*` value the saved data cannot resolve to either of those.
 */
function selectionExprSql(): string {
  const inList = PHASE_1_AUTO_MODELS.map(m => `'${m}'`).join(', ');
  return `CASE
  WHEN model = '${AUTO_ROUTING_CLASSIFIER_MODEL}' THEN NULL
  WHEN auto_model IN (${inList}) THEN 0
  WHEN auto_model IS NULL OR auto_model = '' THEN 1
  ELSE 2
END`;
}

function selectionCostExprSql(bucket: number, costSource: CostSource): string {
  return `COALESCE(SUM(IFF(${selectionExprSql()} = ${bucket}, ${costColumnFor(costSource)}, 0)), 0)`;
}

function selectionRequestExprSql(bucket: number): string {
  return `COALESCE(SUM(IFF(${selectionExprSql()} = ${bucket}, request_count, 0)), 0)`;
}

function selectionErrorExprSql(bucket: number): string {
  return `COALESCE(SUM(IFF(${selectionExprSql()} = ${bucket}, error_count, 0)), 0)`;
}

// ---------------------------------------------------------------------------
// Bucket expression for timeseries / table grouping
// ---------------------------------------------------------------------------

/**
 * Returns a SQL expression that formats the time column as a string bucket,
 * matching the granularity the caller requested.
 *
 * Hourly  → 'YYYY-MM-DD HH24:MI:SS'  (matches what Postgres timestamp::text returns)
 * Day     → 'YYYY-MM-DD'
 * Week    → 'YYYY-MM-DD' of the Monday-aligned week start
 * Month   → 'YYYY-MM-DD' of the first of the month (from daily table)
 */
function bucketExprSql(effectiveGranularity: Granularity, tier: GranularityTier): string {
  const timeCol = getTimeColumn(tier);

  if (effectiveGranularity === 'hour') {
    return `TO_VARCHAR(${timeCol}, 'YYYY-MM-DD HH24:MI:SS')`;
  }
  if (effectiveGranularity === 'week') {
    return `TO_VARCHAR(DATE_TRUNC('WEEK', ${timeCol}), 'YYYY-MM-DD')`;
  }
  if (effectiveGranularity === 'month') {
    // Daily table, group by month
    return `TO_VARCHAR(DATE_TRUNC('MONTH', ${timeCol}), 'YYYY-MM-DD')`;
  }
  // 'day'
  return `TO_VARCHAR(${timeCol}, 'YYYY-MM-DD')`;
}

// ---------------------------------------------------------------------------
// Dimension column name
// ---------------------------------------------------------------------------

export function dimensionColumn(dimension: BreakdownDimension): string {
  switch (dimension) {
    case 'feature':
      return 'feature';
    case 'model':
      return 'model';
    case 'autoModel':
      return 'auto_model';
    case 'mode':
      return 'mode';
    case 'user':
      return 'kilo_user_id';
    case 'provider':
      return 'provider';
    case 'inferenceProvider':
      return 'inference_provider';
    case 'project':
      return 'project_id';
    case 'organization':
      return 'organization_id';
  }
}

// ---------------------------------------------------------------------------
// Timed query wrapper
// ---------------------------------------------------------------------------

function parseTimeoutEnv(envKey: string, fallback: number): number {
  const raw = getEnvVariable(envKey);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function defaultTimeoutForScope(scope: 'user' | 'org' | 'admin'): number {
  if (scope === 'admin') return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_ADMIN_MS', 20_000);
  if (scope === 'org') return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_ORG_MS', 10_000);
  return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_USER_MS', 5_000);
}

async function timedSnowflakeQuery<T>(
  params: {
    route: string;
    queryLabel: string;
    scope: 'user' | 'org' | 'admin';
    period: string | null;
    timeoutMs?: number;
  },
  queryFn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeoutMs = params.timeoutMs ?? defaultTimeoutForScope(params.scope);
  const start = performance.now();
  let rowCount = 0;

  const controller = new AbortController();
  let settled = false;
  const timer = setTimeout(() => {
    if (!settled) controller.abort();
  }, timeoutMs);

  try {
    const result = await queryFn(controller.signal);
    settled = true;
    rowCount = Array.isArray(result) ? result.length : 1;
    return result;
  } catch {
    settled = true;
    console.error(
      JSON.stringify({
        type: 'usage_query_error',
        route: params.route,
        queryLabel: params.queryLabel,
        scope: params.scope,
        period: params.period,
        reason: controller.signal.aborted ? 'timeout' : 'query_failed',
      })
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Usage data temporarily unavailable',
    });
  } finally {
    clearTimeout(timer);
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    console.log(
      JSON.stringify({
        type: 'usage_query',
        route: params.route,
        queryLabel: params.queryLabel,
        scope: params.scope,
        period: params.period,
        durationMs,
        rowCount,
        timeoutMs,
      })
    );
  }
}

// ---------------------------------------------------------------------------
// getSummary
// ---------------------------------------------------------------------------

function ratioSafe(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return numerator / denominator;
}

/**
 * Builds the three-way selection breakdown from per-bucket aggregates. The
 * buckets arrive in the fixed order auto, manual, unknown and each tuple is
 * `[costMicrodollars, requestCount, errorCount]` as raw Snowflake cells (still
 * strings). Derived fields are computed once here so the summary and its split
 * stay consistent.
 */
function buildUsageSelectionBreakdown(
  buckets: [unknown, unknown, unknown][]
): UsageSelectionBreakdown {
  const [auto, manual, unknown] = buckets.map(([cost, requests, errors]) => {
    const costMicrodollars = toSafeNumber(cost);
    const requestCount = toSafeNumber(requests);
    const errorCount = toSafeNumber(errors);
    return {
      requestCount,
      costMicrodollars,
      errorCount,
      costPerRequest: ratioSafe(costMicrodollars, requestCount),
      requestsWithoutErrors: Math.max(requestCount - errorCount, 0),
    };
  });

  return { auto, manual, unknown };
}

/**
 * Convert an aggregate value (often returned as a string by Snowflake) to a
 * JS number. Values above `MAX_SAFE_INTEGER` are logged as a warning but still
 * returned so the UI does not crash.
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

async function requireSnowflakeConfig() {
  const config = await resolveSnowflakeConfig();
  if (!config) {
    // Not "the warehouse failed": no usage source is configured at all, so the
    // message names the terminal condition (`USAGE_SOURCE_NOT_CONFIGURED_MESSAGE`)
    // instead of the sanitized retryable one (`timedSnowflakeQuery`).
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: USAGE_SOURCE_NOT_CONFIGURED_MESSAGE,
    });
  }
  return config;
}

// ---------------------------------------------------------------------------
// Router definition
// ---------------------------------------------------------------------------

export const usageAnalyticsRouter = createTRPCRouter({
  getSummary: baseProcedure
    .input(UsageAnalyticsFiltersSchema)
    .output(SummaryOutputSchema)
    .query(async ({ input, ctx }): Promise<SummaryOutput> => {
      await ensureScopeAccess(ctx, input);

      const config = await requireSnowflakeConfig();
      const meta = resolveTier(input.granularity, input.startDate, input.endDate);
      const table = getTableName(meta.tier);
      const where = buildWhereClause(meta.tier, input, ctx.user.id, true);
      const generationTimeCountExpr = generationTimeCountExprSql(meta.tier);
      const costSumExpr = costSumExprSql(input.costSource);

      const statement = `
        SELECT
          ${costSumExpr},
          COALESCE(SUM(request_count), 0),
          COALESCE(SUM(total_input_tokens), 0),
          COALESCE(SUM(total_output_tokens), 0),
          COALESCE(SUM(total_cache_write_tokens), 0),
          COALESCE(SUM(total_cache_hit_tokens), 0),
          COALESCE(SUM(error_count), 0),
          COALESCE(SUM(cancelled_count), 0),
          COALESCE(SUM(free_request_count), 0),
          COALESCE(SUM(user_byok_request_count), 0),
          COALESCE(SUM(total_latency_ms), 0),
          COALESCE(SUM(total_generation_time_ms), 0),
          COALESCE(SUM(latency_count), 0),
          COALESCE(SUM(${generationTimeCountExpr}), 0),
          COALESCE(SUM(total_tokens), 0),
          COUNT(DISTINCT kilo_user_id),
          ${selectionCostExprSql(0, input.costSource)},
          ${selectionRequestExprSql(0)},
          ${selectionErrorExprSql(0)},
          ${selectionCostExprSql(1, input.costSource)},
          ${selectionRequestExprSql(1)},
          ${selectionErrorExprSql(1)},
          ${selectionCostExprSql(2, input.costSource)},
          ${selectionRequestExprSql(2)},
          ${selectionErrorExprSql(2)}
        FROM ${table}
        WHERE ${where.sql()}
      `;

      const rows = await timedSnowflakeQuery(
        {
          route: 'usageAnalytics.getSummary',
          queryLabel: `summary_${meta.tier}`,
          scope: isOrgScope(input) ? 'org' : 'user',
          period: `${input.startDate}/${input.endDate}`,
        },
        signal =>
          executeSnowflakeStatement({
            config,
            statement,
            bindings: where.bindings,
            timeoutSeconds: Math.ceil(
              defaultTimeoutForScope(isOrgScope(input) ? 'org' : 'user') / 1000
            ),
            signal,
          })
      );

      const row = rows[0] ?? [];

      const costMicrodollars = toSafeNumber(row[0]);
      const requestCount = toSafeNumber(row[1]);
      const inputTokens = toSafeNumber(row[2]);
      const outputTokens = toSafeNumber(row[3]);
      const cacheWriteTokens = toSafeNumber(row[4]);
      const cacheHitTokens = toSafeNumber(row[5]);
      const errorCount = toSafeNumber(row[6]);
      const cancelledCount = toSafeNumber(row[7]);
      const freeRequestCount = toSafeNumber(row[8]);
      const byokRequestCount = toSafeNumber(row[9]);
      const totalLatencyMs = toSafeNumber(row[10]);
      const totalGenerationTimeMs = toSafeNumber(row[11]);
      const latencyCount = toSafeNumber(row[12]);
      const generationTimeCount = toSafeNumber(row[13]);
      const totalTokens = toSafeNumber(row[14]);
      const distinctUsers = toSafeNumber(row[15]);

      const usageSelection: UsageSelectionBreakdown = buildUsageSelectionBreakdown([
        [row[16], row[17], row[18]],
        [row[19], row[20], row[21]],
        [row[22], row[23], row[24]],
      ]);

      return {
        costMicrodollars,
        requestCount,
        inputTokens,
        outputTokens,
        cacheWriteTokens,
        cacheHitTokens,
        errorCount,
        cancelledCount,
        freeRequestCount,
        byokRequestCount,
        totalLatencyMs,
        totalGenerationTimeMs,
        latencyCount,
        generationTimeCount,
        totalTokens,
        distinctUsers,
        errorRate: ratioSafe(errorCount, requestCount),
        avgLatencyMs: ratioSafe(totalLatencyMs, latencyCount),
        avgGenerationTimeMs: ratioSafe(totalGenerationTimeMs, generationTimeCount),
        costPerRequest: ratioSafe(costMicrodollars, requestCount),
        tokensPerRequest: ratioSafe(totalTokens, requestCount),
        cacheHitRatio: ratioSafe(cacheHitTokens, inputTokens + cacheHitTokens),
        outputInputRatio: ratioSafe(outputTokens, inputTokens),
        effectiveGranularity: meta.effectiveGranularity,
        usageSelection,
      };
    }),

  getTimeseries: baseProcedure
    .input(TimeseriesInputSchema)
    .output(TimeseriesOutputSchema)
    .query(async ({ input, ctx }) => {
      await ensureScopeAccess(ctx, input);

      const config = await requireSnowflakeConfig();
      const meta = resolveTier(input.granularity, input.startDate, input.endDate);
      const table = getTableName(meta.tier);
      const bucketExpr = bucketExprSql(meta.effectiveGranularity, meta.tier);
      const metricExpr = metricExprSql(input.metric, meta.tier, input.costSource);
      const where = buildWhereClause(meta.tier, input, ctx.user.id, true);

      let statement: string;
      if (input.splitBy) {
        const splitCol = dimensionColumn(input.splitBy);
        statement = `
          SELECT
            ${bucketExpr} AS bucket,
            ${metricExpr} AS value,
            ${splitCol} AS label
          FROM ${table}
          WHERE ${where.sql()}
          GROUP BY 1, 3
          ORDER BY 1
        `;
      } else {
        statement = `
          SELECT
            ${bucketExpr} AS bucket,
            ${metricExpr} AS value
          FROM ${table}
          WHERE ${where.sql()}
          GROUP BY 1
          ORDER BY 1
        `;
      }

      const rows = await timedSnowflakeQuery(
        {
          route: 'usageAnalytics.getTimeseries',
          queryLabel: `timeseries_${meta.tier}${input.splitBy ? `_split_${input.splitBy}` : ''}`,
          scope: isOrgScope(input) ? 'org' : 'user',
          period: `${input.startDate}/${input.endDate}`,
        },
        signal =>
          executeSnowflakeStatement({
            config,
            statement,
            bindings: where.bindings,
            timeoutSeconds: Math.ceil(
              defaultTimeoutForScope(isOrgScope(input) ? 'org' : 'user') / 1000
            ),
            signal,
          })
      );

      return {
        timeseries: rows.map(row => ({
          datetime: row[0] ?? '',
          value: toSafeNumber(row[1]),
          label: input.splitBy ? (row[2] ?? undefined) : undefined,
        })),
        effectiveGranularity: meta.effectiveGranularity,
      };
    }),

  getBreakdown: baseProcedure
    .input(BreakdownInputSchema)
    .output(BreakdownOutputSchema)
    .query(async ({ input, ctx }) => {
      await ensureScopeAccess(ctx, input);

      const config = await requireSnowflakeConfig();
      const meta = resolveTier(input.granularity, input.startDate, input.endDate);
      const table = getTableName(meta.tier);
      const dimCol = dimensionColumn(input.dimension);
      const metricExpr = metricExprSql(input.metric, meta.tier, input.costSource);
      const where = buildWhereClause(meta.tier, input, ctx.user.id, true);

      const statement = `
        SELECT
          ${dimCol} AS key,
          ${metricExpr} AS value
        FROM ${table}
        WHERE ${where.sql()}
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT ${Number(input.limit)}
      `;

      // SAFETY: LIMIT value is interpolated directly into SQL but is
      // validated by Zod above: organization breakdowns allow at most
      // MAX_SCOPE_ORGANIZATION_IDS rows, while other dimensions allow 100.
      // Snowflake's SQL API v2 does not support parameter binding for LIMIT.

      const rows = await timedSnowflakeQuery(
        {
          route: 'usageAnalytics.getBreakdown',
          queryLabel: `breakdown_${meta.tier}_by_${input.dimension}`,
          scope: isOrgScope(input) ? 'org' : 'user',
          period: `${input.startDate}/${input.endDate}`,
        },
        signal =>
          executeSnowflakeStatement({
            config,
            statement,
            bindings: where.bindings,
            timeoutSeconds: Math.ceil(
              defaultTimeoutForScope(isOrgScope(input) ? 'org' : 'user') / 1000
            ),
            signal,
          })
      );

      const values = rows.map(row => ({ key: row[0] ?? '', value: toSafeNumber(row[1]) }));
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
        effectiveGranularity: meta.effectiveGranularity,
      };
    }),

  getTable: baseProcedure
    .input(TableInputSchema)
    .output(TableOutputSchema)
    .query(async ({ input, ctx }) => {
      await ensureScopeAccess(ctx, input);

      const config = await requireSnowflakeConfig();
      const meta = resolveTier(input.granularity, input.startDate, input.endDate);
      const table = getTableName(meta.tier);
      const bucketExpr = bucketExprSql(meta.effectiveGranularity, meta.tier);
      const where = buildWhereClause(meta.tier, input, ctx.user.id, true);
      const costSumExpr = costSumExprSql(input.costSource);

      const requestedDims = input.groupBy;

      // For dimensions not in groupBy, emit an empty string constant so the
      // row shape stays stable regardless of which dimensions were requested.
      const featExpr = requestedDims.includes('feature') ? 'feature' : "''";
      const modelExpr = requestedDims.includes('model') ? 'model' : "''";
      const modeExpr = requestedDims.includes('mode') ? 'mode' : "''";
      const userExpr = requestedDims.includes('user') ? 'kilo_user_id' : "''";
      const providerExpr = requestedDims.includes('provider') ? 'provider' : "''";
      const projectExpr = requestedDims.includes('project') ? 'project_id' : "''";

      // `autoModel` and `inferenceProvider` are opt-in trailing dimensions.
      // They are appended after the legacy metrics only when requested, so
      // default queries keep the existing column positions (and metric offsets)
      // byte-for-byte. Their 0-indexed positions depend on which opt-in dims
      // are present: first trailing column = 14 (datetime + 6 dims + 7 metrics),
      // each additional one increments. This ordered list is the source of both
      // the SELECT suffix and the row offset map, so the two cannot drift.
      const TRAILING_DIMS = [
        { dim: 'autoModel', sql: 'auto_model', alias: 'dim_auto_model' },
        { dim: 'inferenceProvider', sql: 'inference_provider', alias: 'dim_inference_provider' },
      ] as const;

      const presentTrailing = TRAILING_DIMS.filter(t => requestedDims.includes(t.dim));
      const trailingSelect = presentTrailing.map(t => `, ${t.sql} AS ${t.alias}`).join('');

      // GROUP BY columns: bucket (pos 1) + each requested dimension column
      // SAFETY: dimensionColumn() returns only hardcoded string literals from
      // a typed enum chain — never user input.
      const dimGroupByCols = requestedDims.map(d => dimensionColumn(d)).join(', ');
      const groupByClause = dimGroupByCols ? `1, ${dimGroupByCols}` : '1';

      const statement = `
        SELECT
          ${bucketExpr} AS datetime,
          ${featExpr} AS dim_feature,
          ${modelExpr} AS dim_model,
          ${modeExpr} AS dim_mode,
          ${userExpr} AS dim_user,
          ${providerExpr} AS dim_provider,
          ${projectExpr} AS dim_project,
          ${costSumExpr},
          COALESCE(SUM(request_count), 0),
          COALESCE(SUM(total_input_tokens), 0),
          COALESCE(SUM(total_output_tokens), 0),
          COALESCE(SUM(total_cache_write_tokens), 0),
          COALESCE(SUM(total_cache_hit_tokens), 0),
          COALESCE(SUM(error_count), 0)${trailingSelect}
        FROM ${table}
        WHERE ${where.sql()}
        GROUP BY ${groupByClause}
        ORDER BY 1 DESC
        LIMIT ${Number(input.limit)}
      `;

      const rows = await timedSnowflakeQuery(
        {
          route: 'usageAnalytics.getTable',
          queryLabel: `table_${meta.tier}_groupby_${requestedDims.join('+') || 'none'}`,
          scope: isOrgScope(input) ? 'org' : 'user',
          period: `${input.startDate}/${input.endDate}`,
        },
        signal =>
          executeSnowflakeStatement({
            config,
            statement,
            bindings: where.bindings,
            timeoutSeconds: Math.ceil(
              defaultTimeoutForScope(isOrgScope(input) ? 'org' : 'user') / 1000
            ),
            signal,
          })
      );

      // Base dimensions keep fixed positions 1..6; opt-in trailing dimensions
      // start at 14 and increment in the TRAILING_DIMS order above. A trailing
      // dim is only read when requested, so its position is valid whenever used.
      const trailingOffset = (dim: (typeof TRAILING_DIMS)[number]['dim']): number =>
        14 + presentTrailing.findIndex(t => t.dim === dim);
      const dimIndexMap: Record<Dimension, number> = {
        feature: 1,
        model: 2,
        mode: 3,
        user: 4,
        provider: 5,
        project: 6,
        autoModel: trailingOffset('autoModel'),
        inferenceProvider: trailingOffset('inferenceProvider'),
      };

      return {
        rows: rows.map(row => {
          const dimensions: Record<string, string> = {};
          for (const d of requestedDims) {
            const raw = row[dimIndexMap[d]];
            dimensions[d] = typeof raw === 'string' ? raw : '';
          }
          return {
            datetime: row[0] ?? '',
            dimensions,
            costMicrodollars: toSafeNumber(row[7]),
            requestCount: toSafeNumber(row[8]),
            inputTokens: toSafeNumber(row[9]),
            outputTokens: toSafeNumber(row[10]),
            cacheWriteTokens: toSafeNumber(row[11]),
            cacheHitTokens: toSafeNumber(row[12]),
            errorCount: toSafeNumber(row[13]),
          };
        }),
        effectiveGranularity: meta.effectiveGranularity,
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
   * independent queries could aggregate different row sets (a load or retention
   * change between them), which would make a pool's models exceed the pool total
   * and put a negative number in `otherModels*`. A single statement with window
   * aggregates makes that divergence impossible, and lets the transport cap stay
   * inside the database instead of trimming numbers after they were summed.
   */
  getBenchmarkCharges: baseProcedure
    .input(BenchmarkChargesInputSchema)
    .output(BenchmarkChargesOutputSchema)
    .query(async ({ input, ctx }) => {
      const { poolLimit, ...filtersInput } = input;
      const filters: UsageAnalyticsFilters = { ...filtersInput, benchmarkProjects: true };
      await ensureScopeAccess(ctx, filters);

      const config = await requireSnowflakeConfig();
      const meta = resolveTier(filters.granularity, filters.startDate, filters.endDate);
      const table = getTableName(meta.tier);
      const scope = isOrgScope(filters) ? 'org' : 'user';
      const costSumExpr = costSumExprSql(filters.costSource);
      const where = buildWhereClause(meta.tier, filters, ctx.user.id, true);

      // Layer 1 groups to one row per (pool, concrete model). Layer 2 adds each
      // pool's totals as window sums, so a model row carries the pool total it
      // was part of. Layer 3 ranks models within their pool and pools by total,
      // both with a deterministic tie-break, and the outer WHERE applies the
      // transport cap. Windows are computed before that WHERE, so a capped pool
      // still reports its true total: `otherModels*` is a real remainder, never
      // the result of clamping.
      //
      // SAFETY: `poolLimit` and `MAX_BENCHMARK_MODELS_PER_POOL` are Zod-bounded
      // integers, never strings; Snowflake's SQL API does not bind LIMIT-style
      // numeric literals (same constraint the other procedures document).
      const statement = `
        WITH per_model AS (
          SELECT
            project_id AS pool,
            COALESCE(model, '') AS model,
            ${costSumExpr} AS cost,
            COALESCE(SUM(request_count), 0) AS request_count
          FROM ${table}
          WHERE ${where.sql()}
          GROUP BY 1, 2
        ), pooled AS (
          SELECT
            pool,
            model,
            cost,
            request_count,
            SUM(cost) OVER (PARTITION BY pool) AS pool_cost,
            SUM(request_count) OVER (PARTITION BY pool) AS pool_request_count
          FROM per_model
        ), ranked AS (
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
        SELECT
          pool,
          model,
          cost,
          request_count,
          pool_cost,
          pool_request_count,
          pool_rank
        FROM ranked
        WHERE pool_rank <= ${Number(poolLimit) + 1}
          AND model_rank <= ${MAX_BENCHMARK_MODELS_PER_POOL}
        ORDER BY pool_rank, model_rank
      `;

      const rows = await timedSnowflakeQuery(
        {
          route: 'usageAnalytics.getBenchmarkCharges',
          queryLabel: `benchmark_charges_${meta.tier}`,
          scope,
          period: `${filters.startDate}/${filters.endDate}`,
        },
        signal =>
          executeSnowflakeStatement({
            config,
            statement,
            bindings: where.bindings,
            timeoutSeconds: Math.ceil(defaultTimeoutForScope(scope) / 1000),
            signal,
          })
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
        const projectId = typeof row[0] === 'string' ? row[0] : '';
        const parts = parseBenchmarkProjectId(projectId);
        // A reserved value that is not a pool id (the platform id, or a
        // malformed value) is not this view's: it is dropped whole, never
        // partially rendered.
        if (!parts) continue;

        const poolRank = toSafeNumber(row[6]);
        if (poolRank > Number(poolLimit)) {
          hasMorePools = true;
          continue;
        }

        let pool = byPool.get(projectId);
        if (!pool) {
          pool = {
            projectId,
            parts,
            costMicrodollars: toSafeNumber(row[4]),
            requestCount: toSafeNumber(row[5]),
            models: [],
          };
          byPool.set(projectId, pool);
          pools.push(pool);
        }

        const model = typeof row[1] === 'string' && row[1] !== '' ? row[1] : 'Unknown model';
        pool.models.push({
          model,
          costMicrodollars: toSafeNumber(row[2]),
          requestCount: toSafeNumber(row[3]),
        });
      }

      if (pools.length === 0) {
        return {
          status: 'empty' as const,
          totalCostMicrodollars: 0,
          totalRequestCount: 0,
          pools: [],
          hasMorePools: false,
        };
      }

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
   * Only returns users that are members of one of `organizationIds` to prevent
   * callers from enumerating arbitrary kilocode_users PII.
   *
   * Callers who are not owner/billing_manager of *every* requested org can only
   * resolve their own id — they have no legitimate need to see other members'
   * name/email from this endpoint.
   */
  resolveOrgUsers: baseProcedure
    .input(UserListInputSchema)
    .output(UserListOutputSchema)
    .query(async ({ input, ctx }) => {
      const accessByOrg = await getOrganizationsAccessRoles(ctx, input.organizationIds);

      // Require access to every requested org. Roles come from memberships,
      // plus the platform-admin elevation the helper documents.
      const hasAccessToAll = input.organizationIds.every(orgId => accessByOrg.has(orgId));
      if (!hasAccessToAll) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'You do not have access to this organization',
        });
      }

      // Only owner/billing_manager of *every* requested org may resolve other
      // members; anyone else can resolve only their own id.
      const canSeeAllMembers = input.organizationIds.every(orgId => {
        const role = accessByOrg.get(orgId);
        return role === 'owner' || role === 'billing_manager';
      });
      const allowedIds = canSeeAllMembers
        ? input.userIds
        : input.userIds.filter(id => id === ctx.user.id);

      if (allowedIds.length === 0) return { users: [] };

      const rows = await readDb
        .select({
          id: kilocode_users.id,
          name: kilocode_users.google_user_name,
          email: kilocode_users.google_user_email,
        })
        .from(kilocode_users)
        .innerJoin(
          organization_memberships,
          and(
            eq(organization_memberships.kilo_user_id, kilocode_users.id),
            inArray(organization_memberships.organization_id, input.organizationIds)
          )
        )
        .where(inArray(kilocode_users.id, allowedIds));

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

      const legacyLookups = allowedIds
        .filter(id => !usersById.has(id))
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
            .innerJoin(
              organization_memberships,
              and(
                eq(organization_memberships.kilo_user_id, user_auth_provider.kilo_user_id),
                inArray(organization_memberships.organization_id, input.organizationIds)
              )
            )
            .where(legacyWhere);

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
