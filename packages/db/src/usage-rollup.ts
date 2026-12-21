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
 * Every non-`day` column of `usage_daily`, split into the dimensions rows are
 * grouped by and the measures that are summed. Tested against the schema.
 */
export const USAGE_DAILY_DIMENSIONS = [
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
  'is_user_byok',
  'is_free',
] as const;

export const USAGE_DAILY_MEASURES = [
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'latency_ms_sum',
  'generation_time_ms_sum',
  'request_count',
  'error_count',
  'cancelled_count',
  'latency_count',
  'generation_time_count',
] as const;

export const USAGE_DAILY_DIMENSION_COLUMNS = sql.raw(USAGE_DAILY_DIMENSIONS.join(', '));
export const USAGE_DAILY_MEASURE_COLUMNS = sql.raw(USAGE_DAILY_MEASURES.join(', '));
export const USAGE_DAILY_MEASURE_SUMS = sql.raw(
  USAGE_DAILY_MEASURES.map(name => `sum(${name})`).join(', ')
);

export type UsagePartitionDefinition = { name: string; statement: string };

export function buildUsageHourlyPartitionDefinition(monthStart: Date): UsagePartitionDefinition {
  const start = monthStart.toISOString();
  const nextMonthStart = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1)
  );
  const name = `usage_hourly_${start.slice(0, 7).replace('-', '_')}`;
  return {
    name,
    statement: `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_hourly" FOR VALUES FROM ('${start}') TO ('${nextMonthStart.toISOString()}')`,
  };
}

export function buildUsageDailyPartitionDefinition(monthStart: Date): UsagePartitionDefinition {
  const start = monthStart.toISOString();
  const nextMonthStart = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1)
  );
  const name = `usage_daily_${start.slice(0, 7).replace('-', '_')}`;
  return {
    name,
    statement: `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_daily" FOR VALUES FROM ('${start.slice(0, 10)}') TO ('${nextMonthStart.toISOString().slice(0, 10)}')`,
  };
}

/**
 * The UTC days to build, in the requested order, as `YYYY-MM-DD`: the days in
 * the range with all 24 hours recorded in `usage_hourly_hours` that are either
 * not built yet, or were built before one of their hours was rebuilt.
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
    WHERE hours.hours = ${USAGE_HOURS_PER_DAY}
      AND (days.day IS NULL OR days.hours_built_at < hours.built_at)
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
