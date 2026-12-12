import { randomUUID } from 'node:crypto';

import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { cronRunLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

// Takes the lock, or confirms this run already holds it. The Upstash client retries a
// request whose connection dropped, and a retry of a `SET NX` that was already applied
// would otherwise read as another run holding the lock.
const ACQUIRE_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Deletes the lock only while this run still owns it, so a run that outlived its TTL
// cannot release the lock a later run holds.
const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export type CronRunLockResult<T> = { locked: true } | { locked: false; value: T };

type Acquisition = 'acquired' | 'locked' | 'unavailable';

async function acquire(name: string, token: string, ttlMs: number): Promise<Acquisition> {
  try {
    const redis = await getRedisClient();
    const result = await redis.eval(ACQUIRE_SCRIPT, [cronRunLockRedisKey(name)], [token, ttlMs]);
    return Number(result) === 1 ? 'acquired' : 'locked';
  } catch {
    warnExceptInTest(JSON.stringify({ type: 'cron_run_lock_unavailable', name, stage: 'acquire' }));
    return 'unavailable';
  }
}

async function release(name: string, token: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.eval(RELEASE_SCRIPT, [cronRunLockRedisKey(name)], [token]);
  } catch {
    // The TTL releases it.
    warnExceptInTest(JSON.stringify({ type: 'cron_run_lock_unavailable', name, stage: 'release' }));
  }
}

/**
 * Runs `run` unless a previous run of the cron `name` still holds its lock, so
 * runs that outlast their schedule interval do not overlap. The lock is a Redis
 * key with a TTL, which `ttlMs` must keep above the function's `maxDuration`: a
 * run killed without releasing it frees it when the TTL ends. It is released
 * only by the run that holds it.
 *
 * Redis being unreachable does not stop the cron: `run` goes ahead unlocked,
 * and whatever it writes must stay safe under overlap.
 */
export async function withCronRunLock<T>(
  name: string,
  ttlMs: number,
  run: () => Promise<T>
): Promise<CronRunLockResult<T>> {
  const token = randomUUID();
  const acquisition = await acquire(name, token, ttlMs);
  if (acquisition === 'locked') return { locked: true };
  try {
    return { locked: false, value: await run() };
  } finally {
    // An unavailable acquire may still have set the key before its reply was lost.
    await release(name, token);
  }
}
