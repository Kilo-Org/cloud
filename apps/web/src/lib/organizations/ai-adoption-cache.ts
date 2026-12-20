import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  organizationAIAdoptionLockRedisKey,
  organizationAIAdoptionRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';

const CACHE_TTL_SECONDS = 60 * 60;
// Above the 10s bounded replica read timeout, so a live compute does not lose its lock.
const LOCK_TTL_MS = 15_000;
// Returned callers compute themselves once this budget expires rather than waiting forever.
const WAIT_BUDGET_MS = 12_000;
const INITIAL_POLL_MS = 50;
const MAX_POLL_MS = 500;

// Deletes the lock only while this owner still holds it, so an owner that outlived its TTL
// cannot release the lock a later owner acquired.
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

type CacheKeyInput = Parameters<typeof organizationAIAdoptionRedisKey>[0];

type CacheRead<T> = { found: true; value: T } | { found: false; unavailable: boolean };

async function readCachedEntry<T>(
  input: CacheKeyInput,
  schema: z.ZodType<T>
): Promise<CacheRead<T>> {
  let cached: unknown;
  try {
    const redis = await getRedisClient();
    cached = await redis.get<string>(organizationAIAdoptionRedisKey(input));
  } catch (error) {
    console.warn('AI adoption cache read failed', {
      organizationId: input.organizationId,
      error,
    });
    return { found: false, unavailable: true };
  }
  if (typeof cached !== 'string') return { found: false, unavailable: false };
  let raw: unknown;
  try {
    raw = JSON.parse(cached);
  } catch {
    return { found: false, unavailable: false };
  }
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? { found: true, value: parsed.data }
    : { found: false, unavailable: false };
}

/** Redis is only a cache: a failed read or write falls back to the database. */
export async function readCachedAIAdoption<T>(
  input: CacheKeyInput,
  schema: z.ZodType<T>
): Promise<T | null> {
  const cached = await readCachedEntry(input, schema);
  return cached.found ? cached.value : null;
}

export async function writeCachedAIAdoption(input: CacheKeyInput, value: unknown): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(organizationAIAdoptionRedisKey(input), JSON.stringify(value), {
      ex: CACHE_TTL_SECONDS,
    });
  } catch (error) {
    console.warn('AI adoption cache write failed', {
      organizationId: input.organizationId,
      error,
    });
  }
}

export type GetOrComputeCachedAIAdoptionOptions<T> = {
  /** Values for which this returns false, such as degraded responses, are not cached. */
  shouldCache?: (value: T) => boolean;
  /** Timing overrides for tests; production uses the module defaults. */
  lockTtlMs?: number;
  waitBudgetMs?: number;
  pollIntervalMs?: number;
  pollMaxMs?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function releaseLock(
  lockKey: ReturnType<typeof organizationAIAdoptionLockRedisKey>,
  token: string
): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.eval(RELEASE_LOCK_SCRIPT, [lockKey], [token]);
  } catch (error) {
    console.warn('AI adoption cache lock release failed', { error });
  }
}

async function computeAndCache<T>(
  input: CacheKeyInput,
  compute: () => Promise<T>,
  shouldCache: (value: T) => boolean
): Promise<T> {
  const value = await compute();
  if (shouldCache(value)) await writeCachedAIAdoption(input, value);
  return value;
}

/**
 * Reads a cached value, or computes it under a Redis single-flight lock. Waiting callers poll
 * with backoff, re-reading the cache and re-contending for the lock so they take over promptly
 * if the owner releases without caching; if the wait budget expires or Redis is unavailable they
 * fail open to computing, so a request never hangs on the lock.
 */
export async function getOrComputeCachedAIAdoption<T>(
  input: CacheKeyInput,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  options: GetOrComputeCachedAIAdoptionOptions<T> = {}
): Promise<T> {
  const {
    shouldCache = () => true,
    lockTtlMs = LOCK_TTL_MS,
    waitBudgetMs = WAIT_BUDGET_MS,
    pollIntervalMs = INITIAL_POLL_MS,
    pollMaxMs = MAX_POLL_MS,
  } = options;

  const lockKey = organizationAIAdoptionLockRedisKey(input);
  const deadline = Date.now() + waitBudgetMs;
  let delay = pollIntervalMs;

  while (true) {
    const cached = await readCachedEntry(input, schema);
    if (cached.found) return cached.value;
    // A failed Redis read makes every Redis call fail; skip the lock and compute directly.
    if (cached.unavailable) break;

    const token = randomUUID();
    let acquisition: 'acquired' | 'held' | 'unavailable';
    try {
      const redis = await getRedisClient();
      const result = await redis.set(lockKey, token, { nx: true, px: lockTtlMs });
      acquisition = result === 'OK' ? 'acquired' : 'held';
    } catch (error) {
      console.warn('AI adoption cache lock unavailable', {
        organizationId: input.organizationId,
        error,
      });
      acquisition = 'unavailable';
    }

    if (acquisition === 'acquired') {
      try {
        // A previous owner may have populated the entry just before releasing the lock.
        const recheck = await readCachedEntry(input, schema);
        if (recheck.found) return recheck.value;
        return await computeAndCache(input, compute, shouldCache);
      } finally {
        await releaseLock(lockKey, token);
      }
    }

    if (acquisition === 'unavailable') break;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, pollMaxMs);
  }

  return await computeAndCache(input, compute, shouldCache);
}
