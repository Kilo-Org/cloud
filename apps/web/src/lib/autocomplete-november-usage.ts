import { captureException } from '@sentry/nextjs';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { autocompleteUsedNovember2026RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { AUTOCOMPLETE_MODEL } from '@kilocode/web-shared/lib/constants';

// The upstream model ids the FIM handler recorded in `microdollar_usage.model` for Codestral and
// Mercury Edit autocomplete. Chat models such as `mistralai/codestral-2508` or `inception/mercury-*`
// are deliberately excluded.
const AUTOCOMPLETE_USAGE_MODELS = [AUTOCOMPLETE_MODEL, 'mercury-edit-2'];
const AUTOCOMPLETE_USAGE_START = '2026-11-01T00:00:00Z';
const AUTOCOMPLETE_USAGE_END = '2026-12-01T00:00:00Z';
const AUTOCOMPLETE_USAGE_CACHE_TTL_SECONDS = 6 * 7 * 24 * 60 * 60;

async function readCachedAutocompleteUsage(userId: string): Promise<boolean | null> {
  try {
    const redis = await getRedisClient();
    const cached = await redis.get<string>(autocompleteUsedNovember2026RedisKey(userId));
    if (cached === 'true') return true;
    if (cached === 'false') return false;
    return null;
  } catch (error) {
    console.warn('Autocomplete notification cache read failed', { error });
    return null;
  }
}

async function writeCachedAutocompleteUsage(userId: string, used: boolean): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(autocompleteUsedNovember2026RedisKey(userId), String(used), {
      ex: AUTOCOMPLETE_USAGE_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    console.warn('Autocomplete notification cache write failed', { error });
  }
}

/**
 * Whether the user made at least one successful autocomplete call in November 2026, cached in
 * Redis. A failed database read reports to Sentry and answers false without caching.
 */
export async function hadAutocompleteUsageInNovember2026(userId: string): Promise<boolean> {
  const cached = await readCachedAutocompleteUsage(userId);
  if (cached !== null) return cached;

  let used: boolean;
  try {
    const rows = await readDb.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
      return tx
        .select({ id: microdollar_usage.id })
        .from(microdollar_usage)
        .where(
          and(
            eq(microdollar_usage.kilo_user_id, userId),
            gte(microdollar_usage.created_at, AUTOCOMPLETE_USAGE_START),
            lt(microdollar_usage.created_at, AUTOCOMPLETE_USAGE_END),
            inArray(microdollar_usage.model, AUTOCOMPLETE_USAGE_MODELS),
            eq(microdollar_usage.has_error, false)
          )
        )
        .limit(1);
    });
    used = rows.length > 0;
  } catch (error) {
    captureException(error, { tags: { source: 'autocomplete_removed_notification' } });
    return false;
  }
  await writeCachedAutocompleteUsage(userId, used);
  return used;
}
