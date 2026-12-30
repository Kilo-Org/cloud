import { sql, type SQL } from 'drizzle-orm';

/**
 * First UTC hour the scheduler can build and ingestion can queue for repair.
 * Migration 0399 provisioned partitions from April 2025. Provision earlier
 * partitions before moving the start back.
 */
export const USAGE_HOURLY_START = '2025-04-01T00:00:00.000Z';

// Allow routine in-flight writes to finish before the :07 run. Later queue
// deliveries and replays mark the original UTC hour for repair at ingestion.
export const USAGE_HOURLY_SETTLE_MS = 5 * 60 * 1000;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const USAGE_HOURS_PER_DAY = 24;

/**
 * Canonical column manifests for `usage_hourly`, `usage_daily`, and
 * `auto_routing_usage_hourly`. Readers, writers, parity checks, and the schema
 * parity test consume these lists so positional UNION ALL projections cannot
 * drift. Tested against the Drizzle schemas.
 */
export const USAGE_ROLLUP_SHARED_DIMENSIONS = [
  'user_numeric_id',
  'organization_numeric_id',
  'model_id',
  'requested_model_id',
  'auto_model_id',
  'provider_id',
  'inference_provider_id',
  'feature_id',
  'mode_id',
  'project_id',
] as const;

export const USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS = ['is_user_byok', 'is_free'] as const;

export const USAGE_ROLLUP_LOOKUP_TEXT_BY_ID_COLUMN = {
  model_id: 'model',
  requested_model_id: 'requested_model',
  provider_id: 'provider',
  inference_provider_id: 'inference_provider',
  project_id: 'project',
} as const;

export const USAGE_ROLLUP_LIVE_TEXT_COLUMNS = [
  'model',
  'requested_model',
  'provider',
  'inference_provider',
  'project',
] as const;

/** The shared dimensions as raw usage keys, before lookup-table id resolution. */
export const USAGE_ROLLUP_SHARED_RAW_DIMENSIONS = [
  'user_numeric_id',
  'organization_numeric_id',
  'model',
  'requested_model',
  'auto_model_id',
  'provider',
  'inference_provider',
  'feature_id',
  'mode_id',
  'project',
] as const;

export const USAGE_ROLLUP_SHARED_BIGINT_MEASURES = [
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'latency_ms_sum',
  'generation_time_ms_sum',
] as const;

export const USAGE_ROLLUP_SHARED_COUNT_MEASURES = [
  'request_count',
  'error_count',
  'cancelled_count',
  'latency_count',
  'generation_time_count',
] as const;

export const USAGE_ROLLUP_SHARED_MEASURES = [
  ...USAGE_ROLLUP_SHARED_BIGINT_MEASURES,
  ...USAGE_ROLLUP_SHARED_COUNT_MEASURES,
] as const;

export const AUTO_ROUTING_TASK_DIMENSIONS = ['task_type', 'subtask_type'] as const;

export const AUTO_ROUTING_SAVINGS_MEASURES = [
  'auto_answer_count',
  'auto_answer_cost_microdollars',
] as const;

export const AUTO_ROUTING_COUNT_MEASURES = [
  ...USAGE_ROLLUP_SHARED_COUNT_MEASURES,
  'auto_answer_count',
] as const;

export const AUTO_ROUTING_BIGINT_MEASURES = [
  ...USAGE_ROLLUP_SHARED_BIGINT_MEASURES,
  'auto_answer_cost_microdollars',
] as const;

/** Routing raw dimensions: the shared raw grain plus its task labels. */
export const AUTO_ROUTING_ROLLUP_DIMENSIONS = [
  ...USAGE_ROLLUP_SHARED_RAW_DIMENSIONS,
  ...AUTO_ROUTING_TASK_DIMENSIONS,
] as const;

/**
 * Every non-`day` column of `usage_daily`: the shared dimensions plus the
 * general-only flags, and the summed measures.
 */
export const USAGE_DAILY_DIMENSIONS = [
  ...USAGE_ROLLUP_SHARED_DIMENSIONS,
  ...USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS,
] as const;

export const USAGE_DAILY_MEASURES = USAGE_ROLLUP_SHARED_MEASURES;

/** The 25 rollup columns selected in order by every usage reader. */
export const USAGE_ROLLUP_COLUMNS = [...USAGE_DAILY_DIMENSIONS, ...USAGE_DAILY_MEASURES] as const;

/** The `usageSourceSql` projection: the hour, rollup columns, then live text columns. */
export const USAGE_SOURCE_COLUMNS = [
  'hour',
  ...USAGE_ROLLUP_COLUMNS,
  ...USAGE_ROLLUP_LIVE_TEXT_COLUMNS,
] as const;

export const USAGE_DAILY_DIMENSION_COLUMNS = sql.raw(USAGE_DAILY_DIMENSIONS.join(', '));
export const USAGE_DAILY_MEASURE_COLUMNS = sql.raw(USAGE_DAILY_MEASURES.join(', '));
export const USAGE_DAILY_MEASURE_SUMS = sql.raw(
  USAGE_DAILY_MEASURES.map(name => `sum(${name})`).join(', ')
);

/** The dimensions and measures of `usage_daily` that `leaderboard_usage_daily` keeps. */
export const LEADERBOARD_USAGE_DIMENSIONS = [
  'model_id',
  'requested_model_id',
  'provider_id',
  'inference_provider_id',
  'mode_id',
  'is_user_byok',
] as const satisfies readonly (typeof USAGE_DAILY_DIMENSIONS)[number][];

export const LEADERBOARD_USAGE_MEASURES = [
  'input_tokens',
  'output_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'request_count',
  'error_count',
] as const satisfies readonly (typeof USAGE_DAILY_MEASURES)[number][];

export type UsagePartitionDefinition = { name: string; statement: string };

const RESTRICTED_PARTITION_API_ROLES = ['anon', 'authenticated', 'service_role'] as const;

/**
 * Creates the partition and revokes PUBLIC/API role privileges in one atomic
 * PL/pgSQL statement. A leaf partition inherits default privileges rather than
 * its parent's ACL, so creation and revocation must not be separate round trips.
 */
function buildRestrictedPartitionStatement(createStatement: string, name: string): string {
  return [
    'DO $$',
    'DECLARE',
    '  api_role text;',
    'BEGIN',
    `  ${createStatement};`,
    `  REVOKE ALL ON TABLE "public"."${name}" FROM PUBLIC RESTRICT;`,
    `  FOREACH api_role IN ARRAY ARRAY[${RESTRICTED_PARTITION_API_ROLES.map(role => `'${role}'`).join(', ')}]::text[] LOOP`,
    '    IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN',
    `      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %I.%I FROM %I RESTRICT', 'public', '${name}', api_role);`,
    '    END IF;',
    '  END LOOP;',
    'END $$;',
  ].join('\n');
}

export function buildUsageHourlyPartitionDefinition(monthStart: Date): UsagePartitionDefinition {
  const start = monthStart.toISOString();
  const nextMonthStart = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1)
  );
  const name = `usage_hourly_${start.slice(0, 7).replace('-', '_')}`;
  const createStatement = `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_hourly" FOR VALUES FROM ('${start}') TO ('${nextMonthStart.toISOString()}')`;
  return {
    name,
    statement: buildRestrictedPartitionStatement(createStatement, name),
  };
}

export function buildUsageDailyPartitionDefinition(monthStart: Date): UsagePartitionDefinition {
  const start = monthStart.toISOString();
  const nextMonthStart = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1)
  );
  const name = `usage_daily_${start.slice(0, 7).replace('-', '_')}`;
  const createStatement = `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_daily" FOR VALUES FROM ('${start.slice(0, 10)}') TO ('${nextMonthStart.toISOString().slice(0, 10)}')`;
  return {
    name,
    statement: buildRestrictedPartitionStatement(createStatement, name),
  };
}

/**
 * The UTC days to build, in the requested order, as `YYYY-MM-DD`: the days in
 * the range with all 24 hours recorded in `usage_hourly_hours` that are not
 * built yet, were built before one of their hours was rebuilt, or whose
 * `leaderboard_usage_daily` rows are missing or from another build.
 */
export function buildUsageDailyDaysToBuildQuery({
  from,
  to,
  order = 'desc',
}: {
  from: string;
  to?: string;
  order?: 'asc' | 'desc';
}): SQL {
  return sql`
    SELECT to_char(hours.day, 'YYYY-MM-DD') AS day
    FROM (
      SELECT (hour AT TIME ZONE 'UTC')::date AS day, count(*) AS hours, max(built_at) AS built_at
      FROM usage_hourly_hours
      WHERE hour >= ${from}::timestamptz
        ${to === undefined ? sql`` : sql`AND hour < ${to}::timestamptz`}
      GROUP BY 1
    ) AS hours
    LEFT JOIN usage_daily_days AS days ON days.day = hours.day
    LEFT JOIN leaderboard_usage_daily_days AS leaderboard ON leaderboard.day = hours.day
    WHERE hours.hours = ${USAGE_HOURS_PER_DAY}
      AND (
        days.day IS NULL
        OR days.hours_built_at < hours.built_at
        OR leaderboard.daily_built_at IS DISTINCT FROM days.built_at
      )
    ORDER BY hours.day ${sql.raw(order.toUpperCase())}
  `;
}

/** Serializes concurrent rebuilds of the same day; the key is the day number since the epoch. */
export function buildUsageDailyLockQuery(day: string): SQL {
  return sql`SELECT pg_advisory_xact_lock(hashtext('usage_daily'), (${day}::date - '1970-01-01'::date))`;
}

/** Replaces a day's rows; always runs so a missing `usage_daily_days` row cannot duplicate the day. */
export function buildUsageDailyDeleteQuery(day: string): SQL {
  return sql`DELETE FROM usage_daily WHERE day = ${day}::date`;
}

/**
 * Replaces one UTC day of `usage_daily` with the sums of its `usage_hourly`
 * rows and records the day in `usage_daily_days`, from one snapshot of
 * `usage_hourly`. Returns no row when the day does not have all 24 hours
 * recorded, so a caller can roll back the delete.
 */
export function buildUsageDailyRebuildQuery(day: string): SQL {
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
  const start = new Date(dayStartMs).toISOString();
  const dayEnd = new Date(dayStartMs + DAY_MS).toISOString();
  return sql`
    WITH inserted AS (
      INSERT INTO usage_daily (day, ${USAGE_DAILY_DIMENSION_COLUMNS}, ${USAGE_DAILY_MEASURE_COLUMNS})
      SELECT ${day}::date, ${USAGE_DAILY_DIMENSION_COLUMNS}, ${USAGE_DAILY_MEASURE_SUMS}
      FROM usage_hourly
      WHERE hour >= ${start}::timestamptz AND hour < ${dayEnd}::timestamptz
      GROUP BY ${USAGE_DAILY_DIMENSION_COLUMNS}
      ORDER BY organization_numeric_id NULLS FIRST, user_numeric_id
      RETURNING 1
    ),
    hours AS (
      SELECT count(*) AS hours, max(built_at) AS built_at
      FROM usage_hourly_hours
      WHERE hour >= ${start}::timestamptz AND hour < ${dayEnd}::timestamptz
    )
    INSERT INTO usage_daily_days (day, rows, hours_built_at)
    SELECT ${day}::date, (SELECT count(*) FROM inserted), hours.built_at
    FROM hours
    WHERE hours.hours = ${USAGE_HOURS_PER_DAY}
    ON CONFLICT (day) DO UPDATE
      SET rows = excluded.rows, hours_built_at = excluded.hours_built_at, built_at = now()
    RETURNING rows
  `;
}

/** Removes a day's `leaderboard_usage_daily` rows; run before `buildLeaderboardUsageRebuildQuery`. */
export function buildLeaderboardUsageDeleteQuery(day: string): SQL {
  return sql`DELETE FROM leaderboard_usage_daily WHERE day = ${day}::date`;
}

/**
 * Sums one UTC day of `usage_daily` into `leaderboard_usage_daily` and records
 * the build it was summed from. Run it in the transaction that built the day.
 */
export function buildLeaderboardUsageRebuildQuery(day: string): SQL {
  const dimensions = sql.raw(LEADERBOARD_USAGE_DIMENSIONS.join(', '));
  const measures = sql.raw(LEADERBOARD_USAGE_MEASURES.join(', '));
  const sums = sql.raw(LEADERBOARD_USAGE_MEASURES.map(name => `sum(${name})`).join(', '));
  return sql`
    WITH inserted AS (
      INSERT INTO leaderboard_usage_daily (day, ${dimensions}, ${measures})
      SELECT day, ${dimensions}, ${sums}
      FROM usage_daily
      WHERE day = ${day}::date
      GROUP BY day, ${dimensions}
    )
    INSERT INTO leaderboard_usage_daily_days (day, daily_built_at)
    SELECT day, built_at FROM usage_daily_days WHERE day = ${day}::date
    ON CONFLICT (day) DO UPDATE SET daily_built_at = excluded.daily_built_at
  `;
}
