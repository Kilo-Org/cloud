import { sql, type SQL } from 'drizzle-orm';

import { USAGE_ROLLUP_COLUMNS, USAGE_ROLLUP_LIVE_TEXT_COLUMNS } from '@kilocode/db';
import { BENCHMARK_PROJECT_PREFIX } from '@kilocode/auto-routing-contracts';
import {
  BYOK_PRIVATE_PROVIDER_ID_PREFIX,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE,
} from '@kilocode/db/schema-types';
import { PRODUCT_BOT_TYPES, productBotUserId } from '@kilocode/uts-contracts';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { usageModelSql } from '@/lib/reported-model-sql';
import {
  RENAMED_FEATURES,
  rawFeatureNamesFor,
  UNKNOWN_FEATURE,
} from '@/lib/usage-analytics/canonical-features';
import {
  CANONICAL_INFERENCE_PROVIDER_IDS,
  canonicalInferenceProviderId,
  PRIVATE_INFERENCE_PROVIDER,
  UNKNOWN_INFERENCE_PROVIDER,
} from '@/lib/public-inference-provider';
import type { UsageCoverage } from '@/lib/usage-analytics/coverage';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import type {
  BreakdownDimension,
  CostSource,
  Granularity,
  Metric,
  UsageAnalyticsFilters,
} from '@/routers/usage-analytics-schemas';

// ---------------------------------------------------------------------------
// Query window
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

function floorUtcDayMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function ceilUtcDayMs(ms: number): number {
  const floor = floorUtcDayMs(ms);
  return floor === ms ? ms : floor + DAY_MS;
}

function floorUtcMonthMs(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function ceilUtcMonthMs(ms: number): number {
  const floor = floorUtcMonthMs(ms);
  if (floor === ms) return ms;
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/** A half-open `[start, end)` window over `usage_hourly.hour`, as ISO strings. */
export type HourWindow = { start: string; end: string };

/**
 * The `usage_hourly` window a request reads, or null when it is empty.
 *
 * Hourly requests read their exact window. Day and week requests widen it to
 * whole UTC days, and month requests to whole UTC months, as the Snowflake
 * daily rollup did. The result is then clamped to the readable coverage, so a
 * request never reads history that is not built, or only partly built, and
 * cannot be read live either.
 */
export function resolveHourWindow(
  filters: Pick<UsageAnalyticsFilters, 'startDate' | 'endDate' | 'granularity'>,
  coverage: UsageCoverage
): HourWindow | null {
  let startMs = Date.parse(filters.startDate);
  let endMs = Date.parse(filters.endDate);
  if (filters.granularity === 'day' || filters.granularity === 'week') {
    startMs = floorUtcDayMs(startMs);
    endMs = ceilUtcDayMs(endMs);
  } else if (filters.granularity === 'month') {
    startMs = floorUtcMonthMs(startMs);
    endMs = ceilUtcMonthMs(endMs);
  }
  startMs = Math.max(startMs, Date.parse(coverage.startDate));
  endMs = Math.min(endMs, Date.parse(coverage.endDate));
  if (startMs >= endMs) return null;
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}

const HOUR_MS = 60 * 60 * 1000;

function ceilUtcHourMs(ms: number): number {
  return Math.ceil(ms / HOUR_MS) * HOUR_MS;
}

/**
 * The window a sales demo organization's live usage is read over: built history
 * starts at `USAGE_HOURLY_START`, and it ends after the current UTC day. The
 * demo reset seeds the whole of today at once, across all of its hours, and
 * the demo's daily limits already count it, so day buckets show all of it. An
 * hour read still ends at its own `endDate`.
 */
export function liveUsageCoverage(nowMs: number): UsageCoverage {
  return {
    startDate: USAGE_HOURLY_START,
    endDate: new Date(floorUtcDayMs(nowMs) + DAY_MS).toISOString(),
  };
}

/**
 * What a read of a scope that is not a sales demo covers: the `built` rollup
 * coverage, then the hours after `builtEnd`, which are not built yet and are
 * read live, through the end of the current UTC hour. So the newest usage
 * shows without the rollup's build lag. With nothing built, as where the
 * rollup does not run, every hour from `USAGE_HOURLY_START` is read live.
 *
 * `maxLiveMs` caps the hours read live. A live read scans all usage in its
 * hours, so a rollup that stalls for long would otherwise make every read
 * time out instead of showing slightly stale usage.
 */
export function rollupReadCoverage(
  built: UsageCoverage | null,
  nowMs: number,
  { maxLiveMs = null }: { maxLiveMs?: number | null } = {}
): { coverage: UsageCoverage; builtEnd: string } {
  const builtEnd = built?.endDate ?? USAGE_HOURLY_START;
  const builtEndMs = Date.parse(builtEnd);
  const liveEndMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
  const cappedEndMs = maxLiveMs === null ? liveEndMs : Math.min(liveEndMs, builtEndMs + maxLiveMs);
  const endMs = Math.max(cappedEndMs, builtEndMs);
  return {
    coverage: {
      startDate: built?.startDate ?? USAGE_HOURLY_START,
      endDate: new Date(endMs).toISOString(),
    },
    builtEnd,
  };
}

/**
 * Splits a window at `builtEnd`, an hour, into the part the rollups hold and
 * the part after it, which is read live. Either is null when it is empty.
 */
export function splitAtBuiltEnd(
  window: HourWindow,
  builtEnd: string
): { built: HourWindow | null; unbuilt: HourWindow | null } {
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  const builtEndMs = Date.parse(builtEnd);
  const builtUntilMs = Math.min(endMs, builtEndMs);
  const unbuiltFromMs = Math.max(startMs, builtEndMs);
  return {
    built:
      startMs < builtUntilMs
        ? { start: window.start, end: new Date(builtUntilMs).toISOString() }
        : null,
    unbuilt:
      unbuiltFromMs < endMs
        ? { start: new Date(unbuiltFromMs).toISOString(), end: window.end }
        : null,
  };
}

// ---------------------------------------------------------------------------
// Row sources
// ---------------------------------------------------------------------------

/**
 * A half-open `[start, end)` run read from one rollup table, as ISO strings:
 * on UTC hours for `usage_hourly`, on UTC days for `usage_daily`.
 */
export type RollupSegment = { table: 'usage_hourly' | 'usage_daily'; start: string; end: string };

/**
 * The text ids that narrow a live read of unbuilt hours to the raw usage a
 * scope can match, so it scans by indexed columns: the scope's organizations,
 * its user, or both. The scope conditions still decide which rows match.
 */
export type LiveScope =
  | { organizationIds: readonly string[]; userId: string | null }
  | { organizationIds: null; userId: string };

/**
 * Raw usage read live. `sales-demo` reads the usage of the given sales demo
 * organizations, which the rollups leave out and only those organizations'
 * reads may use. `unbuilt` reads the hours the rollups have not built yet,
 * and leaves out what the rollups do: sales demo usage, and usage of an
 * organization missing from `organizations`.
 */
export type LiveRows =
  | { kind: 'sales-demo'; window: HourWindow; organizationIds: readonly string[] }
  | { kind: 'unbuilt'; window: HourWindow; scope: LiveScope };

/** The rows a read groups: runs of `usage_hourly` and `usage_daily`, then raw usage. */
export type UsageRows = { rollup: readonly RollupSegment[]; live: LiveRows | null };

/** How a row source stores dimensions: the rollups as lookup ids, raw usage partly as text. */
export type UsageReadMode = 'rollup' | 'live';

/**
 * A read's row source as a `FROM` item aliased `u`, and which row sources it
 * unions: `mixed` holds both rollup rows and live rows.
 */
export type UsageSource = { from: SQL; mode: UsageReadMode | 'mixed' };

/**
 * Splits a rollup window into the whole UTC days in `dailyDays`, read from
 * `usage_daily`, and the hours around them, read from `usage_hourly`. Adjacent
 * runs of the same table are merged, so a window with no daily day is a single
 * `usage_hourly` run.
 */
export function planRollupSegments(
  window: HourWindow,
  dailyDays: ReadonlySet<string>
): RollupSegment[] {
  const segments: RollupSegment[] = [];
  const push = (table: RollupSegment['table'], startMs: number, endMs: number) => {
    if (startMs >= endMs) return;
    const last = segments.at(-1);
    if (last && last.table === table && Date.parse(last.end) === startMs) {
      last.end = new Date(endMs).toISOString();
    } else {
      segments.push({
        table,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
      });
    }
  };
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  let cursorMs = startMs;
  for (let dayMs = ceilUtcDayMs(startMs); dayMs + DAY_MS <= endMs; dayMs += DAY_MS) {
    if (!dailyDays.has(new Date(dayMs).toISOString().slice(0, 10))) continue;
    push('usage_hourly', cursorMs, dayMs);
    push('usage_daily', dayMs, dayMs + DAY_MS);
    cursorMs = dayMs + DAY_MS;
  }
  push('usage_hourly', cursorMs, endMs);
  return segments;
}

/**
 * The whole UTC days in `window` that `usage_daily` holds as they are now
 * built, as `YYYY-MM-DD`: recorded in `usage_daily_days`, with all 24 hours
 * recorded, and built after the latest build of any of those hours. A day whose
 * hour was rebuilt since is left out until the daily rollup rebuilds it, so a
 * daily read sums the same rows as the hourly one. Read it in the snapshot
 * the rows are read in, since a day's rows and its record commit together and
 * a later rebuild of one of its hours would make the day stale.
 */
export async function loadDailyDays(
  db: Pick<DrizzleDatabase, 'execute'>,
  window: HourWindow
): Promise<Set<string>> {
  const firstDayMs = ceilUtcDayMs(Date.parse(window.start));
  const endDayMs = floorUtcDayMs(Date.parse(window.end));
  if (firstDayMs >= endDayMs) return new Set();
  const start = new Date(firstDayMs).toISOString();
  const end = new Date(endDayMs).toISOString();
  const result = await db.execute<{ day: string }>(sql`
    SELECT to_char(days.day, 'YYYY-MM-DD') AS day
    FROM usage_daily_days AS days
    JOIN (
      SELECT (hour AT TIME ZONE 'UTC')::date AS day, count(*) AS hours, max(built_at) AS built_at
      FROM usage_hourly_hours
      WHERE hour >= ${start}::timestamptz AND hour < ${end}::timestamptz
      GROUP BY 1
    ) AS hours ON hours.day = days.day
    WHERE days.day >= ${start.slice(0, 10)}::date
      AND days.day < ${end.slice(0, 10)}::date
      AND hours.hours = 24
      AND days.hours_built_at >= hours.built_at
  `);
  return new Set(result.rows.map(row => row.day));
}

const ROLLUP_COLUMNS = sql.raw(USAGE_ROLLUP_COLUMNS.map(column => `u.${column}`).join(', '));

/**
 * The text dimensions of a live row, which a rollup row stores as lookup ids.
 * Every row source carries them after `ROLLUP_COLUMNS`, as NULL on rollup
 * rows, so rollup and live rows can be read as one union.
 */
const LIVE_TEXT_COLUMNS = USAGE_ROLLUP_LIVE_TEXT_COLUMNS;
const NULL_LIVE_TEXT_COLUMNS = sql.raw(
  LIVE_TEXT_COLUMNS.map(column => `NULL::text AS ${column}`).join(', ')
);
const LIVE_TEXT_COLUMNS_SQL = sql.raw(LIVE_TEXT_COLUMNS.map(column => `u.${column}`).join(', '));

function andSql(conditions: SQL[]): SQL {
  return conditions.length === 0 ? sql`true` : sql.join(conditions, sql` AND `);
}

/** One rollup run's rows, with a `usage_daily` day read as the hour it starts at. */
function rollupSegmentSql(segment: RollupSegment, conditions: SQL[]): SQL {
  if (segment.table === 'usage_hourly') {
    return sql`
      SELECT u.hour, ${ROLLUP_COLUMNS}, ${NULL_LIVE_TEXT_COLUMNS}
      FROM usage_hourly u
      WHERE ${andSql([
        sql`u.hour >= ${segment.start}::timestamptz`,
        sql`u.hour < ${segment.end}::timestamptz`,
        ...conditions,
      ])}`;
  }
  return sql`
    SELECT (u.day::timestamp AT TIME ZONE 'UTC') AS hour, ${ROLLUP_COLUMNS}, ${NULL_LIVE_TEXT_COLUMNS}
    FROM usage_daily u
    WHERE ${andSql([
      sql`u.day >= ${segment.start.slice(0, 10)}::date`,
      sql`u.day < ${segment.end.slice(0, 10)}::date`,
      ...conditions,
    ])}`;
}

/**
 * Raw usage, one row per usage call, with the columns of `usage_hourly` and
 * `LIVE_TEXT_COLUMNS`. Dimensions and measures are mapped the way the hourly
 * rollup maps them (`usageHourlyRequestSource`), except that model, provider
 * and project stay text, with NULL ids, since a live read cannot add values to
 * their lookup tables.
 *
 * A `sales-demo` read joins only sales demo organizations, so no other
 * organization's usage is ever read for it. Seeded demo metadata has no
 * `created_at`, so it is matched on its id alone. An `unbuilt` read leaves out
 * the usage the hourly rollup leaves out, so it matches a later build.
 */
function liveRowsSql(rows: LiveRows): SQL {
  // A rollup read counts the hours that start in its window, so an hour read
  // with a bound inside an hour counts the usage of `[ceil(start), ceil(end))`.
  const start = new Date(ceilUtcHourMs(Date.parse(rows.window.start))).toISOString();
  const end = new Date(ceilUtcHourMs(Date.parse(rows.window.end))).toISOString();
  const requests = usageHourlyRequestSource(start, end, {
    metadataById: rows.kind === 'sales-demo',
  });
  const salesDemo = isSalesDemoSettings(sql.raw('o.settings'));
  const organizationIn = (ids: readonly string[]) =>
    sql`r.organization_id = ANY(${sql.param([...ids])}::uuid[])`;
  let organizationsJoin: SQL;
  const conditions: SQL[] = [];
  if (rows.kind === 'sales-demo') {
    organizationsJoin = sql`JOIN organizations o ON o.id = r.organization_id AND ${salesDemo}`;
    conditions.push(organizationIn(rows.organizationIds));
  } else {
    organizationsJoin = sql`LEFT JOIN organizations o ON o.id = r.organization_id`;
    conditions.push(
      sql`(r.organization_id IS NULL OR (o.organization_numeric_id IS NOT NULL AND NOT ${salesDemo}))`
    );
    if (rows.scope.organizationIds) conditions.push(organizationIn(rows.scope.organizationIds));
    if (rows.scope.userId !== null) conditions.push(sql`r.kilo_user_id = ${rows.scope.userId}`);
  }
  return sql`
    SELECT
      r.created_at AS hour,
      usage_user.user_numeric_id,
      o.organization_numeric_id,
      NULL::integer AS model_id,
      NULL::integer AS requested_model_id,
      r.auto_model_id,
      NULL::integer AS provider_id,
      NULL::integer AS inference_provider_id,
      r.feature_id,
      r.mode_id,
      NULL::integer AS project_id,
      r.model,
      r.requested_model,
      r.provider,
      r.inference_provider,
      r.project,
      r.is_user_byok,
      r.is_free,
      r.input_tokens,
      r.output_tokens,
      r.cache_write_tokens,
      r.cache_hit_tokens,
      r.cost_microdollars,
      COALESCE(r.market_cost, 0) AS market_cost_microdollars,
      COALESCE(round(r.latency)::bigint, 0) AS latency_ms_sum,
      COALESCE(round(r.generation_time)::bigint, 0) AS generation_time_ms_sum,
      1 AS request_count,
      CASE WHEN r.has_error THEN 1 ELSE 0 END AS error_count,
      CASE WHEN r.cancelled THEN 1 ELSE 0 END AS cancelled_count,
      CASE WHEN r.latency IS NULL THEN 0 ELSE 1 END AS latency_count,
      CASE WHEN r.generation_time IS NULL THEN 0 ELSE 1 END AS generation_time_count
    FROM (${requests}) r
    ${organizationsJoin}
    LEFT JOIN kilocode_users usage_user ON usage_user.id = r.kilo_user_id
    WHERE ${andSql(conditions)}`;
}

/**
 * The rows a read groups, as a `FROM` item aliased `u` with the columns of
 * `usage_hourly` and `LIVE_TEXT_COLUMNS`, narrowed by `conditions`, which are
 * built for each row source's mode and may only name `u` columns.
 */
export function usageSourceSql(
  rows: UsageRows,
  conditions: (mode: UsageReadMode) => SQL[]
): UsageSource {
  const branches = rows.rollup.map(segment => rollupSegmentSql(segment, conditions('rollup')));
  if (rows.live) {
    branches.push(sql`
      SELECT u.hour, ${ROLLUP_COLUMNS}, ${LIVE_TEXT_COLUMNS_SQL}
      FROM (${liveRowsSql(rows.live)}) u
      WHERE ${andSql(conditions('live'))}`);
  }
  if (branches.length === 0) throw new Error('A usage read needs at least one row source');
  const mode = !rows.live ? 'rollup' : rows.rollup.length === 0 ? 'live' : 'mixed';
  return { mode, from: sql`(${sql.join(branches, sql` UNION ALL `)}) u` };
}

/**
 * Builds a read's row source from its planned rows and conditions, as
 * `usageSourceSql` does. A source may add columns after those of
 * `usageSourceSql` for its own dimensions.
 */
export type UsageRowSource = typeof usageSourceSql;

// ---------------------------------------------------------------------------
// Text <-> numeric user and organization ids
// ---------------------------------------------------------------------------

export type NumericIds = {
  users: ReadonlyMap<string, number>;
  organizations: ReadonlyMap<string, number>;
  /** The scope's bot accounts, resolved only for a request that filters by account type. */
  bots?: readonly number[];
};

/** The text user ids and organization ids a request's scope and filters name. */
export function scopeIdsToResolve(
  filters: UsageAnalyticsFilters,
  ctxUserId: string,
  accessibleOrganizationIds: readonly string[] = []
): { userIds: string[]; organizationIds: string[] } {
  const userIds = new Set([...(filters.userIds ?? []), ...(filters.excludedUserIds ?? [])]);
  const multiOrg = (filters.organizationIds?.length ?? 0) > 0;
  if (!multiOrg && (!filters.organizationId || filters.viewAs === 'self')) userIds.add(ctxUserId);
  const organizationIds = new Set(
    multiOrg
      ? (filters.organizationIds ?? [])
      : filters.organizationId
        ? [filters.organizationId]
        : filters.personalScope === 'include-orgs'
          ? accessibleOrganizationIds
          : []
  );
  return { userIds: [...userIds], organizationIds: [...organizationIds] };
}

/** The text ids that narrow a live read of a request's scope, as `scopeConditions` scopes it. */
export function liveScopeOf(filters: UsageAnalyticsFilters, ctxUserId: string): LiveScope {
  if (filters.organizationIds && filters.organizationIds.length > 0) {
    return { organizationIds: filters.organizationIds, userId: null };
  }
  if (filters.organizationId) {
    return {
      organizationIds: [filters.organizationId],
      userId: filters.viewAs === 'self' ? ctxUserId : null,
    };
  }
  return { organizationIds: null, userId: ctxUserId };
}

/** Maps text user and organization ids to their numeric ids in one query. Unknown ids are left out. */
export async function resolveNumericIds(
  db: DrizzleDatabase,
  { userIds, organizationIds }: { userIds: string[]; organizationIds: string[] }
): Promise<NumericIds> {
  const users = new Map<string, number>();
  const organizations = new Map<string, number>();
  if (userIds.length === 0 && organizationIds.length === 0) return { users, organizations };
  const result = await db.execute<{
    kind: 'user' | 'organization';
    id: string;
    numeric_id: number;
  }>(
    sql`
      SELECT 'user' AS kind, id, user_numeric_id AS numeric_id
      FROM kilocode_users
      WHERE id = ANY(${sql.param(userIds)}::text[])
      UNION ALL
      SELECT 'organization' AS kind, id::text, organization_numeric_id AS numeric_id
      FROM organizations
      WHERE id = ANY(${sql.param(organizationIds)}::uuid[])
    `
  );
  for (const row of result.rows) {
    (row.kind === 'user' ? users : organizations).set(row.id, row.numeric_id);
  }
  return { users, organizations };
}

/**
 * The numeric ids of the bot accounts that can have usage in the organizations.
 * Removed members, deleted service accounts and product bots are included, so
 * their past usage still counts as bot usage. Retired internal bots are not:
 * retiring one deletes its membership without a record, and finding them would
 * scan every blocked account. They only have usage in the Kilo organization.
 */
export async function resolveBotNumericIds(
  db: Pick<DrizzleDatabase, 'execute'>,
  organizationIds: readonly string[]
): Promise<number[]> {
  const ids = sql`${sql.param([...organizationIds])}::uuid[]`;
  const productBotIds = organizationIds.flatMap(id =>
    PRODUCT_BOT_TYPES.map(type => productBotUserId(id, type))
  );
  const result = await db.execute<{ numeric_id: number }>(sql`
    SELECT user_numeric_id AS numeric_id
    FROM kilocode_users
    WHERE is_bot
      AND id IN (
        SELECT kilo_user_id FROM organization_memberships WHERE organization_id = ANY(${ids})
        UNION
        SELECT kilo_user_id FROM organization_membership_removals WHERE organization_id = ANY(${ids})
        UNION
        SELECT kilo_user_id FROM organization_service_accounts WHERE organization_id = ANY(${ids})
        UNION
        SELECT unnest(${sql.param(productBotIds)}::text[])
      )
  `);
  return result.rows.map(row => row.numeric_id);
}

function numericIdsOf(ids: ReadonlyMap<string, number>, values: readonly string[]): number[] {
  return values.flatMap(value => {
    const id = ids.get(value);
    return id === undefined ? [] : [id];
  });
}

function numericIn(column: SQL, ids: number[]): SQL {
  return sql`${column} = ANY(${sql.param(ids)}::int[])`;
}

function numericNotIn(column: SQL, ids: number[]): SQL {
  return sql`${column} <> ALL(${sql.param(ids)}::int[])`;
}

const USER_COLUMN = sql.raw('u.user_numeric_id');
const ORGANIZATION_COLUMN = sql.raw('u.organization_numeric_id');

/**
 * Scope conditions over numeric ids. Authorization is checked before this
 * runs; this only narrows rows. A text id with no numeric id matches nothing,
 * and usage without an account (a NULL user) never matches a user or
 * organization scope. Returns null when the scope can match no row, such as an
 * organization the replica does not have yet, so callers can skip the query.
 */
export function scopeConditions(
  filters: UsageAnalyticsFilters,
  ctxUserId: string,
  ids: NumericIds,
  accessibleOrganizationIds: readonly string[] = []
): SQL[] | null {
  const conditions: SQL[] = [];
  let matchesNothing = false;
  const requireIn = (column: SQL, numericIds: number[]) => {
    if (numericIds.length === 0) matchesNothing = true;
    conditions.push(numericIn(column, numericIds));
  };
  const addUserFilters = () => {
    conditions.push(sql`${USER_COLUMN} IS NOT NULL`);
    if (filters.userIds && filters.userIds.length > 0) {
      requireIn(USER_COLUMN, numericIdsOf(ids.users, filters.userIds));
    }
    if (filters.excludedUserIds && filters.excludedUserIds.length > 0) {
      conditions.push(numericNotIn(USER_COLUMN, numericIdsOf(ids.users, filters.excludedUserIds)));
    }
    if (filters.accountType) {
      if (!ids.bots) throw new Error('An account type filter needs resolved bot accounts');
      if (filters.accountType === 'bots') requireIn(USER_COLUMN, [...ids.bots]);
      else conditions.push(numericNotIn(USER_COLUMN, [...ids.bots]));
    }
  };

  if (filters.organizationIds && filters.organizationIds.length > 0) {
    requireIn(ORGANIZATION_COLUMN, numericIdsOf(ids.organizations, filters.organizationIds));
    addUserFilters();
  } else if (filters.organizationId) {
    requireIn(ORGANIZATION_COLUMN, numericIdsOf(ids.organizations, [filters.organizationId]));
    if (filters.viewAs === 'self') {
      requireIn(USER_COLUMN, numericIdsOf(ids.users, [ctxUserId]));
    } else {
      addUserFilters();
    }
  } else {
    requireIn(USER_COLUMN, numericIdsOf(ids.users, [ctxUserId]));
    if (filters.personalScope === 'personal-only') {
      conditions.push(sql`${ORGANIZATION_COLUMN} IS NULL`);
    } else {
      const organizationNumericIds = numericIdsOf(ids.organizations, accessibleOrganizationIds);
      if (organizationNumericIds.length === 0) {
        conditions.push(sql`${ORGANIZATION_COLUMN} IS NULL`);
      } else {
        conditions.push(
          sql`(${ORGANIZATION_COLUMN} IS NULL OR ${numericIn(ORGANIZATION_COLUMN, organizationNumericIds)})`
        );
      }
    }
  }
  return matchesNothing ? null : conditions;
}

// ---------------------------------------------------------------------------
// Dimensions
// ---------------------------------------------------------------------------

/** How a dimension maps onto the `u` columns of a row source, and how it is labelled. */
export type UsageDimension = {
  /** `usage_hourly` id column. */
  idColumn: string;
  /** Lookup table, its id column and its value column. */
  table: string;
  tableId: string;
  tableValue: string;
  /** API value for usage with no value, matching the Snowflake rollup. */
  placeholder: string;
  /**
   * The text column of a live row, for a dimension whose lookup ids the hourly
   * rollup adds as it builds: a live read cannot add them, so it groups and
   * filters on the text.
   */
  liveColumn?: string;
  /** The API value of a stored lookup value, when it is not used as stored. */
  canonicalValue?: (value: SQL) => SQL;
};

/**
 * The dimensions a grouped read can group by, by API name. A caller can spread
 * `USAGE_DIMENSIONS` into a registry with more dimensions, read from columns
 * its own row source adds.
 */
export type UsageDimensionRegistry<D extends string> = Readonly<Record<D, UsageDimension>>;

/**
 * How each API dimension maps onto `usage_hourly`. `model` is the requested
 * model, or the served one for routed models (see `usageModelSql`), and `provider` the
 * gateway provider. Placeholders keep the values the Snowflake rollup coalesced
 * missing values to. Feature and inference provider values are canonicalized.
 */
export const USAGE_DIMENSIONS = {
  feature: {
    idColumn: 'feature_id',
    table: 'feature',
    tableId: 'feature_id',
    tableValue: 'feature',
    placeholder: UNKNOWN_FEATURE,
    canonicalValue: canonicalFeatureSql,
  },
  model: {
    idColumn: 'model_id',
    table: 'usage_model',
    tableId: 'usage_model_id',
    tableValue: 'usage_model',
    placeholder: 'unknown',
    liveColumn: 'model',
  },
  autoModel: {
    idColumn: 'auto_model_id',
    table: 'auto_model',
    tableId: 'auto_model_id',
    tableValue: 'auto_model',
    placeholder: '',
  },
  mode: {
    idColumn: 'mode_id',
    table: 'mode',
    tableId: 'mode_id',
    tableValue: 'mode',
    placeholder: 'unknown',
  },
  provider: {
    idColumn: 'provider_id',
    table: 'usage_provider',
    tableId: 'usage_provider_id',
    tableValue: 'usage_provider',
    placeholder: 'unknown',
    liveColumn: 'provider',
  },
  inferenceProvider: {
    idColumn: 'inference_provider_id',
    table: 'usage_provider',
    tableId: 'usage_provider_id',
    tableValue: 'usage_provider',
    placeholder: UNKNOWN_INFERENCE_PROVIDER,
    liveColumn: 'inference_provider',
    canonicalValue: canonicalInferenceProviderSql,
  },
  project: {
    idColumn: 'project_id',
    table: 'usage_project',
    tableId: 'usage_project_id',
    tableValue: 'usage_project',
    placeholder: '',
    liveColumn: 'project',
  },
  user: {
    idColumn: 'user_numeric_id',
    table: 'kilocode_users',
    tableId: 'user_numeric_id',
    tableValue: 'id',
    placeholder: '',
  },
  organization: {
    idColumn: 'organization_numeric_id',
    table: 'organizations',
    tableId: 'organization_numeric_id',
    tableValue: 'id::text',
    placeholder: '',
  },
} as const satisfies UsageDimensionRegistry<BreakdownDimension>;

/** A canonical feature value: renamed features read as their new name. */
function canonicalFeatureSql(value: SQL): SQL {
  if (RENAMED_FEATURES.length === 0) return value;
  const branches = RENAMED_FEATURES.map(([raw, canonical]) => sql`WHEN ${raw} THEN ${canonical}`);
  return sql`CASE ${value} ${sql.join(branches, sql` `)} ELSE ${value} END`;
}

/** The SQL form of `canonicalInferenceProviderId`. */
function canonicalInferenceProviderSql(value: SQL): SQL {
  const ids = JSON.stringify(CANONICAL_INFERENCE_PROVIDER_IDS);
  const privateId = `^\\s*${BYOK_PRIVATE_PROVIDER_ID_PREFIX}${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}\\s*$`;
  return sql`COALESCE(
    CASE WHEN ${value} ~ ${privateId} THEN ${PRIVATE_INFERENCE_PROVIDER} END,
    ${ids}::jsonb ->> regexp_replace(lower(${value}), '[^a-z0-9]', '', 'g'),
    NULLIF(regexp_replace(lower(regexp_replace(${value}, '^\\s+|\\s+$', '', 'g')), '[-_[:space:]]+', '-', 'g'), ''),
    ${UNKNOWN_INFERENCE_PROVIDER}
  )`;
}

/** Raw lookup values an API filter value covers. */
function rawValuesFor(dimension: BreakdownDimension, value: string): string[] {
  return dimension === 'feature' ? rawFeatureNamesFor(value) : [value];
}

// Keep both IDs until after aggregation so normalization runs once per group.
const requestedModelDimension: UsageDimension = {
  ...USAGE_DIMENSIONS.model,
  idColumn: 'requested_model_id',
  liveColumn: 'requested_model',
};

/** The text column a live read groups and filters a dimension on, or undefined when it uses the id. */
function liveTextColumn(def: UsageDimension, mode: UsageReadMode): string | undefined {
  if (mode !== 'live') return undefined;
  return def.liveColumn;
}

/** A dimension's id on a row, or its text for a live read of a text dimension. */
function idSql(def: UsageDimension, mode: UsageReadMode): SQL {
  const column = liveTextColumn(def, mode) ?? def.idColumn;
  return sql.raw(`u.${column}`);
}

/** Whether live rows store a dimension as text rather than as a lookup id. */
function hasLiveText(def: UsageDimension): boolean {
  return liveTextColumn(def, 'live') !== undefined;
}

/** The alias of a dimension's id column in the grouped `agg` CTE. */
function aggIdColumn(def: UsageDimension): SQL {
  return sql.raw(`d_${def.idColumn}`);
}

/** The alias of a dimension's live text column in the grouped `agg` CTE of a mixed source. */
function aggTextColumn(def: UsageDimension): SQL {
  return sql.raw(`t_${def.idColumn}`);
}

/**
 * The `agg` columns a source groups a dimension by: its id, or its text for a
 * live source. A mixed source groups a text dimension by both, since only one
 * is set on a row: the id on rollup rows, the text on live rows.
 */
function aggColumns(def: UsageDimension, mode: UsageSource['mode']): SQL[] {
  if (mode !== 'mixed') return [sql`${idSql(def, mode)} AS ${aggIdColumn(def)}`];
  const id = sql`${idSql(def, 'rollup')} AS ${aggIdColumn(def)}`;
  if (!hasLiveText(def)) return [id];
  return [id, sql`${idSql(def, 'live')} AS ${aggTextColumn(def)}`];
}

function lookupAlias(def: UsageDimension): string {
  return `l_${def.idColumn}`;
}

/** `LEFT JOIN` that labels a dimension's grouped id in the outer query; none for grouped text. */
function lookupJoin(def: UsageDimension, mode: UsageSource['mode']): SQL {
  if (mode === 'live' && hasLiveText(def)) return sql``;
  const alias = lookupAlias(def);
  return sql.raw(
    `LEFT JOIN ${def.table} ${alias} ON ${alias}.${def.tableId} = agg.d_${def.idColumn}`
  );
}

/**
 * Raw text for a grouped dimension. In a mixed source, a group from rollup rows is labelled by
 * its id and a group from live rows by its text.
 */
function groupedValueSql(def: UsageDimension, mode: UsageSource['mode']): SQL {
  const lookupValue = sql.raw(`${lookupAlias(def)}.${def.tableValue}`);
  let value = lookupValue;
  if (hasLiveText(def) && mode === 'live') {
    value = sql`agg.${aggIdColumn(def)}`;
  } else if (hasLiveText(def) && mode === 'mixed') {
    value = sql`COALESCE(${lookupValue}, agg.${aggTextColumn(def)})`;
  }
  return value;
}

function labelSql(def: UsageDimension, mode: UsageSource['mode']): SQL {
  const value = groupedValueSql(def, mode);
  const label =
    def === USAGE_DIMENSIONS.model
      ? usageModelSql(groupedValueSql(requestedModelDimension, mode), value)
      : (def.canonicalValue?.(value) ?? value);
  return sql`COALESCE(${label}, ${def.placeholder})`;
}

/**
 * Rows whose API value of `dimension` is in `values`, or not in it when
 * `exclude` is set. The placeholder matches usage with no value as well as a
 * stored value equal to it, like the Snowflake rollup's COALESCE.
 */
function dimensionFilterSql(
  dimension: BreakdownDimension,
  values: readonly string[],
  exclude: boolean,
  mode: UsageReadMode
): SQL {
  const def: UsageDimension = USAGE_DIMENSIONS[dimension];
  const column = idSql(def, mode);
  if (dimension === 'model') {
    const matches = usageModelSql(idSql(requestedModelDimension, mode), column, {
      values,
      byId: mode === 'rollup',
    });
    return exclude ? sql`NOT ${matches}` : matches;
  }
  // Inference providers have open-ended raw spellings, so their stored values are canonicalized
  // instead of expanding the filter to every raw value.
  const isInferenceProvider = dimension === 'inferenceProvider';
  const accepted = [
    ...new Set(
      isInferenceProvider
        ? values.map(canonicalInferenceProviderId)
        : values.flatMap(value => rawValuesFor(dimension, value))
    ),
  ];
  const stored = (value: SQL) =>
    isInferenceProvider ? canonicalInferenceProviderSql(value) : value;
  const matching = liveTextColumn(def, mode)
    ? sql`${stored(column)} = ANY(${sql.param(accepted)}::text[])`
    : sql`${column} IN (SELECT ${sql.raw(def.tableId)} FROM ${sql.raw(def.table)} WHERE ${stored(sql.raw(def.tableValue))} = ANY(${sql.param(accepted)}::text[]))`;
  const matchesMissing = (isInferenceProvider ? accepted : values).includes(def.placeholder);
  if (exclude) {
    return matchesMissing
      ? sql`(${column} IS NOT NULL AND NOT (${matching}))`
      : sql`(${column} IS NULL OR NOT (${matching}))`;
  }
  return matchesMissing ? sql`(${column} IS NULL OR ${matching})` : matching;
}

const FILTERED_DIMENSIONS = [
  ['feature', 'features', 'excludedFeatures'],
  ['model', 'models', 'excludedModels'],
  ['autoModel', 'autoModels', 'excludedAutoModels'],
  ['mode', 'modes', 'excludedModes'],
  ['provider', 'providers', 'excludedProviders'],
  ['inferenceProvider', 'inferenceProviders', 'excludedInferenceProviders'],
  ['project', 'projects', 'excludedProjects'],
] as const satisfies readonly (readonly [
  BreakdownDimension,
  keyof UsageAnalyticsFilters,
  keyof UsageAnalyticsFilters,
])[];

export function dimensionConditions(filters: UsageAnalyticsFilters, mode: UsageReadMode): SQL[] {
  const conditions: SQL[] = [];
  for (const [dimension, includeKey, excludeKey] of FILTERED_DIMENSIONS) {
    const include = filters[includeKey];
    const exclude = filters[excludeKey];
    if (include && include.length > 0)
      conditions.push(dimensionFilterSql(dimension, include, false, mode));
    if (exclude && exclude.length > 0)
      conditions.push(dimensionFilterSql(dimension, exclude, true, mode));
  }
  // Benchmark charges are a billing category, not a scope widening: this is
  // ANDed with the scope and window, so it only narrows rows the caller may
  // already see. The prefix carries no LIKE metacharacters.
  if (filters.benchmarkProjects) {
    const pattern = `${BENCHMARK_PROJECT_PREFIX} / %`;
    conditions.push(
      liveTextColumn(USAGE_DIMENSIONS.project, mode)
        ? sql`u.project LIKE ${pattern}`
        : sql`u.project_id IN (SELECT usage_project_id FROM usage_project WHERE usage_project LIKE ${pattern})`
    );
  }
  return conditions;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function costColumn(costSource: CostSource): SQL {
  switch (costSource) {
    case 'cost':
      return sql.raw('u.cost_microdollars');
    case 'market':
      return sql.raw('u.market_cost_microdollars');
  }
}

/** Sums of the `usage_hourly` measures under the names the outer query reads. */
export function measureSumsSql(costSource: CostSource): SQL {
  return sql`
    COALESCE(SUM(${costColumn(costSource)}), 0) AS cost,
    COALESCE(SUM(u.request_count), 0) AS request_count,
    COALESCE(SUM(u.error_count), 0) AS error_count,
    COALESCE(SUM(u.cancelled_count), 0) AS cancelled_count,
    COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
    COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
    COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write_tokens,
    COALESCE(SUM(u.cache_hit_tokens), 0) AS cache_hit_tokens,
    COALESCE(SUM(u.latency_ms_sum), 0) AS latency_ms_sum,
    COALESCE(SUM(u.latency_count), 0) AS latency_count,
    COALESCE(SUM(u.generation_time_ms_sum), 0) AS generation_time_ms_sum,
    COALESCE(SUM(u.generation_time_count), 0) AS generation_time_count`;
}

function ratioSql(numerator: SQL, denominator: SQL): SQL {
  return sql`COALESCE((${numerator})::float8 / NULLIF(${denominator}, 0), 0)`;
}

/** A metric over the grouped `agg` rows. `total_tokens` is input plus output tokens. */
export function metricSql(metric: Metric): SQL {
  const sum = (column: string) => sql.raw(`COALESCE(SUM(agg.${column}), 0)`);
  const tokens = sql.raw('COALESCE(SUM(agg.input_tokens + agg.output_tokens), 0)');
  switch (metric) {
    case 'cost':
      return sql`(${sum('cost')})::float8`;
    case 'requests':
      return sql`(${sum('request_count')})::float8`;
    case 'tokens':
      return sql`(${tokens})::float8`;
    case 'inputTokens':
      return sql`(${sum('input_tokens')})::float8`;
    case 'outputTokens':
      return sql`(${sum('output_tokens')})::float8`;
    case 'errorRate':
      return ratioSql(sum('error_count'), sum('request_count'));
    case 'avgLatencyMs':
      return ratioSql(sum('latency_ms_sum'), sum('latency_count'));
    case 'avgGenerationTimeMs':
      return ratioSql(sum('generation_time_ms_sum'), sum('generation_time_count'));
    case 'costPerRequest':
      return ratioSql(sum('cost'), sum('request_count'));
    case 'tokensPerRequest':
      return ratioSql(tokens, sum('request_count'));
    case 'cacheHitRatio':
      return ratioSql(
        sum('cache_hit_tokens'),
        sql.raw('COALESCE(SUM(agg.input_tokens + agg.cache_hit_tokens), 0)')
      );
    case 'outputInputRatio':
      return ratioSql(sum('output_tokens'), sum('input_tokens'));
  }
}

const TRUNC_UNIT: Record<Granularity, string> = {
  hour: 'hour',
  day: 'day',
  // ISO weeks, starting on Monday, as in Snowflake.
  week: 'week',
  month: 'month',
};

/** The column a grouped read labels a dimension in, as `dim_<dimension>`. */
export function dimensionColumn(dimension: string): string {
  return `dim_${dimension}`;
}

type GroupedUsageOptions<D extends string> = {
  source: UsageSource;
  costSource: CostSource;
  granularity: Granularity | null;
  dimensions: readonly D[];
  select: SQL;
  orderBy: SQL;
  limit?: number;
};

/**
 * A grouped read of a usage source: the `agg` CTE groups the source's rows by
 * the bucket and the dimensions' ids, and the outer query labels the ids and
 * regroups by label, because several ids can share one label (feature aliases,
 * a placeholder and a missing value). Lookups then only touch grouped rows.
 *
 * `select` builds the outer select list after the bucket and dimension labels,
 * which come first in that order, so `GROUP BY` can use their positions.
 *
 * `registry` defines the dimensions, `USAGE_DIMENSIONS` unless a caller groups
 * by dimensions of its own.
 */
export function groupedUsageSql(
  options: GroupedUsageOptions<BreakdownDimension> & {
    registry?: UsageDimensionRegistry<BreakdownDimension>;
  }
): SQL;
export function groupedUsageSql<D extends string>(
  options: GroupedUsageOptions<D> & { registry: UsageDimensionRegistry<D> }
): SQL;
export function groupedUsageSql<D extends string>({
  source,
  costSource,
  granularity,
  dimensions,
  select,
  orderBy,
  limit,
  registry = USAGE_DIMENSIONS as UsageDimensionRegistry<string>,
}: GroupedUsageOptions<D> & { registry?: UsageDimensionRegistry<D> }): SQL {
  const innerColumns: SQL[] = [];
  const outerColumns: SQL[] = [];
  if (granularity) {
    const unit = TRUNC_UNIT[granularity];
    const format = granularity === 'hour' ? 'YYYY-MM-DD HH24:MI:SS' : 'YYYY-MM-DD';
    innerColumns.push(sql.raw(`date_trunc('${unit}', u.hour, 'UTC') AS bucket`));
    outerColumns.push(sql.raw(`to_char(agg.bucket AT TIME ZONE 'UTC', '${format}') AS bucket`));
  }
  const joins: SQL[] = [];
  for (const dimension of dimensions) {
    const def = registry[dimension];
    const inputs = def === USAGE_DIMENSIONS.model ? [def, requestedModelDimension] : [def];
    for (const input of inputs) {
      innerColumns.push(...aggColumns(input, source.mode));
      joins.push(lookupJoin(input, source.mode));
    }
    outerColumns.push(
      sql`${labelSql(def, source.mode)} AS ${sql.identifier(dimensionColumn(dimension))}`
    );
  }
  const groupPositions = (count: number) =>
    count === 0
      ? sql``
      : sql.raw(`GROUP BY ${Array.from({ length: count }, (_, i) => i + 1).join(', ')}`);

  return sql`
    WITH agg AS (
      SELECT ${sql.join([...innerColumns, measureSumsSql(costSource)], sql`, `)}
      FROM ${source.from}
      ${groupPositions(innerColumns.length)}
    )
    SELECT ${sql.join([...outerColumns, select], sql`, `)}
    FROM agg
    ${sql.join(joins, sql` `)}
    ${groupPositions(outerColumns.length)}
    ORDER BY ${orderBy}
    ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
  `;
}

export type DashboardUsageOptions = {
  source: UsageSource;
  costSource: CostSource;
  granularity?: Granularity;
  bots?: readonly number[];
  modelLimit?: number;
  featureLimit?: number;
};

/**
 * The usage dashboard's summary, daily (or requested-granularity) series for
 * cost, requests and tokens, and top model and feature breakdowns in one
 * statement. The materialized `agg` CTE scans the source once with GROUPING
 * SETS, then each section reads that single grouped snapshot rather than
 * rescanning the usage rows.
 *
 * Rows are returned as `(section, bucket, name, value, sort)` entries:
 * `summary` names are the measure columns summaryFromRow reads,
 * `timeseries` names are `cost`/`requests`/`tokens` per bucket, and `model` /
 * `feature` names are the breakdown keys ranked by cost.
 */
export function dashboardUsageSql({
  source,
  costSource,
  granularity = 'day',
  bots = [],
  modelLimit = 10,
  featureLimit = 20,
}: DashboardUsageOptions): SQL {
  const unit = TRUNC_UNIT[granularity];
  const format = granularity === 'hour' ? 'YYYY-MM-DD HH24:MI:SS' : 'YYYY-MM-DD';
  const modelColumns = aggColumns(USAGE_DIMENSIONS.model, source.mode);
  const requestedModelColumns = aggColumns(requestedModelDimension, source.mode);
  const featureColumns = aggColumns(USAGE_DIMENSIONS.feature, source.mode);
  const modelAliases = [
    aggIdColumn(USAGE_DIMENSIONS.model),
    ...(source.mode === 'mixed' && hasLiveText(USAGE_DIMENSIONS.model)
      ? [aggTextColumn(USAGE_DIMENSIONS.model)]
      : []),
    aggIdColumn(requestedModelDimension),
    ...(source.mode === 'mixed' && hasLiveText(requestedModelDimension)
      ? [aggTextColumn(requestedModelDimension)]
      : []),
  ];
  const featureAliases = [aggIdColumn(USAGE_DIMENSIONS.feature)];
  const dimensionAliases = [...modelAliases, ...featureAliases];

  const summaryValues: SQL[] = (
    [
      ['cost', sql`agg.cost`],
      ['request_count', sql`agg.request_count`],
      ['error_count', sql`agg.error_count`],
      ['cancelled_count', sql`agg.cancelled_count`],
      ['input_tokens', sql`agg.input_tokens`],
      ['output_tokens', sql`agg.output_tokens`],
      ['cache_write_tokens', sql`agg.cache_write_tokens`],
      ['cache_hit_tokens', sql`agg.cache_hit_tokens`],
      ['latency_ms_sum', sql`agg.latency_ms_sum`],
      ['latency_count', sql`agg.latency_count`],
      ['generation_time_ms_sum', sql`agg.generation_time_ms_sum`],
      ['generation_time_count', sql`agg.generation_time_count`],
      ['free_request_count', sql`agg.free_request_count`],
      ['byok_request_count', sql`agg.byok_request_count`],
      ['distinct_users', sql`agg.distinct_users`],
      ['distinct_bots', sql`agg.distinct_bots`],
    ] satisfies [string, SQL][]
  ).map(([name, value]) => sql`(${name}::text, ${value}::float8)`);

  const modelLabel = labelSql(USAGE_DIMENSIONS.model, source.mode);
  const featureLabel = labelSql(USAGE_DIMENSIONS.feature, source.mode);

  return sql`
    WITH base AS (
      SELECT
        date_trunc('${sql.raw(unit)}', u.hour, 'UTC') AS bucket,
        ${sql.join([...modelColumns, ...requestedModelColumns, ...featureColumns], sql`, `)},
        ${costColumn(costSource)} AS source_cost,
        u.request_count,
        u.error_count,
        u.cancelled_count,
        u.input_tokens,
        u.output_tokens,
        u.cache_write_tokens,
        u.cache_hit_tokens,
        u.latency_ms_sum,
        u.latency_count,
        u.generation_time_ms_sum,
        u.generation_time_count,
        u.is_free,
        u.is_user_byok,
        u.user_numeric_id
      FROM ${source.from}
    ),
    agg AS MATERIALIZED (
      SELECT
        ${sql.join(dimensionAliases, sql`, `)},
        bucket,
        GROUPING(bucket) AS g_bucket,
        GROUPING(${sql.join(modelAliases, sql`, `)}) AS g_model,
        GROUPING(${sql.join(featureAliases, sql`, `)}) AS g_feature,
        COALESCE(SUM(source_cost), 0) AS cost,
        COALESCE(SUM(request_count), 0) AS request_count,
        COALESCE(SUM(error_count), 0) AS error_count,
        COALESCE(SUM(cancelled_count), 0) AS cancelled_count,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
        COALESCE(SUM(latency_ms_sum), 0) AS latency_ms_sum,
        COALESCE(SUM(latency_count), 0) AS latency_count,
        COALESCE(SUM(generation_time_ms_sum), 0) AS generation_time_ms_sum,
        COALESCE(SUM(generation_time_count), 0) AS generation_time_count,
        COALESCE(SUM(request_count) FILTER (WHERE is_free), 0) AS free_request_count,
        COALESCE(SUM(request_count) FILTER (WHERE is_user_byok), 0) AS byok_request_count,
        COUNT(DISTINCT user_numeric_id) AS distinct_users,
        COUNT(DISTINCT user_numeric_id) FILTER (
          WHERE user_numeric_id = ANY(${sql.param([...bots])}::int[])
        ) AS distinct_bots
      FROM base
      GROUP BY GROUPING SETS (
        (),
        (bucket),
        (${sql.join(modelAliases, sql`, `)}),
        (${sql.join(featureAliases, sql`, `)})
      )
    ),
    summary_rows AS (
      SELECT
        'summary'::text AS section,
        NULL::text AS bucket,
        m.name AS name,
        m.value AS value,
        0::int AS sort
      FROM agg
      CROSS JOIN LATERAL (VALUES ${sql.join(summaryValues, sql`, `)}) AS m(name, value)
      WHERE agg.g_bucket <> 0 AND agg.g_model <> 0 AND agg.g_feature <> 0
    ),
    timeseries_rows AS (
      SELECT
        'timeseries'::text AS section,
        to_char(agg.bucket AT TIME ZONE 'UTC', '${sql.raw(format)}') AS bucket,
        m.name AS name,
        m.value AS value,
        0::int AS sort
      FROM agg
      CROSS JOIN LATERAL (
        VALUES
          ('cost'::text, agg.cost::float8),
          ('requests'::text, agg.request_count::float8),
          ('tokens'::text, (agg.input_tokens + agg.output_tokens)::float8)
      ) AS m(name, value)
      WHERE agg.g_bucket = 0 AND agg.g_model <> 0 AND agg.g_feature <> 0
    ),
    model_labeled AS (
      SELECT ${modelLabel} AS label, COALESCE(SUM(agg.cost), 0)::float8 AS value
      FROM agg
      ${lookupJoin(USAGE_DIMENSIONS.model, source.mode)}
      ${lookupJoin(requestedModelDimension, source.mode)}
      WHERE agg.g_bucket <> 0 AND agg.g_model = 0 AND agg.g_feature <> 0
      GROUP BY 1
    ),
    model_ranked AS (
      SELECT label, value, ROW_NUMBER() OVER (ORDER BY value DESC, label ASC) AS rn
      FROM model_labeled
    ),
    model_rows AS (
      SELECT 'model'::text AS section, NULL::text AS bucket, label AS name, value, rn::int AS sort
      FROM model_ranked
      WHERE rn <= ${modelLimit}
    ),
    feature_labeled AS (
      SELECT ${featureLabel} AS label, COALESCE(SUM(agg.cost), 0)::float8 AS value
      FROM agg
      ${lookupJoin(USAGE_DIMENSIONS.feature, source.mode)}
      WHERE agg.g_bucket <> 0 AND agg.g_model <> 0 AND agg.g_feature = 0
      GROUP BY 1
    ),
    feature_ranked AS (
      SELECT label, value, ROW_NUMBER() OVER (ORDER BY value DESC, label ASC) AS rn
      FROM feature_labeled
    ),
    feature_rows AS (
      SELECT 'feature'::text AS section, NULL::text AS bucket, label AS name, value, rn::int AS sort
      FROM feature_ranked
      WHERE rn <= ${featureLimit}
    )
    SELECT section, bucket, name, value
    FROM (
      SELECT section, bucket, name, value, sort FROM summary_rows
      UNION ALL
      SELECT section, bucket, name, value, sort FROM timeseries_rows
      UNION ALL
      SELECT section, bucket, name, value, sort FROM model_rows
      UNION ALL
      SELECT section, bucket, name, value, sort FROM feature_rows
    ) combined
    ORDER BY
      CASE section
        WHEN 'summary' THEN 0
        WHEN 'timeseries' THEN 1
        WHEN 'model' THEN 2
        ELSE 3
      END,
      sort,
      bucket NULLS LAST,
      name
  `;
}
