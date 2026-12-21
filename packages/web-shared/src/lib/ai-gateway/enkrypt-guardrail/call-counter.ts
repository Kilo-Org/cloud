import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  enkryptCallsMinuteRedisKey,
  enkryptOrganizationCallsMinuteRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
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
 * Organization ids are UUIDs and can arrive in any casing; one spelling keeps every request of an
 * organization in one bucket and one limiter state.
 */
function canonicalOrganizationId(organizationId: string | undefined): string | undefined {
  return organizationId?.toLowerCase();
}

type EnkryptCallBatch = {
  organizationId?: string;
  callsByMinute: ReadonlyMap<number, number>;
};

async function writeEnkryptCalls(
  batches: EnkryptCallBatch[],
  store?: EnkryptCallCountStore
): Promise<Map<string | undefined, Map<number, number>> | null> {
  const nonEmpty = batches.filter(batch => batch.callsByMinute.size > 0);
  if (nonEmpty.length === 0) return null;
  try {
    const target: EnkryptCallCountStore = store ?? (await getDeferredRedisClient());
    const pipeline = target.pipeline();
    const replyIndexes: { organizationId?: string; minute: number; index: number }[] = [];
    let index = 0;
    for (const batch of nonEmpty) {
      const organizationId = canonicalOrganizationId(batch.organizationId);
      for (const [minute, calls] of batch.callsByMinute) {
        const globalKey = enkryptCallsMinuteRedisKey(minute);
        pipeline.incrby(globalKey, calls);
        pipeline.expire(globalKey, ENKRYPT_CALL_COUNT_TTL_SECONDS);
        if (organizationId === undefined) {
          replyIndexes.push({ minute, index });
        } else {
          index += 2;
          const organizationKey = enkryptOrganizationCallsMinuteRedisKey(organizationId, minute);
          pipeline.incrby(organizationKey, calls);
          pipeline.expire(organizationKey, ENKRYPT_CALL_COUNT_TTL_SECONDS);
          replyIndexes.push({ organizationId, minute, index });
        }
        index += 2;
      }
    }
    const replies = await pipeline.exec();
    const counts = new Map<string | undefined, Map<number, number>>();
    for (const { organizationId, minute, index: replyIndex } of replyIndexes) {
      const count = Array.isArray(replies) ? replyCount(replies[replyIndex]) : null;
      if (count === null) continue;
      const byMinute = counts.get(organizationId) ?? new Map<number, number>();
      byMinute.set(minute, count);
      counts.set(organizationId, byMinute);
    }
    return counts;
  } catch (error) {
    const timedOut =
      (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError';
    warnExceptInTest(
      timedOut
        ? '[enkrypt-guardrail] call count write timed out; counts may be lost'
        : '[enkrypt-guardrail] call count write failed; counts lost',
      {
        calls: nonEmpty
          .flatMap(batch => [...batch.callsByMinute.values()])
          .reduce((sum, calls) => sum + calls, 0),
      }
    );
    return null;
  }
}

/**
 * Adds the calls to their minute buckets in one round trip. Once Redis confirmed the write, returns
 * each bucket's count after it, as the primary's `INCRBY` replied; a bucket whose reply is not a
 * count is left out. When `organizationId` is given, each call is also counted in that
 * organization's own minute bucket in the same round trip, and the returned counts are those of the
 * organization's buckets. An empty batch, a failed client read, or a failed write returns null. A
 * timed-out write may still have been applied if Redis already received it, so it is not retried.
 * `store` defaults to the deferred Redis client.
 */
export async function recordEnkryptCalls(
  callsByMinute: ReadonlyMap<number, number>,
  store?: EnkryptCallCountStore,
  organizationId?: string
): Promise<Map<number, number> | null> {
  if (callsByMinute.size === 0) return null;
  const canonical = canonicalOrganizationId(organizationId);
  const counts = await writeEnkryptCalls([{ organizationId: canonical, callsByMinute }], store);
  if (!counts) return null;
  return counts.get(canonical) ?? new Map();
}

function replyCount(reply: unknown): number | null {
  const count =
    typeof reply === 'number' || (typeof reply === 'string' && /^\d+$/.test(reply))
      ? Number(reply)
      : Number.NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export type EnkryptCallRecorder = {
  /**
   * Counts one call in `minute` for `organizationId`, when given; resolves once the write that
   * includes it settled.
   */
  add(minute: number, organizationId?: string): Promise<void>;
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
  let pending = new Map<string | undefined, Map<number, number>>();
  let next: Promise<void> | null = null;
  let previous: Promise<void> = Promise.resolve();

  const write = async () => {
    const callsByOrganization = pending;
    pending = new Map();
    next = null;
    const counts = await writeEnkryptCalls(
      [...callsByOrganization].map(([organizationId, callsByMinute]) => ({
        organizationId,
        callsByMinute,
      })),
      store
    );
    if (!counts) return;
    for (const [organizationId, callsByMinute] of callsByOrganization) {
      const organizationCounts = counts.get(organizationId);
      if (!organizationCounts) continue;
      if (organizationId === undefined) limiter.recorded(callsByMinute, organizationCounts);
      else limiter.recorded(callsByMinute, organizationCounts, organizationId);
    }
  };

  return {
    add(minute, organizationId) {
      const canonical = canonicalOrganizationId(organizationId);
      const calls = pending.get(canonical) ?? new Map<number, number>();
      calls.set(minute, (calls.get(minute) ?? 0) + 1);
      pending.set(canonical, calls);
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
  recorder: EnkryptCallRecorder = enkryptCallRecorder,
  organizationId?: string
): EnkryptCallCounter {
  const writes = new Set<Promise<void>>();
  return {
    fetch: (input, init) => {
      const minute = enkryptCallMinute(Date.now());
      writes.add(
        organizationId === undefined ? recorder.add(minute) : recorder.add(minute, organizationId)
      );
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
   * Each `organizationId` has its own minute state and shared counts; calls without one share the
   * global state. Never waits for Redis.
   */
  tryAcquire(callsPerMinute: number, organizationId?: string): boolean;
  /**
   * Tells the limiter that calls of this instance were written to the shared counts, and what the
   * counts were right after the write.
   */
  recorded(
    callsByMinute: ReadonlyMap<number, number>,
    countsByMinute: ReadonlyMap<number, number>,
    organizationId?: string
  ): void;
};

type EnkryptRateLimitState = {
  minute: number;
  /** Calls this instance admitted in `minute`. */
  admitted: number;
  /** Calls of this instance in `minute` whose counts are known to be written to Redis. */
  written: number;
  /** Calls of other instances in `minute`, as far as known. */
  others: { minute: number; calls: number } | null;
  lastReadAt: number;
  reading: boolean;
  warnedMinute: number | null;
};

/**
 * A coarse limit on the Enkrypt calls of all gateway instances together, per organization and
 * minute bucket.
 *
 * The estimate of the current minute's calls is the calls other instances made in that minute, as
 * far as known, plus the calls this instance admitted. Other instances' calls are the shared count
 * of the minute, which the call recorders write, less this instance's calls it is known to
 * include. Two sources give it, and the larger estimate wins, since counts only grow within a
 * minute:
 *
 * - Each write of this instance returns the primary's count right after it, which includes all
 *   writes so far and this instance's calls up to that write.
 * - The count is read from the closest Redis replica, in the background at most every
 *   `ENKRYPT_CALL_RATE_REFRESH_MS`, so an instance that makes few calls still learns of the others.
 *   The calls of this instance whose counts were known to be written when the read returned are
 *   taken out. A replica that trails the primary only gives a lower estimate, which is discarded.
 *   A write of this instance still in flight that the read already shows is counted twice, a
 *   conservative error of at most one batch that lasts until the calls of others exceed it.
 *
 * Each organization has its own state and shared count, so one organization's calls cannot
 * exhaust another's quota. Calls without an organization share the global state and count.
 *
 * A decision never waits for Redis and never crosses the Atlantic. The estimate trails: other
 * instances' calls appear once their recorder wrote them and this instance's next write or read
 * returned. A new minute starts from this instance's calls alone. A failed read or write keeps the
 * last estimate, so a Redis outage never stops calls. A timed-out write that Redis applied anyway
 * is counted twice for the rest of the minute.
 */
function newRateLimitState(minute: number): EnkryptRateLimitState {
  return {
    minute,
    admitted: 0,
    written: 0,
    others: null,
    lastReadAt: Number.NEGATIVE_INFINITY,
    reading: false,
    warnedMinute: null,
  };
}

export function createEnkryptCallRateLimiter(
  store?: EnkryptCallRateStore,
  now: () => number = Date.now
): EnkryptCallRateLimiter {
  const states = new Map<string | undefined, EnkryptRateLimitState>();
  let prunedMinute: number | null = null;

  /** Drops states from earlier minutes, so a long-lived instance holds only this minute's. */
  const prune = (current: number) => {
    if (prunedMinute === current) return;
    prunedMinute = current;
    for (const [organizationId, state] of states) {
      if (state.minute !== current) states.delete(organizationId);
    }
  };

  const stateFor = (organizationId: string | undefined, current: number): EnkryptRateLimitState => {
    const existing = states.get(organizationId);
    if (existing) return existing;
    const state = newRateLimitState(current);
    states.set(organizationId, state);
    return state;
  };

  const learn = (
    state: EnkryptRateLimitState,
    countMinute: number,
    count: number,
    ownCalls: number
  ) => {
    if (countMinute !== state.minute) return;
    const calls = Math.max(0, count - ownCalls);
    if (state.others?.minute !== state.minute || calls > state.others.calls) {
      state.others = { minute: state.minute, calls };
    }
  };

  const refresh = (
    state: EnkryptRateLimitState,
    organizationId: string | undefined,
    at: number
  ) => {
    if (state.reading || at - state.lastReadAt < ENKRYPT_CALL_RATE_REFRESH_MS) return;
    state.reading = true;
    state.lastReadAt = at;
    const readMinute = state.minute;
    void Promise.resolve()
      .then(() => {
        const key =
          organizationId === undefined
            ? enkryptCallsMinuteRedisKey(readMinute)
            : enkryptOrganizationCallsMinuteRedisKey(organizationId, readMinute);
        return store ? store.get(key) : getRedisClient().then(client => client.get(key));
      })
      .then(value => learn(state, readMinute, parseCount(value), state.written))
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
        state.reading = false;
      });
  };

  return {
    tryAcquire(callsPerMinute, organizationId) {
      const at = now();
      const current = enkryptCallMinute(at);
      prune(current);
      const canonical = canonicalOrganizationId(organizationId);
      const state = stateFor(canonical, current);
      if (current !== state.minute) {
        state.minute = current;
        state.admitted = 0;
        state.written = 0;
        state.lastReadAt = Number.NEGATIVE_INFINITY;
      }
      refresh(state, canonical, at);
      const counted =
        state.admitted + (state.others?.minute === state.minute ? state.others.calls : 0);
      if (counted >= callsPerMinute) {
        if (state.warnedMinute !== state.minute) {
          state.warnedMinute = state.minute;
          warnExceptInTest(
            '[enkrypt-guardrail] call rate limit reached; blocking calls fail closed',
            {
              calls_per_minute: callsPerMinute,
              counted_calls: counted,
            }
          );
        }
        return false;
      }
      state.admitted += 1;
      return true;
    },
    recorded(callsByMinute, countsByMinute, organizationId) {
      const current = enkryptCallMinute(now());
      prune(current);
      const state = stateFor(canonicalOrganizationId(organizationId), current);
      state.written += callsByMinute.get(state.minute) ?? 0;
      const count = countsByMinute.get(state.minute);
      if (count !== undefined) learn(state, state.minute, count, state.written);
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
