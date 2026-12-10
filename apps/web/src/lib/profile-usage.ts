import { sql, type SQL } from 'drizzle-orm';

import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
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
  | { kind: 'organization'; organizationId: string };

/**
 * What a read groups each day by, besides the day: the model requested (falling back to the
 * one served), the model served, or the feature.
 */
export type ProfileUsageDimension = 'requestedModel' | 'servedModel' | 'feature';

export type ProfileUsageRow = {
  date: string;
  model?: string | null;
  feature?: string | null;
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
 * A user's usage per day, and per dimension in `dimensions`, since `since` (all of it when
 * null), newest day first.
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
  tx: DrizzleDatabase,
  {
    userId,
    scope,
    since,
    dimensions,
    coverage,
  }: {
    userId: string;
    scope: ProfileUsageScope;
    since: string | null;
    dimensions: readonly ProfileUsageDimension[];
    coverage: UsageCoverage | null;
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
  const { from } = usageSourceSql({ rollup: segments, live: null }, () => conditions);

  // Each dimension as the id column it groups by, then how its label is selected and joined.
  const groups: { id: SQL; label: SQL; join: SQL }[] = dimensions.map((dimension, i) => {
    const id = sql.raw(`dimension_${i}`);
    const alias = sql.raw(`d${i}`);
    switch (dimension) {
      case 'requestedModel':
      case 'servedModel':
        return {
          id: sql`${dimension === 'servedModel' ? sql`u.model_id` : sql`COALESCE(u.requested_model_id, u.model_id)`} AS ${id}`,
          label: sql`${alias}.usage_model AS model`,
          join: sql`LEFT JOIN usage_model ${alias} ON ${alias}.usage_model_id = agg.${id}`,
        };
      case 'feature':
        return {
          id: sql`u.feature_id AS ${id}`,
          label: sql`${alias}.feature AS feature`,
          join: sql`LEFT JOIN feature ${alias} ON ${alias}.feature_id = agg.${id}`,
        };
    }
  });
  const groupColumns = sql.raw(
    Array.from({ length: dimensions.length + 1 }, (_, i) => String(i + 1)).join(', ')
  );
  const labelOrder = sql.raw(
    Array.from({ length: dimensions.length }, (_, i) => `, ${i + 2}`).join('')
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
        (u.hour AT TIME ZONE 'UTC')::date AS date,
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
  `);
  return result.rows;
}
