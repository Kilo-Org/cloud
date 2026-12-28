import { randomUUID } from 'node:crypto';

import { seatUpdateLockPool } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { stripeSeatUpdateLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const SEAT_UPDATE_LOCK_TTL_MS = 900_000;
const SEAT_UPDATE_LOCK_WAIT_TIMEOUT_MS = 30_000;
const SEAT_UPDATE_LOCK_RETRY_INTERVAL_MS = 50;

function seatUpdateLockTimeoutError(): Error {
  return new Error('A seat update is already in progress for this subscription. Please try again.');
}

// Takes the lock, or confirms this request already holds it. The Upstash client retries a
// request whose connection dropped, and a retry of a `SET NX` that was already applied
// would otherwise read as another request holding the lock.
const ACQUIRE_SEAT_UPDATE_LOCK_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Deletes the lock only while this request still owns it, so a request that outlived its TTL
// cannot release the lock a later request holds.
const RELEASE_SEAT_UPDATE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const seatUpdateLockTails = new Map<string, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withProcessSeatUpdateLock<T>(
  subscriptionStripeId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const previous = seatUpdateLockTails.get(subscriptionStripeId);
  const gate = Promise.withResolvers<void>();
  const tail = (previous ?? Promise.resolve()).then(() => gate.promise);
  seatUpdateLockTails.set(subscriptionStripeId, tail);
  void tail.then(() => {
    if (seatUpdateLockTails.get(subscriptionStripeId) === tail) {
      seatUpdateLockTails.delete(subscriptionStripeId);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (previous) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw seatUpdateLockTimeoutError();
      const waited = await Promise.race([
        previous.then(() => true),
        new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (!waited) throw seatUpdateLockTimeoutError();
    }
    return await run();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    gate.resolve();
  }
}

async function withDbSeatUpdateLock<T>(
  subscriptionStripeId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  // Use the dedicated lock pool: the advisory lock is held across external Stripe calls,
  // and a primary-pool connection would occupy the pool the update's own queries use.
  const client = await seatUpdateLockPool.connect();
  let acquired = false;
  try {
    for (;;) {
      // Same key as the previous transaction-scoped advisory lock, so instances on either
      // version still exclude each other during a rolling deploy.
      const result = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [subscriptionStripeId]
      );
      if (result.rows[0]?.locked) {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) throw seatUpdateLockTimeoutError();
      await sleep(SEAT_UPDATE_LOCK_RETRY_INTERVAL_MS);
    }
    return await run();
  } finally {
    let destroyConnection = false;
    if (acquired) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [subscriptionStripeId]);
      } catch {
        // Returning a session with the lock still held would leak it; drop the connection.
        destroyConnection = true;
      }
    }
    if (destroyConnection) {
      client.release(true);
    } else {
      client.release();
    }
  }
}

async function withRedisSeatUpdateLock<T>(
  subscriptionStripeId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const redis = await getRedisClient().catch(() => null);
  if (!redis) {
    warnExceptInTest('Seat update lock using Postgres advisory lock; Redis is unavailable', {
      subscriptionStripeId,
    });
    return withDbSeatUpdateLock(subscriptionStripeId, deadline, run);
  }

  const key = stripeSeatUpdateLockRedisKey(subscriptionStripeId);
  const token = randomUUID();
  let lockMayBeHeld = false;
  try {
    for (;;) {
      let acquired: number;
      try {
        acquired = Number(
          await redis.eval(ACQUIRE_SEAT_UPDATE_LOCK_SCRIPT, [key], [token, SEAT_UPDATE_LOCK_TTL_MS])
        );
      } catch {
        // The SET may have been applied before the failure, so keep the token through `run`;
        // the database advisory lock serializes this request with every other seat update.
        lockMayBeHeld = true;
        warnExceptInTest('Seat update lock using Postgres advisory lock; Redis acquire failed', {
          subscriptionStripeId,
        });
        return await withDbSeatUpdateLock(subscriptionStripeId, deadline, run);
      }
      if (acquired === 1) {
        lockMayBeHeld = true;
        break;
      }
      if (Date.now() >= deadline) throw seatUpdateLockTimeoutError();
      await sleep(SEAT_UPDATE_LOCK_RETRY_INTERVAL_MS);
    }
    // A request whose Redis call failed falls back to the database advisory lock alone, so a
    // Redis-lock holder must take that same database lock for the whole run to exclude it
    // during the Stripe calls rather than only at commit.
    return await withDbSeatUpdateLock(subscriptionStripeId, deadline, run);
  } finally {
    if (lockMayBeHeld) {
      try {
        await redis.eval(RELEASE_SEAT_UPDATE_LOCK_SCRIPT, [key], [token]);
      } catch {
        // The TTL releases it.
      }
    }
  }
}

export async function withSeatUpdateLock<T>(
  subscriptionStripeId: string,
  run: () => Promise<T>
): Promise<T> {
  const deadline = Date.now() + SEAT_UPDATE_LOCK_WAIT_TIMEOUT_MS;
  return withProcessSeatUpdateLock(subscriptionStripeId, deadline, () =>
    withRedisSeatUpdateLock(subscriptionStripeId, deadline, run)
  );
}
