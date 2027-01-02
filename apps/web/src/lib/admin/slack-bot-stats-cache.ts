import type { SlackBotStatsResponse } from '@/lib/admin/slack-bot-stats';

// The admin Slack bot page polls the stats endpoint every 60 seconds. Keep a
// bounded, short-lived cache of the seven-query aggregation so repeated polls
// and concurrent admin tabs share one replica read without serving stale data
// for long. The TTL exceeds the 60s poll interval because React Query restarts
// the interval only after the response completes, so an entry created at load
// completion must still be live for the next scheduled poll.
export const SLACK_BOT_STATS_CACHE_TTL_MS = 65_000;
export const SLACK_BOT_STATS_CACHE_MAX_ENTRIES = 100;

type CacheEntry = {
  expiresAt: number;
  promise: Promise<SlackBotStatsResponse>;
};

type InFlightEntry = {
  generation: number;
  promise: Promise<SlackBotStatsResponse>;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let cacheGeneration = 0;

// Most admin tabs poll a single window, so remember the last requested key to
// avoid hashing the key and reordering the LRU map on every poll.
let lastDays: number | undefined;
let lastLimit: number | undefined;
let lastEntry: CacheEntry | undefined;

function cacheKeyFor(days: number, limit: number): string {
  return `${days}:${limit}`;
}

function promoteLastEntryInCache(): void {
  if (!lastEntry || lastDays === undefined || lastLimit === undefined) return;
  const lastKey = cacheKeyFor(lastDays, lastLimit);
  if (cache.get(lastKey) !== lastEntry) return;
  cache.delete(lastKey);
  cache.set(lastKey, lastEntry);
}

export function getCachedSlackBotStats(
  days: number,
  limit: number,
  loader: () => Promise<SlackBotStatsResponse>
): Promise<SlackBotStatsResponse> {
  const now = Date.now();
  if (days === lastDays && limit === lastLimit && lastEntry && lastEntry.expiresAt > now) {
    return lastEntry.promise;
  }

  const cacheKey = cacheKeyFor(days, limit);
  const cached = cache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh LRU position.
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      lastDays = days;
      lastLimit = limit;
      lastEntry = cached;
      return cached.promise;
    }
    cache.delete(cacheKey);
    if (lastEntry === cached) {
      lastDays = undefined;
      lastLimit = undefined;
      lastEntry = undefined;
    }
  }

  const pending = inFlight.get(cacheKey);
  if (pending && pending.generation === cacheGeneration) {
    return pending.promise;
  }

  const startGeneration = cacheGeneration;
  const promise = Promise.resolve(loader())
    .then(value => {
      if (startGeneration === cacheGeneration) {
        const entry: CacheEntry = {
          expiresAt: Date.now() + SLACK_BOT_STATS_CACHE_TTL_MS,
          promise,
        };
        cache.set(cacheKey, entry);
        lastDays = days;
        lastLimit = limit;
        lastEntry = entry;
        while (cache.size > SLACK_BOT_STATS_CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          if (cache.get(oldestKey) === lastEntry) {
            // The last-hit key skipped map reordering on its fast path; treat
            // it as most recently used before evicting anything else.
            promoteLastEntryInCache();
            continue;
          }
          cache.delete(oldestKey);
        }
      }
      return value;
    })
    .finally(() => {
      if (inFlight.get(cacheKey)?.promise === promise) {
        inFlight.delete(cacheKey);
      }
    });

  inFlight.set(cacheKey, { generation: startGeneration, promise });
  return promise;
}

export function invalidateSlackBotStatsCache(): void {
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
  lastDays = undefined;
  lastLimit = undefined;
  lastEntry = undefined;
}
