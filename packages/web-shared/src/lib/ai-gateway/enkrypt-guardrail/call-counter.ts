import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import { enkryptCallsMinuteRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const MINUTE_MS = 60_000;

export const ENKRYPT_CALL_COUNT_WINDOW_MINUTES = 24 * 60;
/**
 * A bucket's TTL restarts with each write, which can come at the end of its minute, so it is kept a
 * few minutes beyond the window for its oldest bucket to still be there when read.
 */
export const ENKRYPT_CALL_COUNT_TTL_SECONDS = (ENKRYPT_CALL_COUNT_WINDOW_MINUTES + 5) * 60;

export type EnkryptCallCountStore = {
  pipeline(): {
    incrby(key: string, increment: number): unknown;
    expire(key: string, seconds: number): unknown;
    exec(): Promise<unknown>;
  };
  mget(keys: string[]): Promise<unknown[]>;
};

/** Minutes since the Unix epoch. */
export function enkryptCallMinute(at: number): number {
  return Math.floor(at / MINUTE_MS);
}

/**
 * Adds the calls to their minute buckets in one round trip. Never rejects: a failed write, or a
 * failed read of the Redis token, only loses the counts. A timed-out write may still have been
 * applied, since the abort does not stop a request Redis already received; it is not retried, so
 * the counts are never added twice. `store` defaults to the deferred Redis client.
 */
export async function recordEnkryptCalls(
  callsByMinute: ReadonlyMap<number, number>,
  store?: EnkryptCallCountStore
): Promise<void> {
  if (callsByMinute.size === 0) return;
  try {
    const target: EnkryptCallCountStore = store ?? (await getDeferredRedisClient());
    const pipeline = target.pipeline();
    for (const [minute, calls] of callsByMinute) {
      const key = enkryptCallsMinuteRedisKey(minute);
      pipeline.incrby(key, calls);
      pipeline.expire(key, ENKRYPT_CALL_COUNT_TTL_SECONDS);
    }
    await pipeline.exec();
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    warnExceptInTest(
      timedOut
        ? '[enkrypt-guardrail] call count write timed out; counts may be lost'
        : '[enkrypt-guardrail] call count write failed; counts lost',
      {
        calls: [...callsByMinute.values()].reduce((sum, calls) => sum + calls, 0),
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }
}

export type EnkryptCallCounter = {
  /** `fetch` that counts each request it starts in the minute it starts in. */
  fetch: typeof fetch;
  /**
   * Writes the calls counted since the last flush; pass it to `after()` once the guardrail made
   * its last call. A gateway request in `sfo1` writes to the Redis primary in `fra1`, so the
   * counts of a request are written together, after its calls rather than before each one.
   */
  flush: () => Promise<void>;
};

export function countEnkryptCalls(
  baseFetch: typeof fetch = fetch,
  store?: EnkryptCallCountStore
): EnkryptCallCounter {
  let pending = new Map<number, number>();
  return {
    fetch: (input, init) => {
      const minute = enkryptCallMinute(Date.now());
      pending.set(minute, (pending.get(minute) ?? 0) + 1);
      return baseFetch(input, init);
    },
    flush: async () => {
      const calls = pending;
      pending = new Map();
      await recordEnkryptCalls(calls, store);
    },
  };
}

export type EnkryptCallCounts = {
  /** Start of each minute bucket, oldest first, as epoch milliseconds. */
  bucketStarts: number[];
  calls: number[];
};

function parseCount(value: unknown): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/**
 * Calls per minute over the `minutes` complete buckets before the current one, which is still
 * filling up. `store` defaults to the Redis client.
 */
export async function getEnkryptCallCounts(
  now = Date.now(),
  minutes = ENKRYPT_CALL_COUNT_WINDOW_MINUTES,
  store?: EnkryptCallCountStore
): Promise<EnkryptCallCounts> {
  const current = enkryptCallMinute(now);
  const bucketMinutes = Array.from({ length: minutes }, (_, index) => current - minutes + index);
  const target: EnkryptCallCountStore = store ?? (await getRedisClient());
  const values = await target.mget(bucketMinutes.map(enkryptCallsMinuteRedisKey));
  return {
    bucketStarts: bucketMinutes.map(minute => minute * MINUTE_MS),
    calls: bucketMinutes.map((_, index) => parseCount(values[index])),
  };
}
