import { TRPCError } from '@trpc/server';
import { sql, type SQL } from 'drizzle-orm';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  ORGANIZATION_BILLING_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
  resolveOrganizationsAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { loadEffectiveMembershipRowsForUser } from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  resolveEffectiveOrganizationSsoPolicies,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { timedUsageQuery } from '@/lib/usage-query';
import { getUsageCoverage, type UsageCoverage } from '@/lib/usage-analytics/coverage';
import {
  dimensionConditions,
  liveScopeOf,
  liveUsageCoverage,
  loadDailyDays,
  planRollupSegments,
  resolveBotNumericIds,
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
  type UsageRowSource,
  type UsageRows,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import type { UsageAnalyticsFilters } from '@/routers/usage-analytics-schemas';

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

/** True when the filters target one or more organizations (vs personal usage). */
export function isOrgScope(filters: UsageAnalyticsFilters): boolean {
  return Boolean(filters.organizationId) || (filters.organizationIds?.length ?? 0) > 0;
}

export async function ensureScopeAccess(
  ctx: TRPCContext,
  filters: UsageAnalyticsFilters
): Promise<Map<string, OrganizationRole> | undefined> {
  // The account-wide scope names no organization, and a credential bound to one acts only in
  // it. A named scope is decided by the organization checks below.
  if (!filters.organizationId && (filters.organizationIds?.length ?? 0) === 0) {
    assertSignedOrganizationScope(ctx, undefined);
    if (ctx.utsPersonalScopeOnly === true && filters.personalScope !== 'personal-only') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }
  }

  const userId = ctx.user.id;

  // Multi-org aggregate ("All Organizations"): always org-wide, and the caller
  // must be owner/billing_manager of every org in the list. A parent owner has
  // inherited owner/billing access to children, so this passes for the parent
  // plus all of its children while rejecting any org they cannot administer.
  // Batched into a fixed number of queries so a large org list cannot fan out
  // into one authorization query per id.
  if (filters.organizationIds && filters.organizationIds.length > 0) {
    return resolveOrganizationsAccess(ctx, filters.organizationIds, ORGANIZATION_BILLING_ROLES);
  }

  if (filters.organizationId) {
    const requiredRoles = filters.viewAs === 'org-wide' ? ORGANIZATION_BILLING_ROLES : undefined;
    const role = await ensureOrganizationAccess(ctx, filters.organizationId, requiredRoles);

    if (filters.viewAs === 'self') {
      const allUserFilterValues = [...(filters.userIds ?? []), ...(filters.excludedUserIds ?? [])];
      if (allUserFilterValues.some(v => v !== userId)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Self-scope analytics can only filter to own user.',
        });
      }
    }
    // The role map uses the canonical lowercase id so callers can look up the
    // organization however it was spelled.
    return new Map([[filters.organizationId.toLowerCase(), role]]);
  }

  const allUserFilterValues = [...(filters.userIds ?? []), ...(filters.excludedUserIds ?? [])];
  if (allUserFilterValues.some(v => v !== userId)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Personal analytics can only filter to own user.',
    });
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Query execution
// ---------------------------------------------------------------------------

/** The organizations a scope names, `organizationIds` first; null for personal usage. */
export function scopeOrganizationIds(scope: {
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
export async function scopeExistedBefore(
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
export async function isSalesDemoScope(organizationIds: string[]): Promise<boolean> {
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
export async function alongsideAccess<T>(
  access: Promise<void>,
  lookup: Promise<T> | T
): Promise<T> {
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
  return isConfirmedVercelProduction(process.env) ? MAX_LIVE_MS_IN_PRODUCTION : null;
}

/** The readable coverage of a scope that is not a sales demo, from the built coverage. */
export async function readableCoverage(options?: { maxAgeMs: number }) {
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
export type UsagePlan =
  | {
      mode: 'rollup';
      window: HourWindow;
      builtEnd: string;
      /** The caller's admitted organizations for personal `include-orgs` reads. */
      accessibleOrganizationIds?: string[];
      /** The caller's effective role in each requested organization. */
      organizationRoles?: Map<string, OrganizationRole>;
    }
  | {
      mode: 'live';
      window: HourWindow;
      organizationIds: string[];
      /** The caller's effective role in each requested organization. */
      organizationRoles?: Map<string, OrganizationRole>;
    };

/** The caller's verified SSO provenance, as the SSO policy admits it. */
function ssoProof(ctx: TRPCContext): SsoProof {
  if (ctx.userBearerFamily === 'uts') {
    // A UTS bearer never borrows browser-session proof; only an interactive UTS
    // bearer carries SSO provenance, and its absence is no proof at all.
    if (ctx.utsInteractiveSso === undefined) return NO_SSO_PROOF;
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

/**
 * The caller's live effective memberships (direct and inherited) whose
 * effective SSO policy admits their verified SSO provenance. Fails closed when
 * membership or policy resolution is unavailable.
 */
async function resolveAccessibleOrganizationIds(ctx: TRPCContext): Promise<string[]> {
  let memberships: { organizationId: string }[];
  try {
    memberships = await loadEffectiveMembershipRowsForUser(ctx.user.id);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization membership is unavailable',
    });
  }
  const organizationIds = [...new Set(memberships.map(row => row.organizationId))];
  if (organizationIds.length === 0) return [];
  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPolicies(
      organizationIds.map(id => id.toLowerCase())
    );
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  const proof = ssoProof(ctx);
  return organizationIds.filter(organizationId => {
    const policy = policies.get(organizationId.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}

function canonicalIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

function numericIdsKey(ids: {
  userIds: readonly string[];
  organizationIds: readonly string[];
}): string {
  const key = [canonicalIds(ids.userIds), canonicalIds(ids.organizationIds)];
  return `numeric:${JSON.stringify(key)}`;
}

function botIdsKey(organizationIds: readonly string[]): string {
  return `bots:${JSON.stringify(canonicalIds(organizationIds))}`;
}

function accessibleOrganizationsKey(ctx: TRPCContext): string {
  return `accessible:${JSON.stringify([ctx.user.id, ssoProof(ctx)])}`;
}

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
export async function authorizeAndPlan(
  ctx: TRPCContext,
  filters: UsageAnalyticsFilters,
  route: string
): Promise<UsagePlan | null> {
  const scope = currentUsageReadScope();
  const organizationIds = scopeOrganizationIds(filters);
  const includeAccessibleOrganizations =
    !organizationIds && filters.personalScope === 'include-orgs';
  let salesDemo = false;
  let accessibleOrganizationIds: string[] | undefined;
  let organizationRoles: Map<string, OrganizationRole> | undefined;
  if (includeAccessibleOrganizations) {
    // Deny a mismatched credential before resolving memberships or SSO policies.
    organizationRoles = await ensureScopeAccess(ctx, filters);
    const loadAccessibleOrganizationIds = () => resolveAccessibleOrganizationIds(ctx);
    accessibleOrganizationIds = scope
      ? await scope.get(accessibleOrganizationsKey(ctx), loadAccessibleOrganizationIds)
      : await loadAccessibleOrganizationIds();
  } else {
    salesDemo = await alongsideAccess(
      ensureScopeAccess(ctx, filters).then(roles => {
        organizationRoles = roles;
      }),
      organizationIds ? isSalesDemoScope(organizationIds) : false
    );
  }
  if (organizationIds && salesDemo) {
    const window = resolveHourWindow(filters, liveUsageCoverage(Date.now()));
    return window && { mode: 'live', window, organizationIds, organizationRoles };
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
  return (
    window && {
      mode: 'rollup',
      window,
      builtEnd,
      organizationRoles,
      ...(accessibleOrganizationIds !== undefined && { accessibleOrganizationIds }),
    }
  );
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
  // Daily metadata is read in this transaction's snapshot alongside the rows,
  // so a day rebuilt since an earlier sibling's snapshot is not read stale.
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
 *
 * `source` turns the planned rows into the `FROM` item the statement reads,
 * `usageSourceSql` by default, on every attempt, including the fallback to
 * `usage_hourly`.
 */
export async function queryUsage(
  {
    ctx,
    filters,
    plan,
    route,
    queryLabel,
    groupsByHour,
    resolveBots = false,
    source = usageSourceSql,
  }: {
    ctx: TRPCContext;
    filters: UsageAnalyticsFilters;
    plan: UsagePlan;
    route: string;
    queryLabel: string;
    /** Whether the statement groups rows by hour, so it cannot read `usage_daily`. */
    groupsByHour: boolean;
    /** Whether the statement needs the scope's bot accounts even without an account type filter. */
    resolveBots?: boolean;
    source?: UsageRowSource;
  },
  statement: (source: UsageSource, bots: readonly number[]) => SQL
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
      const usageReadScope = currentUsageReadScope();
      // Every statement must finish before the scope's deadline. A bounded
      // scope clamps the statement timeout to whatever budget remains, and
      // aborts without issuing the statement once the deadline has elapsed.
      let statementTimeoutMs = timeoutMs;
      const setStatementTimeout = async (budgetMs: number): Promise<number> => {
        const remaining = usageReadScope?.remainingTimeoutMs();
        if (remaining !== undefined && remaining <= 0) {
          throw new TRPCError({
            code: 'TIMEOUT',
            message: 'Usage data temporarily unavailable',
          });
        }
        let nextTimeoutMs = budgetMs;
        if (remaining !== undefined) {
          nextTimeoutMs =
            budgetMs === 0 ? remaining : Math.max(1, Math.trunc(Math.min(budgetMs, remaining)));
        }
        if (nextTimeoutMs !== statementTimeoutMs) {
          await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${nextTimeoutMs}'`));
          statementTimeoutMs = nextTimeoutMs;
        }
        return nextTimeoutMs;
      };
      const accessibleOrganizationIds =
        plan.mode === 'rollup' ? plan.accessibleOrganizationIds : undefined;
      const idsInput = scopeIdsToResolve(filters, ctx.user.id, accessibleOrganizationIds);
      await setStatementTimeout(timeoutMs);
      const ids = usageReadScope
        ? await usageReadScope.get(numericIdsKey(idsInput), () => resolveNumericIds(tx, idsInput))
        : await resolveNumericIds(tx, idsInput);
      const organizationIds = scopeOrganizationIds(filters);
      const needsBots = Boolean(filters.accountType || resolveBots);
      let bots: number[] | undefined;
      if (needsBots && organizationIds) {
        await setStatementTimeout(timeoutMs);
        bots = usageReadScope
          ? await usageReadScope.get(botIdsKey(organizationIds), () =>
              resolveBotNumericIds(tx, organizationIds)
            )
          : await resolveBotNumericIds(tx, organizationIds);
      }
      const scope = scopeConditions(
        filters,
        ctx.user.id,
        { ...ids, bots },
        accessibleOrganizationIds
      );
      if (!scope) return [];
      const conditions = (mode: UsageReadMode) => [...scope, ...dimensionConditions(filters, mode)];
      await setStatementTimeout(timeoutMs);
      const rows = await planRows(tx, filters, groupsByHour, plan, ctx.user.id);
      if (rows.live?.kind !== 'unbuilt') {
        await setStatementTimeout(timeoutMs);
        const result = await tx.execute<Record<string, unknown>>(
          statement(source(rows, conditions), bots ?? [])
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
        const liveBudgetMs = await setStatementTimeout(timeoutMs);
        return await tx.transaction(async savepoint => {
          // A 0 timeout is no timeout, so a positive one is never rounded down to it.
          const liveTimeoutMs =
            liveBudgetMs === 0 ? 0 : Math.max(1, Math.trunc(liveBudgetMs * LIVE_TIMEOUT_SHARE));
          await savepoint.execute(sql.raw(`SET LOCAL statement_timeout = '${liveTimeoutMs}'`));
          const result = await savepoint.execute<Record<string, unknown>>(
            statement(source(rows, conditions), bots ?? [])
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
      await setStatementTimeout(timeoutMs);
      const unbuilt: RollupSegment = { table: 'usage_hourly', ...rows.live.window };
      const result = await tx.execute<Record<string, unknown>>(
        statement(source({ rollup: [...rows.rollup, unbuilt], live: null }, conditions), bots ?? [])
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
export function toSafeNumber(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (Math.abs(n) > Number.MAX_SAFE_INTEGER) {
    console.warn(
      `usage-analytics: aggregate ${String(value)} exceeds Number.MAX_SAFE_INTEGER; precision lost.`
    );
  }
  return n;
}

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
