import { captureException } from '@sentry/nextjs';
import { and, eq, gt, gte, lt, sql } from 'drizzle-orm';
import { feature, usage_daily } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const AUTOCOMPLETE_USAGE_START_DAY = '2026-11-01';
const AUTOCOMPLETE_USAGE_END_DAY = '2026-12-01';

/**
 * Whether the user made at least one successful request attributed to the autocomplete feature
 * in November 2026, read from `usage_daily`. A failed database read reports to Sentry and
 * answers false.
 */
export async function hadAutocompleteUsageInNovember2026(userNumericId: number): Promise<boolean> {
  try {
    const rows = await readDb.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
      return tx
        .select({ day: usage_daily.day })
        .from(usage_daily)
        .innerJoin(feature, eq(feature.feature_id, usage_daily.feature_id))
        .where(
          and(
            eq(usage_daily.user_numeric_id, userNumericId),
            gte(usage_daily.day, AUTOCOMPLETE_USAGE_START_DAY),
            lt(usage_daily.day, AUTOCOMPLETE_USAGE_END_DAY),
            eq(feature.feature, 'autocomplete'),
            gt(usage_daily.request_count, usage_daily.error_count)
          )
        )
        .limit(1);
    });
    return rows.length > 0;
  } catch (error) {
    captureException(error, { tags: { source: 'autocomplete_removed_notification' } });
    return false;
  }
}
