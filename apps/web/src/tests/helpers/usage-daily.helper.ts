import { sql } from 'drizzle-orm';

import { buildLeaderboardUsageDeleteQuery, buildLeaderboardUsageRebuildQuery } from '@kilocode/db';
import { usage_daily, usage_daily_days } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { usageFixtureValues, type UsageFixtureFields } from '@/tests/helpers/usage-hourly.helper';

/** One `usage_daily` row. */
export type UsageDailyFixture = UsageFixtureFields & {
  /** UTC day as `YYYY-MM-DD`. */
  day: string;
};

export async function insertUsageDaily(fixture: UsageDailyFixture): Promise<void> {
  await db.insert(usage_daily).values({
    day: fixture.day,
    ...(await usageFixtureValues(fixture)),
    is_free: fixture.isFree ?? false,
    is_user_byok: fixture.isUserByok ?? false,
  });
}

/** Records every UTC day in `[from, to)` as built in `usage_daily_days`, skipping recorded ones. */
export async function recordUsageDays(from: string, to: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO usage_daily_days (day, rows, hours_built_at)
    SELECT day::date, 0, now()
    FROM generate_series(${from}::date::timestamp, ${to}::date::timestamp - interval '1 day', interval '1 day') AS day
    ON CONFLICT (day) DO NOTHING
  `);
}

/** Builds `leaderboard_usage_daily` for every day recorded in `usage_daily_days`. */
export async function buildLeaderboardUsage(): Promise<void> {
  const days = await db.select({ day: usage_daily_days.day }).from(usage_daily_days);
  for (const { day } of days) {
    await db.execute(buildLeaderboardUsageDeleteQuery(day));
    await db.execute(buildLeaderboardUsageRebuildQuery(day));
  }
}
