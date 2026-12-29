import { sql } from 'drizzle-orm';

import {
  USAGE_HOURLY_START,
  USAGE_HOURS_PER_DAY,
  buildLeaderboardUsageDeleteQuery,
  buildLeaderboardUsageRebuildQuery,
  buildUsageDailyDaysToBuildQuery,
  buildUsageDailyDeleteQuery,
  buildUsageDailyLockQuery,
  buildUsageDailyRebuildQuery,
} from '@kilocode/db';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

// A busy day is ~360k `usage_hourly` rows that fold into ~120k daily rows. Reading
// them took about 2.3s cold on production, and the whole build is one statement.
const DAY_STATEMENT_TIMEOUT_MS = 60_000;
// The hash aggregate over a busy day needs ~16MB; this leaves room for growth.
const DAY_WORK_MEM = '128MB';
// A day is only started with this much of the run's budget left, so a day that
// would likely outlast the run is left to the next one.
export const MIN_DAY_START_BUDGET_MS = 15_000;

/**
 * The UTC days to build, newest first, as `YYYY-MM-DD`: the days from
 * `USAGE_HOURLY_START` with all 24 hours recorded in `usage_hourly_hours` that
 * are not built yet, were built before one of their hours was rebuilt, or whose
 * `leaderboard_usage_daily` rows are missing or from another build.
 */
export async function usageDailyDaysToBuild(db: DrizzleDatabase): Promise<string[]> {
  const result = await db.execute<{ day: string }>(
    buildUsageDailyDaysToBuildQuery({ from: USAGE_HOURLY_START })
  );
  return result.rows.map(row => row.day);
}

export type UsageDailyDayBuild = { rows: number; durationMs: number };

/**
 * Replaces one UTC day of `usage_daily` with the sums of its `usage_hourly`
 * rows, records the day in `usage_daily_days` and replaces the day of
 * `leaderboard_usage_daily`, in one transaction. `day` is `YYYY-MM-DD`. The rows, the row count and the `hours_built_at` the day is
 * recorded with come from one statement, so they read the same snapshot of
 * `usage_hourly`. Throws, writing nothing, when the day does not have all 24
 * hours recorded. A failure is logged with the day, then rethrown.
 */
export async function rebuildUsageDailyDay(
  day: string,
  { db }: { db: DrizzleDatabase }
): Promise<UsageDailyDayBuild> {
  const startedAt = Date.now();
  try {
    const rows = await db.transaction(async tx => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${DAY_STATEMENT_TIMEOUT_MS}'`));
      await tx.execute(sql.raw(`SET LOCAL work_mem = '${DAY_WORK_MEM}'`));
      // Serializes concurrent rebuilds of the same day, so an overlapping run
      // replaces the first run's committed rows instead of duplicating them.
      // Hourly writes hold the same lock shared, so this waits for those in
      // flight and none of the day's hours is recorded while the day is read.
      // The key is the day number since the epoch.
      await tx.execute(buildUsageDailyLockQuery(day));
      // The delete always runs, even for a day without a `usage_daily_days`
      // row, so a missing row cannot make a rebuild duplicate the day. On a
      // first build it matches nothing and, through the BRIN index on `day`,
      // only scans the partition's not yet summarized tail.
      await tx.execute(buildUsageDailyDeleteQuery(day));
      // Reads are scoped by organization or user. Inserting in that order keeps
      // a scope's rows from one day on few heap pages, instead of scattered
      // among every other scope's.
      const result = await tx.execute<{ rows: number }>(buildUsageDailyRebuildQuery(day));
      const [recordedDay] = result.rows;
      if (!recordedDay) {
        // Rolls back the rows inserted above.
        throw new Error(
          `usage_hourly_hours does not have all ${USAGE_HOURS_PER_DAY} hours of ${day}`
        );
      }
      await tx.execute(buildLeaderboardUsageDeleteQuery(day));
      await tx.execute(buildLeaderboardUsageRebuildQuery(day));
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
