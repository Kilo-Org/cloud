import { sql } from 'drizzle-orm';

import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

// A busy day is ~360k `usage_hourly` rows that fold into ~120k daily rows. Reading
// them took about 2.3s cold on production, and the whole build is one statement.
const DAY_STATEMENT_TIMEOUT_MS = 60_000;
// The hash aggregate over a busy day needs ~16MB; this leaves room for growth.
const DAY_WORK_MEM = '128MB';
// A day is only started with this much of the run's budget left, so a day that
// would likely outlast the run is left to the next one.
export const MIN_DAY_START_BUDGET_MS = 15_000;

const MEASURES = [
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
  'direct_selection_request_count',
  'direct_selection_error_count',
  'direct_selection_cost_microdollars',
  'direct_selection_market_cost_microdollars',
] as const;

const DIMENSIONS = [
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

const DIMENSION_COLUMNS = sql.raw(DIMENSIONS.join(', '));
const MEASURE_COLUMNS = sql.raw(MEASURES.join(', '));
const MEASURE_SUMS = sql.raw(MEASURES.map(name => `sum(${name})`).join(', '));

/**
 * The UTC days to build, newest first, as `YYYY-MM-DD`: the days from
 * `USAGE_HOURLY_START` with all 24 hours recorded in `usage_hourly_hours` that
 * are either not built yet, or were built before one of their hours was
 * rebuilt.
 */
export async function usageDailyDaysToBuild(db: DrizzleDatabase): Promise<string[]> {
  const result = await db.execute<{ day: string }>(sql`
    SELECT to_char(hours.day, 'YYYY-MM-DD') AS day
    FROM (
      SELECT (hour AT TIME ZONE 'UTC')::date AS day, count(*) AS hours, max(built_at) AS built_at
      FROM usage_hourly_hours
      WHERE hour >= ${USAGE_HOURLY_START}::timestamptz
      GROUP BY 1
    ) AS hours
    LEFT JOIN usage_daily_days AS days ON days.day = hours.day
    WHERE hours.hours = ${HOURS_PER_DAY}
      AND (days.day IS NULL OR days.hours_built_at < hours.built_at)
    ORDER BY hours.day DESC
  `);
  return result.rows.map(row => row.day);
}

export type UsageDailyDayBuild = { rows: number; durationMs: number };

/**
 * Replaces one UTC day of `usage_daily` with the sums of its `usage_hourly`
 * rows and records the day in `usage_daily_days`, in one transaction. `day` is
 * `YYYY-MM-DD`. The rows, the row count and the `hours_built_at` the day is
 * recorded with come from one statement, so they read the same snapshot of
 * `usage_hourly`. Throws, writing nothing, when the day does not have all 24
 * hours recorded. A failure is logged with the day, then rethrown.
 */
export async function rebuildUsageDailyDay(
  day: string,
  { db }: { db: DrizzleDatabase }
): Promise<UsageDailyDayBuild> {
  const startedAt = Date.now();
  const dayStart = new Date(`${day}T00:00:00.000Z`);
  const dayEnd = new Date(dayStart.getTime() + DAY_MS).toISOString();
  const start = dayStart.toISOString();
  try {
    const rows = await db.transaction(async tx => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${DAY_STATEMENT_TIMEOUT_MS}'`));
      await tx.execute(sql.raw(`SET LOCAL work_mem = '${DAY_WORK_MEM}'`));
      // Serializes concurrent rebuilds of the same day, so an overlapping run
      // replaces the first run's committed rows instead of duplicating them.
      // Hourly writes hold the same lock shared, so this waits for those in
      // flight and none of the day's hours is recorded while the day is read.
      // The key is the day number since the epoch.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('usage_daily'), (${day}::date - '1970-01-01'::date))`
      );
      // The delete always runs, even for a day without a `usage_daily_days`
      // row, so a missing row cannot make a rebuild duplicate the day. On a
      // first build it matches nothing and, through the BRIN index on `day`,
      // only scans the partition's not yet summarized tail.
      await tx.execute(sql`DELETE FROM usage_daily WHERE day = ${day}::date`);
      // Reads are scoped by organization or user. Inserting in that order keeps
      // a scope's rows from one day on few heap pages, instead of scattered
      // among every other scope's.
      const result = await tx.execute<{ rows: number }>(sql`
        WITH inserted AS (
          INSERT INTO usage_daily (day, ${DIMENSION_COLUMNS}, ${MEASURE_COLUMNS})
          SELECT ${day}::date, ${DIMENSION_COLUMNS}, ${MEASURE_SUMS}
          FROM usage_hourly
          WHERE hour >= ${start}::timestamptz AND hour < ${dayEnd}::timestamptz
          GROUP BY ${DIMENSION_COLUMNS}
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
        WHERE hours.hours = ${HOURS_PER_DAY}
        ON CONFLICT (day) DO UPDATE
          SET rows = excluded.rows, hours_built_at = excluded.hours_built_at, built_at = now()
        RETURNING rows
      `);
      const [recordedDay] = result.rows;
      if (!recordedDay) {
        // Rolls back the rows inserted above.
        throw new Error(`usage_hourly_hours does not have all ${HOURS_PER_DAY} hours of ${day}`);
      }
      return Number(recordedDay.rows);
    });
    const build = { rows, durationMs: Date.now() - startedAt };
    logExceptInTest(JSON.stringify({ type: 'usage_daily_rollup_day', day, ...build }));
    return build;
  } catch (error) {
    // The message is left out: it can repeat the query text.
    errorExceptInTest(
      JSON.stringify({
        type: 'usage_daily_rollup_day_failed',
        day,
        durationMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : typeof error,
      })
    );
    throw error;
  }
}

export type UsageDailyBuildSummary = {
  built: ({ day: string } & UsageDailyDayBuild)[];
  /** Days whose build threw; each is logged and retried by the next run. */
  failed: string[];
  /** Days to build that were not attempted, left for the next run. */
  remaining: string[];
  /**
   * Why the run stopped with days left: `deadline` passed, or less than
   * `MIN_DAY_START_BUDGET_MS` remained before it, too little to finish another day.
   */
  stoppedBy: 'deadline' | 'insufficient_budget' | null;
  durationMs: number;
};

/**
 * Builds the days `usageDailyDaysToBuild` returns, newest first, starting each
 * only with at least `MIN_DAY_START_BUDGET_MS` left before `deadline`. Newest
 * first means a backfill never delays the latest day. A failed day does not
 * stop the run. Reads and writes go to `db`, the primary.
 */
export async function buildUsageDailyDays({
  db,
  deadline,
}: {
  db: DrizzleDatabase;
  deadline: number;
}): Promise<UsageDailyBuildSummary> {
  const startedAt = Date.now();
  const toBuild = await usageDailyDaysToBuild(db);

  const built: UsageDailyBuildSummary['built'] = [];
  const failed: string[] = [];
  let attempted = 0;
  let stoppedBy: UsageDailyBuildSummary['stoppedBy'] = null;
  for (const day of toBuild) {
    const budgetMs = deadline - Date.now();
    if (budgetMs <= 0) {
      stoppedBy = 'deadline';
      break;
    }
    if (budgetMs < MIN_DAY_START_BUDGET_MS) {
      stoppedBy = 'insufficient_budget';
      break;
    }
    attempted++;
    try {
      built.push({ day, ...(await rebuildUsageDailyDay(day, { db })) });
    } catch {
      // Already logged with the day.
      failed.push(day);
    }
  }

  return {
    built,
    failed,
    remaining: toBuild.slice(attempted),
    stoppedBy,
    durationMs: Date.now() - startedAt,
  };
}
