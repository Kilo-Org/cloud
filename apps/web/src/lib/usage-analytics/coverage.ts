import { sql } from 'drizzle-orm';

import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import { timedUsageQuery } from '@/lib/usage-query';

// Hours are built by a 15-minute cron. Reads cover the hours after the cached
// end live, so a stale cache only shifts which hours are read live.
const COVERAGE_CACHE_MS = 5 * 60 * 1000;

/** The half-open window `[startDate, endDate)` of built usage history, as ISO strings. */
export type UsageCoverage = { startDate: string; endDate: string };

export const ISO_HOUR_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.000"Z"';

/**
 * The unbroken run of built hours that ends at the latest recorded hour: it
 * starts at the earliest hour from which every hour up to the latest one is
 * recorded in `usage_hourly_hours`, and ends after the latest one. A missing
 * hour cuts coverage there, so history never has holes; hours that are not
 * built yet after the latest one only delay the end. Hours before
 * `USAGE_HOURLY_START`, where the builder starts, are ignored. Null when
 * nothing is built.
 */
async function loadUsageCoverage(): Promise<UsageCoverage | null> {
  const [row] = await timedUsageQuery(
    {
      db: readDb,
      route: 'usageAnalytics.coverage',
      queryLabel: 'coverage',
      scope: 'user',
      period: null,
      omitErrorMessage: true,
    },
    async tx => {
      // A run starts at an hour whose previous hour is not recorded; the last
      // such hour starts the run that ends at the latest hour.
      const result = await tx.execute<{ start_hour: string | null; end_hour: string | null }>(sql`
        WITH recorded AS (
          SELECT hour, lag(hour) OVER (ORDER BY hour) AS previous_hour
          FROM usage_hourly_hours
          WHERE hour >= ${USAGE_HOURLY_START}::timestamptz
        )
        SELECT
          to_char(
            max(hour) FILTER (
              WHERE previous_hour IS NULL OR previous_hour <> hour - interval '1 hour'
            ) AT TIME ZONE 'UTC',
            ${ISO_HOUR_FORMAT}
          ) AS start_hour,
          to_char((max(hour) + interval '1 hour') AT TIME ZONE 'UTC', ${ISO_HOUR_FORMAT}) AS end_hour
        FROM recorded
      `);
      return result.rows;
    }
  );
  if (!row?.start_hour || !row.end_hour) return null;
  return { startDate: row.start_hour, endDate: row.end_hour };
}

let cached: { loadedAt: number; coverage: Promise<UsageCoverage | null> } | null = null;

/**
 * The current usage coverage, cached for a few minutes per server instance.
 * `maxAgeMs` asks for a fresher answer, for a decision that a stale window
 * would get wrong.
 */
export async function getUsageCoverage({
  maxAgeMs = COVERAGE_CACHE_MS,
}: { maxAgeMs?: number } = {}): Promise<UsageCoverage | null> {
  const now = Date.now();
  if (cached && now - cached.loadedAt < Math.min(maxAgeMs, COVERAGE_CACHE_MS)) {
    return cached.coverage;
  }
  const coverage = loadUsageCoverage();
  const entry = { loadedAt: now, coverage };
  cached = entry;
  coverage.catch(() => {
    if (cached === entry) cached = null;
  });
  return coverage;
}

/**
 * The unbroken run of hours recorded in `auto_routing_usage_hourly_hours`,
 * under the same rules as general usage coverage. Read fresh, without the
 * general coverage cache. Label/identity availability for an org is a
 * separate measure.
 */
export async function getAutoRoutingUsageCoverage(): Promise<UsageCoverage | null> {
  const [row] = await timedUsageQuery(
    {
      db: readDb,
      route: 'usageAnalytics.coverage',
      queryLabel: 'routing_usage_coverage',
      scope: 'user',
      period: null,
      omitErrorMessage: true,
    },
    async tx => {
      const result = await tx.execute<{ start_hour: string | null; end_hour: string | null }>(sql`
        WITH recorded AS (
          SELECT hour, lag(hour) OVER (ORDER BY hour) AS previous_hour
          FROM auto_routing_usage_hourly_hours
          WHERE hour >= ${USAGE_HOURLY_START}::timestamptz
        )
        SELECT
          to_char(
            max(hour) FILTER (
              WHERE previous_hour IS NULL OR previous_hour <> hour - interval '1 hour'
            ) AT TIME ZONE 'UTC',
            ${ISO_HOUR_FORMAT}
          ) AS start_hour,
          to_char((max(hour) + interval '1 hour') AT TIME ZONE 'UTC', ${ISO_HOUR_FORMAT}) AS end_hour
        FROM recorded
      `);
      return result.rows;
    }
  );
  if (!row?.start_hour || !row.end_hour) return null;
  return { startDate: row.start_hour, endDate: row.end_hour };
}

export function clearUsageCoverageCacheForTest(): void {
  cached = null;
}
