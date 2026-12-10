import { sql, type SQL } from 'drizzle-orm';

import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import type { UsageCoverage } from '@/lib/usage-analytics/coverage';
import { DIMENSION_MAX_LENGTH } from '@/lib/usage-analytics/request-source';
import {
  loadDailyDays,
  planRollupSegments,
  usageSourceSql,
  type HourWindow,
  type RollupSegment,
} from '@/lib/usage-analytics/query';

const HOUR_MS = 60 * 60 * 1000;

// The share of the statement timeout the statements that decide whether to read the rollups
// may use. They only gate an optimization, so they never take the main statement's budget.
const ROLLUP_PLAN_TIMEOUT_SHARE = 0.2;

// Failures of those statements after which reading raw usage only can still answer: statement
// timeout, lock timeout, and a replica's recovery conflict.
const ROLLUP_PLAN_FALLBACK_SQLSTATES: ReadonlySet<string> = new Set(['57014', '55P03', '40001']);

/** Which of a user's usage rows a profile usage read sums. */
export type ProfileUsageScope =
  | { kind: 'personal' }
  | { kind: 'all' }
  | { kind: 'organization'; organizationId: string };

/** Which model a usage row is grouped by: the one requested, falling back to the one served, or the one served. */
export type ProfileUsageModelSource = 'requested' | 'served';

export type ProfileUsageRow = {
  date: string;
  model?: string | null;
  total_cost: number;
  request_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_write_tokens: number;
  total_cache_hit_tokens: number;
};

/**
 * Session time zones in which `DATE(created_at)` is the UTC day, which is how
 * the rollups key their days. Under any other zone the read stays on raw usage.
 */
const UTC_TIME_ZONES: ReadonlySet<string> = new Set([
  'utc',
  'etc/utc',
  'uct',
  'etc/uct',
  'universal',
  'etc/universal',
  'zulu',
  'etc/zulu',
  'gmt',
  'etc/gmt',
  'gmt0',
  'etc/gmt0',
  'gmt+0',
  'etc/gmt+0',
  'gmt-0',
  'etc/gmt-0',
  'greenwich',
  'etc/greenwich',
]);

/**
 * The whole built hours a read takes from the rollups: from the first hour
 * that starts at or after `since`, and not before built coverage starts, to
 * where it ends. Null when that is empty.
 */
export function profileUsageRollupWindow(
  since: string | null,
  coverage: UsageCoverage | null
): HourWindow | null {
  if (!coverage) return null;
  const coverageStartMs = Date.parse(coverage.startDate);
  const sinceHourMs =
    since === null ? coverageStartMs : Math.ceil(Date.parse(since) / HOUR_MS) * HOUR_MS;
  const startMs = Math.max(sinceHourMs, coverageStartMs);
  const endMs = Date.parse(coverage.endDate);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) return null;
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}

type RollupScope = {
  userNumericId: number;
  organizationNumericId: number | null;
  /**
   * The user's organizations whose usage the rollups leave out, so it is read raw: sales demo
   * organizations, and ids with no mapped `organizations` row. Only for `all`.
   */
  rawOrganizationIds: string[];
};

/**
 * The numeric ids the rollups key the scope by, or null when the read must
 * stay on raw usage: the session time zone is not UTC, the user or the
 * organization is unknown, the organization is a sales demo (the rollups
 * leave its usage out), or this snapshot has not recorded every hour of the
 * window, as on a replica behind the one the cached coverage came from.
 */
async function resolveRollupScope(
  tx: Pick<DrizzleDatabase, 'execute'>,
  userId: string,
  scope: ProfileUsageScope,
  window: HourWindow
): Promise<RollupScope | null> {
  const organizationId = scope.kind === 'organization' ? scope.organizationId : null;
  const salesDemo = isSalesDemoSettings(sql.raw('o.settings'));
  const rawOrganizationIds =
    scope.kind === 'all'
      ? // The user's sales demo organizations. The `all` view includes usage in organizations
        // the user has left, which `microdollar_usage_daily` still lists. Naming every sales demo
        // organization instead could plan the raw read as a scan of all the user's usage.
        sql`ARRAY(
          SELECT o.id::text
          FROM organizations o
          WHERE ${salesDemo}
            AND (
              o.id IN (SELECT organization_id FROM organization_memberships WHERE kilo_user_id = ${userId})
              OR o.id IN (
                SELECT organization_id
                FROM microdollar_usage_daily
                WHERE kilo_user_id = ${userId} AND organization_id IS NOT NULL
              )
            )
        ) || ARRAY(
          -- Usage of an organization without a mapped row, which the hourly rollup skips.
          SELECT DISTINCT d.organization_id::text
          FROM microdollar_usage_daily d
          WHERE d.kilo_user_id = ${userId}
            AND d.organization_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM organizations o
              WHERE o.id = d.organization_id AND o.organization_numeric_id IS NOT NULL
            )
        )`
      : sql`ARRAY[]::text[]`;
  const result = await tx.execute<{
    time_zone: string;
    user_numeric_id: number | null;
    organization_numeric_id: number | null;
    raw_organization_ids: string[];
    built_hours: number;
  }>(sql`
    SELECT
      current_setting('TimeZone') AS time_zone,
      (SELECT user_numeric_id FROM kilocode_users WHERE id = ${userId}) AS user_numeric_id,
      (
        SELECT o.organization_numeric_id
        FROM organizations o
        WHERE o.id = ${organizationId}::uuid AND NOT ${salesDemo}
      ) AS organization_numeric_id,
      ${rawOrganizationIds} AS raw_organization_ids,
      (
        SELECT count(*)::int
        FROM usage_hourly_hours
        WHERE hour >= ${window.start}::timestamptz AND hour < ${window.end}::timestamptz
      ) AS built_hours
  `);
  const [row] = result.rows;
  if (!row || !UTC_TIME_ZONES.has(row.time_zone.toLowerCase())) return null;
  if (row.user_numeric_id === null) return null;
  if (organizationId !== null && row.organization_numeric_id === null) return null;
  const windowHours = (Date.parse(window.end) - Date.parse(window.start)) / HOUR_MS;
  if (row.built_hours !== windowHours) return null;
  return {
    userNumericId: row.user_numeric_id,
    organizationNumericId: row.organization_numeric_id,
    rawOrganizationIds: row.raw_organization_ids,
  };
}

function andSql(conditions: SQL[]): SQL {
  return sql.join(conditions, sql` AND `);
}

/**
 * One group per day (and model) of raw usage rows in the scope that match `conditions`.
 * `truncateModel` cuts the model to the length the rollups store, so a read that combines raw
 * and rollup rows labels a long model the same way in both.
 */
function rawUsageSql(
  userId: string,
  scope: ProfileUsageScope,
  groupByModel: boolean,
  modelSource: ProfileUsageModelSource,
  conditions: SQL[],
  { truncateModel = false }: { truncateModel?: boolean } = {}
): SQL {
  const model =
    modelSource === 'served' ? sql`mu.model` : sql`COALESCE(mu.requested_model, mu.model)`;
  const where = [sql`mu.kilo_user_id = ${userId}`, ...conditions];
  if (scope.kind === 'personal') where.push(sql`mu.organization_id IS NULL`);
  if (scope.kind === 'organization') where.push(sql`mu.organization_id = ${scope.organizationId}`);
  return sql`
    SELECT
      DATE(mu.created_at) AS date,
      ${groupByModel ? sql`${truncateModel ? sql`left(${model}, ${DIMENSION_MAX_LENGTH})` : model} AS model,` : sql``}
      SUM(mu.cost) AS total_cost,
      COUNT(*) AS request_count,
      SUM(mu.input_tokens) AS total_input_tokens,
      SUM(mu.output_tokens) AS total_output_tokens,
      SUM(mu.cache_write_tokens) AS total_cache_write_tokens,
      SUM(mu.cache_hit_tokens) AS total_cache_hit_tokens
    FROM microdollar_usage mu
    WHERE ${andSql(where)}
    GROUP BY ${groupByModel ? sql`1, 2` : sql`1`}`;
}

/**
 * The same groups from rollup runs. Rows carry the requested and served
 * model as `usage_model` ids, so they are grouped by id and labelled after.
 */
function rollupUsageSql(
  segments: readonly RollupSegment[],
  scope: ProfileUsageScope,
  ids: RollupScope,
  groupByModel: boolean,
  modelSource: ProfileUsageModelSource
): SQL {
  const modelId =
    modelSource === 'served' ? sql`u.model_id` : sql`COALESCE(u.requested_model_id, u.model_id)`;
  const conditions = [sql`u.user_numeric_id = ${ids.userNumericId}`];
  if (scope.kind === 'personal') conditions.push(sql`u.organization_numeric_id IS NULL`);
  if (scope.kind === 'organization') {
    conditions.push(sql`u.organization_numeric_id = ${ids.organizationNumericId}`);
  }
  const { from } = usageSourceSql({ rollup: segments, live: null }, () => conditions);
  return sql`
    SELECT
      agg.date,
      ${groupByModel ? sql`model.usage_model AS model,` : sql``}
      agg.total_cost,
      agg.request_count,
      agg.total_input_tokens,
      agg.total_output_tokens,
      agg.total_cache_write_tokens,
      agg.total_cache_hit_tokens
    FROM (
      SELECT
        (u.hour AT TIME ZONE 'UTC')::date AS date,
        ${groupByModel ? sql`${modelId} AS model_id,` : sql``}
        SUM(u.cost_microdollars) AS total_cost,
        SUM(u.request_count) AS request_count,
        SUM(u.input_tokens) AS total_input_tokens,
        SUM(u.output_tokens) AS total_output_tokens,
        SUM(u.cache_write_tokens) AS total_cache_write_tokens,
        SUM(u.cache_hit_tokens) AS total_cache_hit_tokens
      FROM ${from}
      GROUP BY ${groupByModel ? sql`1, 2` : sql`1`}
    ) agg
    ${groupByModel ? sql`LEFT JOIN usage_model model ON model.usage_model_id = agg.model_id` : sql``}`;
}

type RollupPlan = { ids: RollupScope; segments: RollupSegment[] };

/**
 * The rollup runs and ids a read uses, or null when it reads raw usage only. The statements
 * that decide it run in a savepoint under a share of `timeoutMs`; when one times out or
 * conflicts with recovery, the read falls back to raw usage instead of failing.
 */
async function planRollupRead(
  tx: DrizzleDatabase,
  userId: string,
  scope: ProfileUsageScope,
  window: HourWindow,
  timeoutMs: number
): Promise<RollupPlan | null> {
  // A 0 timeout is no timeout, so a positive one is never rounded down to it.
  const planTimeoutMs =
    timeoutMs === 0 ? 0 : Math.max(1, Math.trunc(timeoutMs * ROLLUP_PLAN_TIMEOUT_SHARE));
  try {
    return await tx.transaction(async savepoint => {
      await savepoint.execute(sql.raw(`SET LOCAL statement_timeout = '${planTimeoutMs}'`));
      const ids = await resolveRollupScope(savepoint, userId, scope, window);
      if (!ids) return null;
      return { ids, segments: planRollupSegments(window, await loadDailyDays(savepoint, window)) };
    });
  } catch (error) {
    const code = getPostgresErrorCode(error);
    if (code === null || !ROLLUP_PLAN_FALLBACK_SQLSTATES.has(code)) throw error;
    console.log(
      JSON.stringify({
        type: 'profile_usage_rollup_fallback',
        route: 'profile/usage',
        postgresCode: code,
      })
    );
    return null;
  } finally {
    // A released savepoint keeps its `SET LOCAL`; the main statement gets the whole timeout.
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeoutMs}'`));
  }
}

/**
 * A user's usage per day, and per model with `groupByModel`, since `since`
 * (all of it when null), newest day first.
 *
 * Built hours from `since` on are summed from the rollups, whole UTC days
 * from `usage_daily` where it is current and the other hours from
 * `usage_hourly`. Raw usage supplies the rest: the part of `since`'s hour
 * after it, history before built coverage, and every row from where built
 * coverage ends, so the newest usage counts without the rollup's build lag.
 * The rollup window is split from the raw ranges at whole hours, so no row is
 * read twice. Usage the rollups leave out, of sales demo organizations and of
 * organizations without a mapped row, is read raw.
 *
 * Run it in one snapshot, so the hours, days and rows read agree.
 */
export async function readProfileUsage(
  tx: DrizzleDatabase,
  {
    userId,
    scope,
    since,
    groupByModel,
    modelSource = 'requested',
    coverage,
    timeoutMs,
  }: {
    userId: string;
    scope: ProfileUsageScope;
    since: string | null;
    groupByModel: boolean;
    modelSource?: ProfileUsageModelSource;
    coverage: UsageCoverage | null;
    timeoutMs: number;
  }
): Promise<ProfileUsageRow[]> {
  const sinceConditions = since === null ? [] : [sql`mu.created_at >= ${since}::timestamptz`];
  const window = profileUsageRollupWindow(since, coverage);
  const plan = window && (await planRollupRead(tx, userId, scope, window, timeoutMs));
  let branches: SQL[];
  if (!window || !plan) {
    branches = [rawUsageSql(userId, scope, groupByModel, modelSource, sinceConditions)];
  } else {
    const start = sql`${window.start}::timestamptz`;
    const end = sql`${window.end}::timestamptz`;
    const raw = (conditions: SQL[]) =>
      rawUsageSql(userId, scope, groupByModel, modelSource, conditions, { truncateModel: true });
    branches = [
      raw([...sinceConditions, sql`mu.created_at < ${start}`]),
      rollupUsageSql(plan.segments, scope, plan.ids, groupByModel, modelSource),
      raw([sql`mu.created_at >= ${end}`]),
    ];
    if (plan.ids.rawOrganizationIds.length > 0) {
      branches.push(
        raw([
          sql`mu.organization_id = ANY(${sql.param(plan.ids.rawOrganizationIds)}::uuid[])`,
          sql`mu.created_at >= ${start}`,
          sql`mu.created_at < ${end}`,
        ])
      );
    }
  }

  const result = await tx.execute<ProfileUsageRow>(sql`
    SELECT
      usage_rows.date,
      ${groupByModel ? sql`usage_rows.model,` : sql``}
      SUM(usage_rows.total_cost)::float AS total_cost,
      SUM(usage_rows.request_count)::float AS request_count,
      SUM(usage_rows.total_input_tokens)::float AS total_input_tokens,
      SUM(usage_rows.total_output_tokens)::float AS total_output_tokens,
      SUM(usage_rows.total_cache_write_tokens)::float AS total_cache_write_tokens,
      SUM(usage_rows.total_cache_hit_tokens)::float AS total_cache_hit_tokens
    FROM (${sql.join(branches, sql` UNION ALL `)}) usage_rows
    GROUP BY ${groupByModel ? sql`1, 2` : sql`1`}
    ORDER BY ${groupByModel ? sql`1 DESC, 2` : sql`1 DESC`}
  `);
  return result.rows;
}
