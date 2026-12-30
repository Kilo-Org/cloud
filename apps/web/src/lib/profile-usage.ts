import { sql, type SQL } from 'drizzle-orm';

import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { UsageCoverage } from '@/lib/usage-analytics/coverage';
import {
  loadDailyDays,
  planRollupSegments,
  usageSourceSql,
  type HourWindow,
} from '@/lib/usage-analytics/query';

const HOUR_MS = 60 * 60 * 1000;

/** Which of a user's usage rows a profile usage read sums. */
export type ProfileUsageScope =
  | { kind: 'personal' }
  | { kind: 'all' }
  | { kind: 'organization'; organizationId: string }
  | { kind: 'personal_and_organizations'; organizationIds: readonly string[] };

/**
 * Optional breakdowns within each day. `requested` falls back to the served model. Organization
 * labels include the UUID so identically named organizations stay distinct across days.
 */
export type ProfileUsageGrouping = {
  model?: 'requested' | 'served';
  feature?: boolean;
  organization?: boolean;
};

/** The UTC time bucket each row's usage is grouped into. */
export type ProfileUsageTimeBucket = 'day' | 'week' | 'month' | 'total';

export type ProfileUsageRow = {
  date: string;
  model?: string | null;
  feature?: string | null;
  organization?: string | null;
  total_cost: number;
  request_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_write_tokens: number;
  total_cache_hit_tokens: number;
};

/**
 * The whole built hours a read sums: from the first hour that starts at or after `since`, and
 * not before built coverage starts, to where it ends. Null when that is empty.
 */
function rollupWindow(since: string | null, coverage: UsageCoverage | null): HourWindow | null {
  if (!coverage) return null;
  const coverageStartMs = Date.parse(coverage.startDate);
  const sinceHourMs =
    since === null ? coverageStartMs : Math.ceil(Date.parse(since) / HOUR_MS) * HOUR_MS;
  const startMs = Math.max(sinceHourMs, coverageStartMs);
  const endMs = Date.parse(coverage.endDate);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) return null;
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}

/**
 * A user's usage per day, split by the requested dimensions, since `since` (all of it
 * when null), newest day first.
 *
 * It sums only the usage rollups: whole UTC days from `usage_daily` where it is current and the
 * other built hours from `usage_hourly`. It never reads raw `microdollar_usage`, so its readers
 * accept what the rollups leave out:
 *
 * - The newest few hours, which the rollup builder has not built yet (it lets each hour settle
 *   for a few hours first), and rows inserted into an hour after it was built, until that hour
 *   is rebuilt.
 * - History before built coverage starts.
 * - Usage of sales demo organizations, which is synthetic, so an organization scope on a sales
 *   demo organization returns nothing, and usage of organizations without a mapped row.
 *
 * Model names longer than the rollups store are returned truncated.
 *
 * Run it in one snapshot, so the days it reads from `usage_daily` agree with the rows.
 */
export async function readProfileUsage(
  tx: DrizzleConnection,
  {
    userId,
    scope,
    since,
    groupBy,
    coverage,
    timeBucket = 'day',
    limit,
    orderBy = ['model', 'feature', 'organization'],
  }: {
    userId: string;
    scope: ProfileUsageScope;
    since: string | null;
    groupBy: ProfileUsageGrouping;
    coverage: UsageCoverage | null;
    timeBucket?: ProfileUsageTimeBucket;
    /** Maximum number of grouped rows to return. Unbounded when omitted. */
    limit?: number;
    /**
     * Order of the enabled grouping dimensions in the result's ordering. Enabled dimensions
     * omitted here are still grouped, after the listed ones.
     */
    orderBy?: readonly (keyof ProfileUsageGrouping)[];
  }
): Promise<ProfileUsageRow[]> {
  const window = rollupWindow(since, coverage);
  if (!window) return [];
  const segments = planRollupSegments(window, await loadDailyDays(tx, window));

  const conditions = [
    sql`u.user_numeric_id = (SELECT user_numeric_id FROM kilocode_users WHERE id = ${userId})`,
  ];
  if (scope.kind === 'personal') conditions.push(sql`u.organization_numeric_id IS NULL`);
  if (scope.kind === 'organization') {
    conditions.push(
      sql`u.organization_numeric_id = (SELECT organization_numeric_id FROM organizations WHERE id = ${scope.organizationId}::uuid)`
    );
  }
  if (scope.kind === 'personal_and_organizations') {
    const organizationIds = [
      ...new Set(scope.organizationIds.map(organizationId => organizationId.toLowerCase())),
    ];
    conditions.push(
      organizationIds.length === 0
        ? sql`u.organization_numeric_id IS NULL`
        : sql`(u.organization_numeric_id IS NULL OR u.organization_numeric_id IN (
            SELECT organization_numeric_id FROM organizations
            WHERE id = ANY(${sql.param(organizationIds)}::uuid[])
          ))`
    );
  }
  const { from } = usageSourceSql({ rollup: segments, live: null }, () => conditions);

  // Each dimension as the id column it groups by, then how its label is selected and joined.
  const dimensionDefinitions: Record<
    keyof ProfileUsageGrouping,
    { enabled: boolean; id: SQL; label: SQL; join: SQL }
  > = {
    model: {
      enabled: groupBy.model !== undefined,
      id: sql`${groupBy.model === 'served' ? sql`u.model_id` : sql`COALESCE(u.requested_model_id, u.model_id)`} AS model_id`,
      label: sql`m.usage_model AS model`,
      join: sql`LEFT JOIN usage_model m ON m.usage_model_id = agg.model_id`,
    },
    feature: {
      enabled: groupBy.feature === true,
      id: sql`u.feature_id AS feature_id`,
      label: sql`f.feature AS feature`,
      join: sql`LEFT JOIN feature f ON f.feature_id = agg.feature_id`,
    },
    organization: {
      enabled: groupBy.organization === true,
      id: sql`u.organization_numeric_id`,
      label: sql`CASE
        WHEN agg.organization_numeric_id IS NULL THEN NULL
        WHEN o.id IS NULL THEN 'Unknown organization #' || agg.organization_numeric_id
        ELSE o.name || ' (' || o.id::text || ')'
      END AS organization`,
      join: sql`LEFT JOIN organizations o ON o.organization_numeric_id = agg.organization_numeric_id`,
    },
  };
  const dimensions = Object.keys(dimensionDefinitions) as (keyof ProfileUsageGrouping)[];
  const indexedByOrder = orderBy
    .map((dimension, index) => ({ dimension, index }))
    .filter(({ dimension }) => dimensions.includes(dimension));
  const orderedDimensions = dimensions
    .filter(dimension => dimensionDefinitions[dimension].enabled)
    .map((dimension, index) => ({
      dimension,
      rank:
        indexedByOrder.find(entry => entry.dimension === dimension)?.index ??
        orderBy.length + index,
    }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ dimension }) => dimension);
  const groups = orderedDimensions.map(dimension => {
    const { id, label, join } = dimensionDefinitions[dimension];
    return { id, label, join };
  });
  const bucketExpr =
    timeBucket === 'total'
      ? sql`NULL::date`
      : timeBucket === 'week'
        ? sql`date_trunc('week', u.hour AT TIME ZONE 'UTC')::date`
        : timeBucket === 'month'
          ? sql`date_trunc('month', u.hour AT TIME ZONE 'UTC')::date`
          : sql`(u.hour AT TIME ZONE 'UTC')::date`;

  const groupColumns = sql.raw(
    Array.from({ length: groups.length + 1 }, (_, i) => String(i + 1)).join(', ')
  );
  const labelOrder = sql.raw(
    Array.from({ length: groups.length }, (_, i) => `, ${i + 2}`).join('')
  );

  const result = await tx.execute<ProfileUsageRow>(sql`
    SELECT
      agg.date,
      ${sql.join(
        groups.map(group => sql`${group.label}, `),
        sql``
      )}
      agg.total_cost::float AS total_cost,
      agg.request_count::float AS request_count,
      agg.total_input_tokens::float AS total_input_tokens,
      agg.total_output_tokens::float AS total_output_tokens,
      agg.total_cache_write_tokens::float AS total_cache_write_tokens,
      agg.total_cache_hit_tokens::float AS total_cache_hit_tokens
    FROM (
      SELECT
        ${bucketExpr} AS date,
        ${sql.join(
          groups.map(group => sql`${group.id}, `),
          sql``
        )}
        SUM(u.cost_microdollars) AS total_cost,
        SUM(u.request_count) AS request_count,
        SUM(u.input_tokens) AS total_input_tokens,
        SUM(u.output_tokens) AS total_output_tokens,
        SUM(u.cache_write_tokens) AS total_cache_write_tokens,
        SUM(u.cache_hit_tokens) AS total_cache_hit_tokens
      FROM ${from}
      GROUP BY ${groupColumns}
    ) agg
    ${sql.join(
      groups.map(group => group.join),
      sql` `
    )}
    ORDER BY 1 DESC${labelOrder}
    ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
  `);
  return result.rows;
}
