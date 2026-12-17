import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { IdentityStoreError, withIdentityStore } from '../../src/db/client';
import {
  PAT_LOOKUP_DEADLINE_MS,
  PAT_LOOKUP_LEASE_MS,
  type BotKeyLookupStore,
  type PatLookupStore,
  type PatRow,
  identityStoreBotKeyLookup,
  identityStorePatLookup,
  lookupBotKeyHash,
  lookupLimiter,
  lookupPatHash,
} from '../../src/pat/lookup';

type FakeClient = {
  options: { connectionTimeoutMillis?: number };
  connected: boolean;
  ended: boolean;
  connect: () => Promise<void>;
  end: () => Promise<void>;
  query: () => Promise<never>;
  on: (event: string, listener: () => void) => void;
};

const created: FakeClient[] = [];
let connectBehavior: (client: FakeClient) => Promise<void> = async () => undefined;
let queryBehavior: (client: FakeClient) => Promise<never> = () =>
  new Promise<never>(() => undefined);

vi.mock('pg', () => {
  class DatabaseError extends Error {}
  class Client {
    options: { connectionTimeoutMillis?: number };
    connected = false;
    ended = false;

    constructor(options: { connectionTimeoutMillis?: number }) {
      this.options = options;
      created.push(this);
    }

    on() {}

    async connect() {
      await connectBehavior(this);
      this.connected = true;
    }

    query() {
      return queryBehavior(this);
    }

    async end() {
      this.ended = true;
    }
  }
  const pgMock = {
    Client,
    DatabaseError,
    Pool: class {},
    types: { getTypeParser: () => () => undefined },
  };
  return { default: pgMock, ...pgMock };
});

function waitUntilCollector() {
  const promises: Promise<unknown>[] = [];
  return {
    context: { waitUntil: (promise: Promise<unknown>) => void promises.push(promise) },
    promises,
  };
}

async function failureOf(work: () => Promise<unknown>): Promise<IdentityStoreError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof IdentityStoreError) return error;
    throw error;
  }
  throw new Error('expected an identity-store failure');
}

const patRow = (): PatRow => ({
  patId: 'pat-1',
  accountId: 'oauth/subject',
  audience: 'kilo:gateway',
  scope: 'kilo:gateway:inference',
  orgId: null,
  expiresAt: new Date(Date.now() + 60_000),
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_800_000_000_000);
  created.length = 0;
  connectBehavior = async () => undefined;
  queryBehavior = () => new Promise<never>(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PAT lookup deadlines', () => {
  it('passes the caller’s remaining deadline to PAT and bot-key stores', async () => {
    const hash = 'ab'.repeat(32);
    const now = Date.now();
    const patDeadlines: Array<number | undefined> = [];
    const botDeadlines: Array<number | undefined> = [];
    await lookupPatHash(
      hash,
      async (_hash, deadlineMs) => {
        patDeadlines.push(deadlineMs);
        return null;
      },
      4,
      lookupLimiter(),
      now
    );
    await lookupBotKeyHash(
      hash,
      async (_hash, deadlineMs) => {
        botDeadlines.push(deadlineMs);
        return null;
      },
      4,
      lookupLimiter(),
      now
    );
    expect(patDeadlines).toEqual([PAT_LOOKUP_DEADLINE_MS]);
    expect(botDeadlines).toEqual([PAT_LOOKUP_DEADLINE_MS]);
  });

  it('gives a coalesced lookup only its remaining budget after waiting', async () => {
    const hash = 'cd'.repeat(32);
    const limiter = lookupLimiter();
    const firstWork = Promise.withResolvers<PatRow | null>();
    const deadlines: Array<number | undefined> = [];
    const first = lookupPatHash(
      hash,
      (_hash, deadlineMs) => {
        deadlines.push(deadlineMs);
        return firstWork.promise;
      },
      4,
      limiter,
      Date.now()
    );
    await vi.advanceTimersByTimeAsync(1000);
    const second = lookupPatHash(
      hash,
      async (_hash, deadlineMs) => {
        deadlines.push(deadlineMs);
        return null;
      },
      4,
      limiter,
      Date.now()
    );
    await vi.advanceTimersByTimeAsync(1500);
    firstWork.resolve(patRow());
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual({ status: 'not_found' });
    expect(await first).toEqual({
      status: 'found',
      record: expect.objectContaining({ patId: 'pat-1' }),
    });
    expect(deadlines).toHaveLength(2);
    expect(deadlines[1]).toBeGreaterThan(0);
    expect(deadlines[1]).toBeLessThan(PAT_LOOKUP_DEADLINE_MS);
  });

  it('ends a stalled PAT lookup client and releases its lease at the lookup deadline', async () => {
    const { context, promises } = waitUntilCollector();
    const store: PatLookupStore = identityStorePatLookup('postgres://pat@db/uts', context);
    const limiter = lookupLimiter();
    const pending = lookupPatHash('ef'.repeat(32), store, 4, limiter, Date.now());
    await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
    expect(await pending).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toHaveLength(1);
    expect(created[0]?.ended).toBe(true);
    expect(promises).toHaveLength(1);
    await Promise.all(promises);
    expect(limiter.leases.size).toBe(0);
    expect(PAT_LOOKUP_LEASE_MS).toBeGreaterThan(PAT_LOOKUP_DEADLINE_MS);
  });

  it('ends a stalled bot-key lookup client at its lookup deadline', async () => {
    const { context, promises } = waitUntilCollector();
    const store: BotKeyLookupStore = identityStoreBotKeyLookup('postgres://pat@db/uts', context);
    const limiter = lookupLimiter();
    const pending = lookupBotKeyHash('12'.repeat(32), store, 4, limiter, Date.now());
    await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
    expect(await pending).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toHaveLength(1);
    expect(created[0]?.ended).toBe(true);
    expect(promises).toHaveLength(1);
    await Promise.all(promises);
    expect(limiter.leases.size).toBe(0);
  });

  it('caps the lookup deadline and refuses non-positive deadlines', async () => {
    const { context, promises } = waitUntilCollector();
    const store: PatLookupStore = identityStorePatLookup('postgres://pat@db/uts', context);
    const hash = new Uint8Array(32);
    const over = store(hash, PAT_LOOKUP_DEADLINE_MS * 10).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
    const failure = await over;
    expect(failure).toBeInstanceOf(IdentityStoreError);
    expect(failure).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    expect(created).toHaveLength(1);
    expect(created[0]?.options).toMatchObject({ connectionTimeoutMillis: PAT_LOOKUP_DEADLINE_MS });
    expect(created[0]?.ended).toBe(true);
    await Promise.all(promises);

    const before = created.length;
    for (const deadlineMs of [0, -1]) {
      const refused = await store(hash, deadlineMs).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(IdentityStoreError);
      expect(refused).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    }
    expect(created).toHaveLength(before);
  });

  it('bounds connect and work together by the operation deadline', async () => {
    const { context, promises } = waitUntilCollector();
    connectBehavior = () => new Promise(resolve => setTimeout(resolve, 60));
    const pending = failureOf(() =>
      withIdentityStore(
        'postgres://pat@db/uts',
        context,
        async store => {
          await store.rows({ text: 'SELECT 1', values: [] }, z.unknown());
          return 'unreachable';
        },
        { connectDeadlineMillis: 1000, operationDeadlineMillis: 100 }
      )
    );
    await vi.advanceTimersByTimeAsync(60);
    expect(created[0]?.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(40);
    const error = await pending;
    expect(error).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    expect(created[0]?.ended).toBe(true);
    await Promise.all(promises);
  });

  it('refuses non-positive deadlines and shares one operation timer', async () => {
    const { context, promises } = waitUntilCollector();
    for (const options of [
      { connectDeadlineMillis: 0 },
      { operationDeadlineMillis: 0 },
      { connectDeadlineMillis: -1, operationDeadlineMillis: -1 },
    ]) {
      const error = await failureOf(() =>
        withIdentityStore('postgres://pat@db/uts', context, async () => null, options)
      );
      expect(error).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    }
    expect(created).toHaveLength(0);

    connectBehavior = () => new Promise<never>(() => undefined);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const pending = failureOf(() =>
      withIdentityStore('postgres://pat@db/uts', context, async () => 'unreachable', {
        connectDeadlineMillis: 100,
        operationDeadlineMillis: 100,
      })
    );
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
    expect(created).toHaveLength(1);
    expect(created[0]?.ended).toBe(true);
    await Promise.all(promises);
  });
});
