import { captureException } from '@sentry/nextjs';
import { and, eq, gt, gte, lt } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { feature, usage_daily } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const AUTOCOMPLETE_USAGE_START_DAY = '2026-11-01';
const AUTOCOMPLETE_USAGE_END_DAY = '2026-12-01';

/** Upper bound for the process-local result cache; oldest entries are evicted first. */
export const AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES = 1000;
/** November 2026 usage is historical, so a resolved answer stays valid for this long. */
export const AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS = 60 * 60 * 1000;
/** Client-side bound on the usage read, matching the previous statement timeout. */
export const AUTOCOMPLETE_NOVEMBER_USAGE_QUERY_TIMEOUT_MS = 5_000;

type CacheEntry = { value: boolean; expiresAt: number };

const cache = new Map<number, CacheEntry>();
const inFlight = new Map<number, Promise<boolean>>();

function readCachedUsage(userNumericId: number): boolean | undefined {
  const entry = cache.get(userNumericId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(userNumericId);
    return undefined;
  }
  // Refresh insertion order so the map acts as an LRU.
  cache.delete(userNumericId);
  cache.set(userNumericId, entry);
  return entry.value;
}

function cacheUsage(userNumericId: number, value: boolean): void {
  cache.delete(userNumericId);
  cache.set(userNumericId, {
    value,
    expiresAt: Date.now() + AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS,
  });
  while (cache.size > AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Removes cached results for one user, or the entire cache when called without an argument.
 * Also detaches any in-flight lookup so it cannot repopulate the cache with a stale answer.
 */
export function invalidateAutocompleteNovemberUsageCache(userNumericId?: number): void {
  if (userNumericId === undefined) {
    cache.clear();
    inFlight.clear();
    return;
  }
  cache.delete(userNumericId);
  inFlight.delete(userNumericId);
}

/**
 * Runs the usage read on a checked-out pool connection, racing it against a client-side
 * timer. On timeout the connection is destroyed (`release(true)`) so the slow query cannot
 * keep occupying a replica pool slot; a late connection checkout is destroyed as well.
 */
function queryAutocompleteUsageRows(
  text: string,
  values: unknown[]
): Promise<{ rows: { day: string }[] }> {
  return new Promise((resolve, reject) => {
    let client: PoolClient | undefined;
    let settled = false;

    function settle(callback: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    }

    const timer = setTimeout(() => {
      settle(() => {
        client?.release(true);
        reject(new Error('Query read timeout'));
      });
    }, AUTOCOMPLETE_NOVEMBER_USAGE_QUERY_TIMEOUT_MS);

    readDb.$client.connect().then(
      checkedOut => {
        if (settled) {
          checkedOut.release(true);
          return;
        }
        client = checkedOut;
        checkedOut.query<{ day: string }>({ text, values }).then(
          result =>
            settle(() => {
              checkedOut.release();
              resolve(result);
            }),
          error =>
            settle(() => {
              checkedOut.release(error instanceof Error ? error : true);
              reject(error);
            })
        );
      },
      error => settle(() => reject(error))
    );
  });
}

async function queryAutocompleteUsage(
  userNumericId: number
): Promise<{ ok: true; value: boolean } | { ok: false; value: false }> {
  try {
    const compiled = readDb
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
      .limit(1)
      .toSQL();
    // Supavisor rejects startup-packet `statement_timeout`, so the read is bounded client side.
    const result = await queryAutocompleteUsageRows(compiled.sql, compiled.params);
    return { ok: true, value: result.rows.length > 0 };
  } catch (error) {
    captureException(error, { tags: { source: 'autocomplete_removed_notification' } });
    return { ok: false, value: false };
  }
}

/**
 * Whether the user made at least one successful request attributed to the autocomplete feature
 * in November 2026, read from `usage_daily`. A failed database read reports to Sentry and
 * answers false.
 */
export async function hadAutocompleteUsageInNovember2026(userNumericId: number): Promise<boolean> {
  const cached = readCachedUsage(userNumericId);
  if (cached !== undefined) return cached;

  const pending = inFlight.get(userNumericId);
  if (pending) return pending;

  const lookup: Promise<boolean> = queryAutocompleteUsage(userNumericId).then(result => {
    // Invalidation detaches this user's inFlight entry (or clears the map globally), so a stale
    // lookup is no longer the active one and cannot repopulate the cache. Checking this per user
    // keeps one user's invalidation from affecting unrelated users' in-flight lookups.
    if (result.ok && inFlight.get(userNumericId) === lookup) {
      cacheUsage(userNumericId, result.value);
    }
    return result.value;
  });
  inFlight.set(userNumericId, lookup);

  try {
    return await lookup;
  } finally {
    if (inFlight.get(userNumericId) === lookup) {
      inFlight.delete(userNumericId);
    }
  }
}
