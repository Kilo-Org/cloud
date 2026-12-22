import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PAT_LOOKUP_PATH,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as identityClient from '../../src/db/client';
import type { WaitUntil } from '../../src/db/client';
import { orgBotKeys, personalAccessTokens } from '../../src/db/tables';
import {
  MAX_IN_FLIGHT_TOUCHES,
  PAT_TOUCH_BATCH_SIZE,
  PAT_TOUCH_FLUSH_DELAY_MS,
  PAT_TOUCH_INTERVAL_MS,
  PAT_TOUCH_LEASE_MS,
  PAT_TOUCH_MEMORY,
  botKeyLastUsedTouch,
  clearPatTouches,
  invalidatePatTouch,
  patLastUsedTouch,
  patRecordIsLive,
  patTouchScheduler,
  patTouches,
  touchBotKeyLastUsed,
  touchPatLastUsed,
} from '../../src/pat/last-used';
import { handlePatLookup } from '../../src/pat/http';

const HASH = 'ab'.repeat(32);

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function after(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function settleFlush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(PAT_TOUCH_FLUSH_DELAY_MS);
}

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

function found(patId: string): UtsPatLookupResult {
  return {
    status: 'found',
    record: {
      patId,
      subject: 'oauth/test-subject',
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      org: null,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    },
  };
}

function lookupRequest(): Request {
  return new Request(`https://uts.example.test${UTS_PAT_LOOKUP_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: HASH }),
  });
}

async function answerWith(result: UtsPatLookupResult, touch: (patId: string) => void) {
  const response = await handlePatLookup(lookupRequest(), {
    environment: 'production',
    callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
    lookup: async () => result,
    touch,
  });
  return { status: response.status, body: await response.text() };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the PAT last-used touch', () => {
  it('touches only a live, found PAT', async () => {
    const touch = vi.fn();
    const patId = crypto.randomUUID();
    const active = await answerWith(found(patId), touch);
    expect(active.body).toContain('"status":"found"');
    expect(touch).toHaveBeenCalledExactlyOnceWith(patId);

    touch.mockClear();
    expect(await answerWith({ status: 'not_found' }, touch)).toEqual({
      status: 200,
      body: '{"status":"not_found"}',
    });
    expect(await answerWith({ status: 'rate_limited', retryAfterSeconds: 1 }, touch)).toEqual({
      status: 429,
      body: '{"status":"rate_limited","retryAfterSeconds":1}',
    });
    expect(await answerWith({ status: 'unavailable', retryAfterSeconds: 2 }, touch)).toEqual({
      status: 503,
      body: '{"status":"unavailable","retryAfterSeconds":2}',
    });
    expect(touch).not.toHaveBeenCalled();
  });

  it('does not touch a PAT that expired between the query and the answer', async () => {
    const touch = vi.fn<(patId: string) => void>();
    const record = found(crypto.randomUUID());
    if (record.status !== 'found') throw new Error('expected found');
    expect(
      await answerWith({ status: 'found', record: { ...record.record, expiresAt: 1 } }, touch)
    ).toEqual({
      status: 200,
      body: '{"status":"not_found"}',
    });
    expect(touch).not.toHaveBeenCalled();
  });

  it('answers the lookup when the scheduler throws', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await answerWith(found(crypto.randomUUID()), () => {
        throw new Error('scheduler failed');
      })
    ).toEqual({ status: 200, body: expect.stringContaining('"status":"found"') });
    expect(JSON.stringify(logs.mock.calls)).toContain('uts.pat_lookup.touch_failed');
  });

  it('touches a PAT at most once an hour and again after the hour', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    let now = 1_800_000_000_000;
    const schedule = patTouchScheduler(context, touch, touches, () => now);

    schedule('pat-a');
    await settleFlush();
    expect(touch).toHaveBeenCalledExactlyOnceWith(['pat-a']);

    now += PAT_TOUCH_INTERVAL_MS - 1;
    schedule('pat-a');
    expect(touch).toHaveBeenCalledTimes(1);

    now += 1;
    schedule('pat-a');
    await settleFlush();
    expect(touch).toHaveBeenCalledTimes(2);
    expect(touch).toHaveBeenLastCalledWith(['pat-a']);
  });

  it('coalesces admitted ids into one sorted deduplicated batch', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    const schedule = patTouchScheduler(context, touch, touches, () => 1_800_000_000_000);

    schedule('pat-b');
    schedule('pat-a');
    schedule('pat-b');
    expect(touch).not.toHaveBeenCalled();

    await settleFlush();
    expect(touch).toHaveBeenCalledExactlyOnceWith(['pat-a', 'pat-b']);
  });

  it('flushes a full batch immediately in one deterministically sorted call', () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    const schedule = patTouchScheduler(context, touch, touches, () => 1_800_000_000_000);

    for (let index = 0; index < PAT_TOUCH_BATCH_SIZE; index++) {
      schedule(`pat-${String(PAT_TOUCH_BATCH_SIZE - index).padStart(3, '0')}`);
    }

    expect(touch).toHaveBeenCalledTimes(1);
    const patIds = touch.mock.calls[0]?.[0] ?? [];
    expect(patIds).toHaveLength(PAT_TOUCH_BATCH_SIZE);
    expect(patIds).toEqual([...patIds].sort());
    expect(new Set(patIds).size).toBe(PAT_TOUCH_BATCH_SIZE);
    expect(touches.pending.size).toBe(0);
  });

  it('promotes hits to MRU without extending the hour and moves re-admitted expired ids to MRU', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    let now = 1_800_000_000_000;
    const admittedAt = now;
    const schedule = patTouchScheduler(context, touch, touches, () => now);

    schedule('hot');
    schedule('cold');
    now += 1_000;
    schedule('hot');
    expect([...touches.lastTouched.keys()]).toEqual(['cold', 'hot']);
    expect(touches.lastTouched.get('hot')).toBe(admittedAt);

    now = admittedAt + PAT_TOUCH_INTERVAL_MS;
    schedule('cold');
    expect([...touches.lastTouched.keys()]).toEqual(['hot', 'cold']);
    expect(touches.lastTouched.get('cold')).toBe(now);
    expect(touches.lastTouched.get('hot')).toBe(admittedAt);

    schedule('hot');
    expect([...touches.lastTouched.keys()]).toEqual(['cold', 'hot']);
    expect(touches.lastTouched.get('hot')).toBe(now);

    await settleFlush();
    expect(touch).toHaveBeenCalledExactlyOnceWith(['cold', 'hot']);
  });

  it('keeps one entry per PAT up to a bounded LRU memory and evicts the coldest id', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const now = 1_800_000_000_000;
    const schedule = patTouchScheduler(
      context,
      async () => undefined,
      touches,
      () => now
    );

    for (let index = 0; index < PAT_TOUCH_MEMORY; index++) {
      schedule(`pat-${index}`);
      if ((index + 1) % PAT_TOUCH_BATCH_SIZE === 0) await vi.advanceTimersByTimeAsync(0);
    }
    expect(touches.lastTouched.size).toBe(PAT_TOUCH_MEMORY);

    const admittedAt = touches.lastTouched.get('pat-0');
    schedule('pat-0');
    expect(touches.lastTouched.get('pat-0')).toBe(admittedAt);
    expect([...touches.lastTouched.keys()].pop()).toBe('pat-0');

    schedule(`pat-${PAT_TOUCH_MEMORY}`);
    expect(touches.lastTouched.size).toBe(PAT_TOUCH_MEMORY);
    expect(touches.lastTouched.has('pat-0')).toBe(true);
    expect(touches.lastTouched.has('pat-1')).toBe(false);
    expect(touches.lastTouched.has(`pat-${PAT_TOUCH_MEMORY}`)).toBe(true);

    await settleFlush();
  });

  it('bounds in-flight batches and drops excess touches before admitting them', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const resolvers: Array<() => void> = [];
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resolvers.push(resolve);
      return promise;
    });
    const schedule = patTouchScheduler(context, touch, touches, () => 0);
    let nextId = 0;
    const fillBatch = () => {
      for (let index = 0; index < PAT_TOUCH_BATCH_SIZE; index++) schedule(`pat-${nextId++}`);
    };

    for (let index = 0; index < MAX_IN_FLIGHT_TOUCHES; index++) fillBatch();
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES);

    fillBatch();
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES);
    expect(touches.pending.size).toBe(PAT_TOUCH_BATCH_SIZE);

    schedule('pat-over');
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES);
    expect(touches.lastTouched.has('pat-over')).toBe(false);

    resolvers[0]?.();
    await settleMicrotasks();
    schedule('pat-after');
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES + 1);
    expect(touch.mock.calls[MAX_IN_FLIGHT_TOUCHES]?.[0]).not.toContain('pat-over');
    expect(touches.lastTouched.has('pat-after')).toBe(true);
  });

  it('frees a lapsed in-flight slot whose touch never settles', () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    let now = 0;
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(
      () => Promise.withResolvers<void>().promise
    );
    const schedule = patTouchScheduler(context, touch, touches, () => now);
    let nextId = 0;
    const fillBatch = () => {
      for (let index = 0; index < PAT_TOUCH_BATCH_SIZE; index++) schedule(`pat-${nextId++}`);
    };

    for (let index = 0; index < MAX_IN_FLIGHT_TOUCHES; index++) fillBatch();
    fillBatch();
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES);

    now += PAT_TOUCH_LEASE_MS;
    schedule('pat-after');
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES + 1);
    expect(touches.lastTouched.has('pat-after')).toBe(true);
  });

  it('recovers pending ids after a cancelled flush owner lease lapses', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    let now = 0;
    const schedule = patTouchScheduler(context, touch, touches, () => now);

    schedule('pat-a');
    const firstOwner = touches.flushOwner;
    now += PAT_TOUCH_LEASE_MS;
    schedule('pat-b');
    expect(touches.flushOwner).not.toBe(firstOwner);

    await settleFlush();
    expect(touch).toHaveBeenCalledExactlyOnceWith(['pat-a', 'pat-b']);
  });

  it('removes ids from remembered and pending state on explicit invalidation', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    const schedule = patTouchScheduler(context, touch, touches, () => 0);

    schedule('pat-a');
    schedule('pat-b');
    invalidatePatTouch(touches, 'pat-a');
    expect(touches.lastTouched.has('pat-a')).toBe(false);
    expect(touches.pending.has('pat-a')).toBe(false);
    expect(touches.lastTouched.has('pat-b')).toBe(true);
    expect(touches.pending.has('pat-b')).toBe(true);

    clearPatTouches(touches);
    expect(touches.lastTouched.size).toBe(0);
    expect(touches.pending.size).toBe(0);

    await settleFlush();
    expect(touch).not.toHaveBeenCalled();
  });

  it('treats a record as live only while its whole-second expiry is ahead', () => {
    expect(patRecordIsLive({ expiresAt: 100 }, 99_999)).toBe(true);
    expect(patRecordIsLive({ expiresAt: 100 }, 100_000)).toBe(false);
    expect(patRecordIsLive({ expiresAt: 100 }, 100_999)).toBe(false);
    expect(patRecordIsLive({ expiresAt: 101 }, 100_999)).toBe(true);
  });

  it('does not touch a PAT whose lookup outlives the request deadline', async () => {
    const touch = vi.fn();
    const { promise: lookupFinished, resolve: finishLookup } = Promise.withResolvers<void>();
    const response = await handlePatLookup(lookupRequest(), {
      environment: 'production',
      callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
      lookup: async () => {
        // The handler answers 503 at its real 4.5-second deadline; this test needs that clock.
        await after(4600);
        finishLookup();
        return found(crypto.randomUUID());
      },
      touch,
    });
    expect(response.status).toBe(503);
    await lookupFinished;
    await after(0);
    expect(touch).not.toHaveBeenCalled();
  }, 7000);

  it('swallows a failed background touch instead of rejecting waitUntil', async () => {
    vi.useFakeTimers();
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { context, promises } = waitUntilCollector();
    const schedule = patTouchScheduler(
      context,
      async () => {
        throw new Error('database down');
      },
      patTouches(),
      () => 0
    );

    expect(() => schedule('pat-a')).not.toThrow();
    await settleFlush();
    await expect(Promise.all(promises)).resolves.toBeDefined();
    expect(JSON.stringify(logs.mock.calls)).toContain('uts.pat_lookup.touch_failed');
  });

  it('flushes pending ids after a busy in-flight slot frees without a new admission', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const resolvers: Array<() => void> = [];
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resolvers.push(resolve);
      return promise;
    });
    const schedule = patTouchScheduler(context, touch, touches, () => 0);
    let nextId = 0;
    const fillBatch = () => {
      for (let index = 0; index < PAT_TOUCH_BATCH_SIZE; index++) schedule(`pat-${nextId++}`);
    };

    for (let index = 0; index < MAX_IN_FLIGHT_TOUCHES; index++) fillBatch();
    fillBatch();
    await settleFlush();
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES);
    expect(touches.pending.size).toBe(PAT_TOUCH_BATCH_SIZE);

    resolvers[0]?.();
    await settleMicrotasks();
    expect(touch).toHaveBeenCalledTimes(MAX_IN_FLIGHT_TOUCHES + 1);
    expect(touch.mock.calls[MAX_IN_FLIGHT_TOUCHES]?.[0]).toHaveLength(PAT_TOUCH_BATCH_SIZE);
    expect(touches.pending.size).toBe(0);
  });

  it('reschedules pending work on a cache hit after a lapsed flush owner', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    let now = 0;
    const schedule = patTouchScheduler(context, touch, touches, () => now);

    schedule('pat-a');
    now += PAT_TOUCH_LEASE_MS;
    schedule('pat-a');
    expect(touches.flushOwner).not.toBeNull();

    await settleFlush();
    expect(touch).toHaveBeenCalledExactlyOnceWith(['pat-a']);
  });

  it('does not preempt an active batching timer when an earlier batch finishes', async () => {
    vi.useFakeTimers();
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const first = Promise.withResolvers<void>();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(() => first.promise);
    const schedule = patTouchScheduler(context, touch, touches, () => 0);

    for (let index = 0; index < PAT_TOUCH_BATCH_SIZE; index++) schedule(`batch-${index}`);
    expect(touch).toHaveBeenCalledTimes(1);

    schedule('partial');
    expect(touches.flushOwner).not.toBeNull();
    first.resolve();
    await settleMicrotasks();

    expect(touch).toHaveBeenCalledTimes(1);
    expect(touches.pending.has('partial')).toBe(true);

    await settleFlush();
    expect(touch).toHaveBeenCalledTimes(2);
    expect(touch).toHaveBeenLastCalledWith(['partial']);
  });

  it('keeps default PAT and org bot key schedulers from sharing a pending batch', async () => {
    vi.useFakeTimers();
    const updates: unknown[] = [];
    const fakeDb = {
      update: (table: unknown) => ({
        set: () => ({
          where: async () => {
            updates.push(table);
          },
        }),
      }),
    };
    vi.spyOn(identityClient, 'withIdentityStore').mockImplementation(
      async (_connection, _context, work) => {
        const store = {
          drizzle: <Result>(run: (db: typeof fakeDb) => PromiseLike<Result>) =>
            Promise.resolve(run(fakeDb)),
        } as unknown as identityClient.IdentityStore;
        return work(store);
      }
    );

    const { context, promises } = waitUntilCollector();
    const env = {
      IDENTITY_STORE: { connectionString: 'postgres://example.test/identity' },
    } as unknown as Parameters<typeof patLastUsedTouch>[0];
    const touchPat = patLastUsedTouch(env, context);
    const touchBot = botKeyLastUsedTouch(env, context);
    touchPat('pat-default-isolation');
    touchBot('bot-default-isolation');

    await settleFlush();
    expect(updates).toHaveLength(2);
    expect(updates).toContain(personalAccessTokens);
    expect(updates).toContain(orgBotKeys);
    await expect(Promise.all(promises)).resolves.toBeDefined();
  });

  it('derives both last-used cutoffs from the shared touch interval', async () => {
    const predicates: SQL[] = [];
    const fakeDb = {
      update: () => ({
        set: () => ({
          where: async (condition: SQL) => {
            predicates.push(condition);
          },
        }),
      }),
    };
    vi.spyOn(identityClient, 'withIdentityStore').mockImplementation(
      async (_connection, _context, work) => {
        const store = {
          drizzle: <Result>(run: (db: typeof fakeDb) => PromiseLike<Result>) =>
            Promise.resolve(run(fakeDb)),
        } as unknown as identityClient.IdentityStore;
        return work(store);
      }
    );

    const { context } = waitUntilCollector();
    await touchPatLastUsed('postgres://example.test/identity', context, 'pat-cutoff');
    await touchBotKeyLastUsed('postgres://example.test/identity', context, 'bot-cutoff');

    expect(predicates).toHaveLength(2);
    const dialect = new PgDialect();
    for (const predicate of predicates) {
      const { sql: text, params } = dialect.sqlToQuery(predicate);
      expect(text).toContain('make_interval(secs => $');
      expect(params).toContain(PAT_TOUCH_INTERVAL_MS / 1000);
    }
  });

  it('keeps a delayed batch inside the waitUntil promise it registered', async () => {
    vi.useFakeTimers();
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const context: WaitUntil = { waitUntil };
    const touches = patTouches();
    const touch = vi.fn<(patIds: readonly string[]) => Promise<void>>(async () => undefined);
    const schedule = patTouchScheduler(context, touch, touches, () => 0);

    schedule('pat-a');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await settleFlush();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledExactlyOnceWith(['pat-a']);
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  });

  it('releases the delayed flush owner when waitUntil registration throws', () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const context: WaitUntil = {
      waitUntil: () => {
        throw new Error('request context closed');
      },
    };
    const touches = patTouches();
    const schedule = patTouchScheduler(
      context,
      async () => undefined,
      touches,
      () => 0
    );

    schedule('pat-a');
    expect(touches.flushOwner).toBeNull();
  });

  it('no-ops touch batches without connecting when the id list is empty', async () => {
    const { context, promises } = waitUntilCollector();
    await expect(touchPatLastUsed('postgres://invalid', context, [])).resolves.toBeUndefined();
    await expect(touchBotKeyLastUsed('postgres://invalid', context, [])).resolves.toBeUndefined();
    expect(promises).toHaveLength(0);
  });

  it('is a no-op without an identity-store binding', () => {
    const { context, promises } = waitUntilCollector();
    const schedule = patLastUsedTouch({}, context);
    expect(() => schedule('pat-a')).not.toThrow();
    expect(promises).toHaveLength(0);
  });
});
