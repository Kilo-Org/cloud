import { sql, type SQL } from 'drizzle-orm';
import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { loadDailyDays, planRollupSegments, usageSourceSql } from '@/lib/usage-analytics/query';

// A long, fragmented period must not generate a UNION branch per missing hour or stale day.
const MAX_ROLLUP_SEGMENTS = 16;

export type KiloPassPeriodInferenceWindow = {
  userId: string;
  startInclusiveIso: string;
  /** Exclusive upper bound; defaults to PostgreSQL `now()` when omitted. */
  endExclusiveIso?: string;
};

/**
 * Sum a user's personal inference usage over `[startInclusiveIso, endExclusiveIso)` to the
 * microdollar. Whole built UTC days and hours come from the rollup tables, while leading and
 * trailing partial hours, gaps, unbuilt hours, hours pending a late-arrival rebuild and the live
 * tail come from raw usage in the same repeatable-read snapshot. An empty window returns 0.
 */
export async function readKiloPassPeriodInferenceMicrodollars(
  tx: DrizzleConnection,
  params: KiloPassPeriodInferenceWindow
): Promise<number> {
  const { userId, startInclusiveIso, endExclusiveIso } = params;
  const upper = endExclusiveIso === undefined ? sql`now()` : sql`${endExclusiveIso}::timestamptz`;
  // Merge adjacent built hours. Only whole-hour boundaries go through the JS rollup planner;
  // both the period bounds and now() retain PostgreSQL's microsecond precision. A rollup hour
  // must end at or before the window's upper bound, and hours with a pending late arrival are
  // left to raw usage until the hourly rollup is rebuilt.
  const { rows: windows } = await tx.execute<{ start: string; end: string; numericId: number }>(sql`
    SELECT lower(span)::text AS start, upper(span)::text AS end, u.user_numeric_id AS "numericId"
    FROM kilocode_users u
    CROSS JOIN unnest((
      SELECT range_agg(tstzrange(h.hour, h.hour + interval '1 hour'))
      FROM usage_hourly_hours h
      WHERE h.hour >= ${startInclusiveIso}::timestamptz
        AND h.hour < date_trunc('hour', LEAST(${upper}, now()), 'UTC')
        AND NOT EXISTS (
          SELECT 1 FROM usage_hourly_late_arrivals l WHERE l.hour = h.hour
        )
    )) AS span
    WHERE u.id = ${userId} AND u.user_numeric_id IS NOT NULL
    ORDER BY lower(span)
    LIMIT ${MAX_ROLLUP_SEGMENTS + 1}
  `);

  const raw = (start: string, end: SQL) => sql`
    SELECT sum(cost) AS cost FROM microdollar_usage
    WHERE kilo_user_id = ${userId} AND organization_id IS NULL
      AND created_at >= ${start}::timestamptz
      AND created_at < ${end}
  `;

  const parts = [];
  const first = windows[0];
  const last = windows.at(-1);
  let rawStart = startInclusiveIso;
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
        parts.push(raw(rawStart, sql`${window.start}::timestamptz`));
        rawStart = window.end;
      }
    }
  }
  // The live tail, or the entire period if coverage or the user mapping was unusable.
  parts.push(raw(rawStart, upper));
  const { rows } = await tx.execute<{ total: string }>(sql`
    SELECT coalesce(sum(cost), 0) AS total FROM (${sql.join(parts, sql` UNION ALL `)}) totals
  `);
  return Number(rows[0].total);
}

/** Admin display only. Read the completion markers and costs in one repeatable-read snapshot. */
export async function readAdminKiloPassUsageMicrodollars(
  tx: DrizzleTransaction,
  userId: string,
  periodStart: string
): Promise<number> {
  return readKiloPassPeriodInferenceMicrodollars(tx, { userId, startInclusiveIso: periodStart });
}
