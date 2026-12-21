import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { loadDailyDays, planRollupSegments, usageSourceSql } from '@/lib/usage-analytics/query';

// A long, fragmented period must not generate a UNION branch per missing hour or stale day.
const MAX_ROLLUP_SEGMENTS = 16;

/** Admin display only. Read the completion markers and costs in one repeatable-read snapshot. */
export async function readAdminKiloPassUsageMicrodollars(
  tx: DrizzleTransaction,
  userId: string,
  periodStart: string
): Promise<number> {
  // Merge adjacent built hours. Only whole-hour boundaries go through the JS rollup planner;
  // both the issuance timestamp and now() retain PostgreSQL's microsecond precision.
  const { rows: windows } = await tx.execute<{ start: string; end: string; numericId: number }>(sql`
    SELECT lower(span)::text AS start, upper(span)::text AS end, u.user_numeric_id AS "numericId"
    FROM kilocode_users u
    CROSS JOIN unnest((
      SELECT range_agg(tstzrange(hour, hour + interval '1 hour'))
      FROM usage_hourly_hours
      WHERE hour >= ${periodStart}::timestamptz AND hour < date_trunc('hour', now(), 'UTC')
    )) AS span
    WHERE u.id = ${userId} AND u.user_numeric_id IS NOT NULL
    ORDER BY lower(span)
    LIMIT ${MAX_ROLLUP_SEGMENTS + 1}
  `);

  const raw = (start: string, end?: string) => sql`
    SELECT sum(cost) AS cost FROM microdollar_usage
    WHERE kilo_user_id = ${userId} AND organization_id IS NULL
      AND created_at >= ${start}::timestamptz
      AND created_at < ${end === undefined ? sql`now()` : sql`${end}::timestamptz`}
  `;

  const parts = [];
  const first = windows[0];
  const last = windows.at(-1);
  let rawStart = periodStart;
  if (first && last && windows.length <= MAX_ROLLUP_SEGMENTS) {
    const dailyDays = await loadDailyDays(tx, { start: first.start, end: last.end });
    const rollup = windows.flatMap(window => planRollupSegments(window, dailyDays));
    if (rollup.length <= MAX_ROLLUP_SEGMENTS) {
      const { from } = usageSourceSql({ rollup, live: null }, () => [
        sql`u.user_numeric_id = ${first.numericId}`,
        sql`u.organization_numeric_id IS NULL`,
      ]);
      parts.push(sql`SELECT sum(u.cost_microdollars) AS cost FROM ${from}`);
      for (const window of windows) {
        parts.push(raw(rawStart, window.start));
        rawStart = window.end;
      }
    }
  }
  // The live tail, or the entire period if coverage or the user mapping was unusable.
  parts.push(raw(rawStart));
  const { rows } = await tx.execute<{ total: string }>(sql`
    SELECT coalesce(sum(cost), 0) AS total FROM (${sql.join(parts, sql` UNION ALL `)}) totals
  `);
  return Number(rows[0].total);
}
