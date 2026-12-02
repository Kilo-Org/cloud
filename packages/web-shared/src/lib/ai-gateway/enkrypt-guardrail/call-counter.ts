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
 * Adds the calls to their minute buckets in one round trip and returns whether Redis confirmed
 * the write. An empty batch, a failed client read, or a failed write returns false. A timed-out
 * write may still have been applied if Redis already received it, so it is not retried.
 * `store` defaults to the deferred Redis client.
 */
export async function recordEnkryptCalls(
  callsByMinute: ReadonlyMap<number, number>,
  store?: EnkryptCallCountStore
): Promise<boolean> {
  if (callsByMinute.size === 0) return false;
  try {
    const target: EnkryptCallCountStore = store ?? (await getDeferredRedisClient());
    const pipeline = target.pipeline();
    for (const [minute, calls] of callsByMinute) {
      const key = enkryptCallsMinuteRedisKey(minute);
      pipeline.incrby(key, calls);
      pipeline.expire(key, ENKRYPT_CALL_COUNT_TTL_SECONDS);
    }
    await pipeline.exec();
    return true;
  } catch (error) {
    const timedOut =
      (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError';
    warnExceptInTest(
      timedOut
        ? '[enkrypt-guardrail] call count write timed out; counts may be lost'
        : '[enkrypt-guardrail] call count write failed; counts lost',
      {
        calls: [...callsByMinute.values()].reduce((sum, calls) => sum + calls, 0),
      }
    );
    return false;
  }
}

export type EnkryptCallRecorder = {
  /** Counts one call in `minute`; resolves once the write that includes it settled. */
  add(minute: number): Promise<void>;
};

/**
 * Writes the calls of all requests of this instance as they start, so other instances see them
 * within about one write rather than after the request that made them. A gateway instance in
 * `sfo1` writes to the Redis primary in `fra1`, so at most one write is in flight: calls that
 * start meanwhile, or in the same tick, are batched into the next one. No request waits for it.
 */
export function createEnkryptCallRecorder(
  store?: EnkryptCallCountStore,
  limiter: Pick<EnkryptCallRateLimiter, 'recorded'> = enkryptCallRateLimiter
): EnkryptCallRecorder {
  let pending = new Map<number, number>();
  let next: Promise<void> | null = null;
  let previous: Promise<void> = Promise.resolve();

  const write = async () => {
    const calls = pending;
    pending = new Map();
    next = null;
    if (await recordEnkryptCalls(calls, store)) limiter.recorded(calls);
  };

  return {
    add(minute) {
      pending.set(minute, (pending.get(minute) ?? 0) + 1);
      if (!next) {
        // Never rejects, so a failed write cannot stop the writes after it.
        next = previous.then(write).catch(() => {});
        previous = next;
      }
      return next;
    },
  };
}

export type EnkryptCallCounter = {
  /** `fetch` that counts each request it starts in the minute it starts in. */
  fetch: typeof fetch;
  /**
   * Resolves once the counts of the calls started so far are written or failed to be; pass it to
   * `after()` once the guardrail made its last call, so the function lives until they are.
   */
  written: () => Promise<void>;
};

export function countEnkryptCalls(
  baseFetch: typeof fetch = fetch,
  recorder: EnkryptCallRecorder = enkryptCallRecorder
): EnkryptCallCounter {
  const writes = new Set<Promise<void>>();
  return {
    fetch: (input, init) => {
      writes.add(recorder.add(enkryptCallMinute(Date.now())));
      return baseFetch(input, init);
    },
    written: async () => {
      await Promise.all(writes);
    },
  };
}

/** How old the shared count a rate limit decision is based on may get. */
export const ENKRYPT_CALL_RATE_REFRESH_MS = 1_000;

export type EnkryptCallRateStore = {
  get(key: string): Promise<unknown>;
};

export type EnkryptCallRateLimiter = {
  /**
   * Whether one more Enkrypt call may start now under `callsPerMinute`, counting it when it may.
   * Never waits for Redis.
   */
  tryAcquire(callsPerMinute: number): boolean;
  /** Tells the limiter that calls of this instance were written to the shared counts. */
  recorded(callsByMinute: ReadonlyMap<number, number>): void;
};

/**
 * A coarse limit on the Enkrypt calls of all gateway instances together, per minute bucket.
 *
 * The estimate of the current minute's calls is the shared count of that minute, which the call
 * recorder writes, plus the calls this instance admitted that the count does not include yet: those
 * whose counts were not known to be written when the read started. The shared count
 * is read from the closest Redis replica, in the background at most every
 * `ENKRYPT_CALL_RATE_REFRESH_MS`, so a decision never waits for Redis and never crosses the
 * Atlantic. The estimate trails: other instances' calls appear once their recorder wrote them,
 * usually within a write's round trip, and the next read picked that up. A new minute starts from
 * this instance's calls alone. A write of this instance that the replica does not show yet is missed until the next
 * read, and one in flight during the read may be counted twice. A failed read keeps the last
 * count, so a Redis outage never stops calls.
 */
export function createEnkryptCallRateLimiter(
  store?: EnkryptCallRateStore,
  now: () => number = Date.now
): EnkryptCallRateLimiter {
  let minute = enkryptCallMinute(now());
  /** Calls this instance admitted in `minute`. */
  let admitted = 0;
  /** Calls of this instance in `minute` whose counts are known to be written to Redis. */
  let written = 0;
  let shared: { minute: number; count: number; writtenAtRead: number } | null = null;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let reading = false;
  let warnedMinute: number | null = null;

  const refresh = (at: number) => {
    if (reading || at - lastReadAt < ENKRYPT_CALL_RATE_REFRESH_MS) return;
    reading = true;
    lastReadAt = at;
    const readMinute = minute;
    const writtenAtRead = written;
    void Promise.resolve()
      .then(() => {
        const key = enkryptCallsMinuteRedisKey(readMinute);
        return store ? store.get(key) : getRedisClient().then(client => client.get(key));
      })
      .then(value => {
        if (readMinute === minute) {
          shared = {
            minute: readMinute,
            count: parseCount(value),
            writtenAtRead,
          };
        }
      })
      .catch((error: unknown) => {
        const timedOut =
          (error instanceof DOMException || error instanceof Error) &&
          error.name === 'TimeoutError';
        warnExceptInTest(
          timedOut
            ? '[enkrypt-guardrail] call rate count read timed out; using the last count'
            : '[enkrypt-guardrail] call rate count read failed; using the last count'
        );
      })
      .finally(() => {
        reading = false;
      });
  };

  return {
    tryAcquire(callsPerMinute) {
      const at = now();
      const current = enkryptCallMinute(at);
      if (current !== minute) {
        minute = current;
        admitted = 0;
        written = 0;
        lastReadAt = Number.NEGATIVE_INFINITY;
      }
      refresh(at);
      const counted =
        shared?.minute === minute ? shared.count + admitted - shared.writtenAtRead : admitted;
      if (counted >= callsPerMinute) {
        if (warnedMinute !== minute) {
          warnedMinute = minute;
          warnExceptInTest('[enkrypt-guardrail] call rate limit reached; calls fail open', {
            calls_per_minute: callsPerMinute,
            counted_calls: counted,
          });
        }
        return false;
      }
      admitted += 1;
      return true;
    },
    recorded(callsByMinute) {
      written += callsByMinute.get(minute) ?? 0;
    },
  };
}

/** The rate limiter shared by the guardrails of this instance. */
export const enkryptCallRateLimiter = createEnkryptCallRateLimiter();

/** The call recorder shared by the guardrails of this instance. */
export const enkryptCallRecorder = createEnkryptCallRecorder();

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
