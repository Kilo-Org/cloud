import { sql } from 'drizzle-orm';

import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { verifiedRoutingHoursSql } from '@/lib/auto-routing-analytics/task-row-source';
import { ISO_HOUR_FORMAT } from '@/lib/usage-analytics/coverage';
import { readableCoverage } from '@/lib/usage-analytics/read';
import { timedUsageQuery } from '@/lib/usage-query';

/**
 * The earliest hour, at or after the start of general usage coverage as reads
 * see it, whose task labels are verified against the current general usage
 * build, as an ISO hour, or null when there is no such hour. Verified hours
 * before the coverage start, such as one before a coverage gap, do not count.
 * It is global: the hours tables have no scope, so every scope, window and
 * filter gets the same value.
 *
 * The verified hours are read fresh, without a cache, in a statement of their
 * own, so the value can disagree with the labels of a read that ran alongside
 * it when a routing hour is checked in between.
 */
export async function getTaskLabelsAvailableSince(route: string): Promise<string | null> {
  const { coverage } = await readableCoverage();
  return timedUsageQuery(
    {
      db: readDb,
      route,
      queryLabel: 'task_labels_available_since',
      scope: 'user',
      period: null,
      omitErrorMessage: true,
    },
    async tx => {
      const result = await tx.execute<{ hour: string }>(sql`
        SELECT to_char(v.hour AT TIME ZONE 'UTC', ${ISO_HOUR_FORMAT}) AS hour
        FROM (${verifiedRoutingHoursSql(coverage.startDate, null)}) v
        ORDER BY v.hour
        LIMIT 1
      `);
      return result.rows[0]?.hour ?? null;
    }
  );
}
