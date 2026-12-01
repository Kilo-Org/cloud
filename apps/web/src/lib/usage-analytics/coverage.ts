import { sql } from 'drizzle-orm';

import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import { timedUsageQuery } from '@/lib/usage-query';

const HOUR_MS = 60 * 60 * 1000;
// Hours are built by a 15-minute cron, so a short cache delays new data by at
// most this much on top of the build lag.
const COVERAGE_CACHE_MS = 5 * 60 * 1000;

/** The half-open window `[startDate, endDate)` of built usage history, as ISO strings. */
export type UsageCoverage = { startDate: string; endDate: string };

export type RecordedMonth = {
  /** First instant of the UTC month, as an ISO string. */
  monthStart: string;
  /** Hours of that month recorded in `usage_hourly_hours`. */
  hours: number;
};

function utcMonthStartMs(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function previousUtcMonthStartMs(monthStartMs: number): number {
  const date = new Date(monthStartMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1);
}

function nextUtcMonthStartMs(monthStartMs: number): number {
  const date = new Date(monthStartMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/**
 * The contiguous range of built usage history.
 *
 * It ends after the latest recorded hour. The current month is always included.
 * Going back from the previous month, each month is included while every hour
 * it should have is recorded; the first incomplete month stops the walk, so a
 * gap in older history cuts coverage there instead of leaving a hole.
 *
 * A month should have every hour from its start, or from `rollupStart` if that
 * is later, up to its end, or up to the latest recorded hour if that is
 * earlier. Hours that are not built yet at the recent end therefore never
 * cut coverage, and nothing before `rollupStart`, where the builder starts, is
 * ever expected. Returns null when nothing is covered.
 */
export function computeUsageCoverage({
  months,
  latestHour,
  now,
  rollupStart,
}: {
  months: readonly RecordedMonth[];
  latestHour: string | null;
  now: number;
  rollupStart: string;
}): UsageCoverage | null {
  if (latestHour === null) return null;
  const endMs = Date.parse(latestHour) + HOUR_MS;
  const rollupStartMs = Date.parse(rollupStart);
  const recordedHours = new Map(months.map(month => [Date.parse(month.monthStart), month.hours]));

  let startMs = Math.max(utcMonthStartMs(now), rollupStartMs);
  for (
    let monthStartMs = previousUtcMonthStartMs(utcMonthStartMs(now));
    nextUtcMonthStartMs(monthStartMs) > rollupStartMs;
    monthStartMs = previousUtcMonthStartMs(monthStartMs)
  ) {
    const expectedFromMs = Math.max(monthStartMs, rollupStartMs);
    const expectedToMs = Math.min(nextUtcMonthStartMs(monthStartMs), endMs);
    const expectedHours = Math.max(0, (expectedToMs - expectedFromMs) / HOUR_MS);
    if ((recordedHours.get(monthStartMs) ?? 0) < expectedHours) break;
    startMs = expectedFromMs;
  }

  if (startMs >= endMs) return null;
  return { startDate: new Date(startMs).toISOString(), endDate: new Date(endMs).toISOString() };
}

async function loadUsageCoverage(now: number): Promise<UsageCoverage | null> {
  const rows = await timedUsageQuery(
    {
      db: readDb,
      route: 'usageAnalytics.coverage',
      queryLabel: 'coverage',
      scope: 'user',
      period: null,
      omitErrorMessage: true,
    },
    async tx => {
      const result = await tx.execute<{ month_start: string; hours: number; latest_hour: string }>(
        sql`
      SELECT
        to_char(date_trunc('month', hour, 'UTC') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"00:00:00.000"Z"') AS month_start,
        count(*)::int AS hours,
        to_char(max(hour) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.000"Z"') AS latest_hour
      FROM usage_hourly_hours
      WHERE hour >= ${USAGE_HOURLY_START}::timestamptz
      GROUP BY 1
    `
      );
      return result.rows;
    }
  );
  const months = rows.map(row => ({ monthStart: row.month_start, hours: row.hours }));
  const latestHour = rows.reduce<string | null>(
    (latest, row) => (latest === null || row.latest_hour > latest ? row.latest_hour : latest),
    null
  );
  return computeUsageCoverage({ months, latestHour, now, rollupStart: USAGE_HOURLY_START });
}

let cached: { expiresAt: number; coverage: Promise<UsageCoverage | null> } | null = null;

/** The current usage coverage, cached for a few minutes per server instance. */
export async function getUsageCoverage(): Promise<UsageCoverage | null> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.coverage;
  const coverage = loadUsageCoverage(now);
  const entry = { expiresAt: now + COVERAGE_CACHE_MS, coverage };
  cached = entry;
  coverage.catch(() => {
    if (cached === entry) cached = null;
  });
  return coverage;
}

export function clearUsageCoverageCacheForTest(): void {
  cached = null;
}
