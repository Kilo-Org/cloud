import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as dbClient from '../../src/db/client';
import type * as rpcAuth from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';
import { generateFeedKey } from '../../src/keys/ed25519';
import {
  bootstrapState,
  FORGOTTEN_KIDS_KEY,
  publishedKeys,
  SignerStateSchema,
  storedSignerState,
  type SignerState,
} from '../../src/keys/lifecycle';
import type * as revocationStore from '../../src/revocation/store';

const feedBackfill = vi.hoisted(() => ({
  entered: 0,
  gate: null as Promise<void> | null,
  onEntered: null as (() => void) | null,
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('cloudflare:durable-objects', () => ({
  retryable: () => undefined,
}));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof rpcAuth>();
  return {
    ...actual,
    verifyDoRpcAuth: (async () => ({ mode: 'verified' as const })) as typeof actual.verifyDoRpcAuth,
  };
});

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof dbClient>();
  return {
    ...actual,
    withIdentityStore: (async (...args: Parameters<typeof actual.withIdentityStore>) =>
      await args[2]({} as never)) as typeof actual.withIdentityStore,
  };
});

vi.mock('../../src/revocation/store', async importOriginal => {
  const actual = await importOriginal<typeof revocationStore>();
  return {
    ...actual,
    readFeedEntries: (async () => {
      feedBackfill.entered += 1;
      feedBackfill.onEntered?.();
      if (feedBackfill.gate !== null) await feedBackfill.gate;
      return { status: 'read' as const, entries: [], rev: 0 };
    }) as typeof actual.readFeedEntries,
  };
});

const { UtsFeedDO, FEED_ALARM_INTERVAL_MS, FEED_BACKFILL_DEADLINE_MS, FEED_LOAD_LEASE_MS } =
  await import('../../src/feed/UtsFeedDO');

const KEY_STATE = 'feed-key-state';
const FEED_ID = 'production:feed:0';

type CorruptSetup = { state?: unknown; forgotten?: unknown; badKey?: boolean };

function objectId(name: string, jurisdiction: 'eu' | 'none' = 'eu') {
  return {
    name,
    jurisdiction,
    equals: (other: unknown) => {
      const candidate = other as { name?: string; jurisdiction?: string } | undefined;
      return (
        candidate?.name === name && (candidate.jurisdiction ?? 'none') === (jurisdiction ?? 'none')
      );
    },
    toString: () => name,
  };
}

class FakeStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  readonly getCalls: string[] = [];
  readonly getBatches: string[][] = [];
  transactionCalls = 0;
  getAlarmCalls = 0;
  readonly setAlarms: number[] = [];
  beforeGet: (() => Promise<void>) | null = null;
  beforeTransaction: (() => Promise<void>) | null = null;
  beforeTxnPut: (() => Promise<void>) | null = null;
  beforeTxnSetAlarm: (() => Promise<void>) | null = null;
  afterTransaction: (() => Promise<void>) | null = null;
  readonly #getFaults = new Map<string, Error[]>();
  readonly #transactionFaults: Error[] = [];
  readonly #getAlarmFaults: Error[] = [];
  readonly #setAlarmFaults: Error[] = [];

  failNextGet(key: string, times = 1, message = `storage.get(${key}) failed`): void {
    const queue = this.#getFaults.get(key) ?? [];
    for (let index = 0; index < times; index += 1) queue.push(new Error(message));
    this.#getFaults.set(key, queue);
  }

  failNextTransaction(times = 1, message = 'storage.transaction failed'): void {
    for (let index = 0; index < times; index += 1) {
      this.#transactionFaults.push(new Error(message));
    }
  }

  failNextGetAlarm(times = 1, message = 'storage.getAlarm failed'): void {
    for (let index = 0; index < times; index += 1) {
      this.#getAlarmFaults.push(new Error(message));
    }
  }

  failNextSetAlarm(times = 1, message = 'storage.setAlarm failed'): void {
    for (let index = 0; index < times; index += 1) {
      this.#setAlarmFaults.push(new Error(message));
    }
  }

  async get(keys: string | string[]): Promise<unknown> {
    const list = Array.isArray(keys) ? keys : [keys];
    if (Array.isArray(keys)) this.getBatches.push([...list]);
    this.getCalls.push(...list);
    if (this.beforeGet !== null) await this.beforeGet();
    await Promise.resolve();
    for (const key of list) {
      const fault = this.#getFaults.get(key)?.shift();
      if (fault !== undefined) throw fault;
    }
    if (Array.isArray(keys)) {
      const found = new Map<string, unknown>();
      for (const key of list) {
        if (this.data.has(key)) found.set(key, this.data.get(key));
      }
      return found;
    }
    return this.data.get(keys);
  }

  async transaction<T>(
    fn: (txn: {
      put: (key: string, value: unknown) => Promise<void>;
      delete: (key: string) => Promise<void>;
      setAlarm: (at: number) => Promise<void>;
    }) => Promise<T>
  ): Promise<T> {
    this.transactionCalls += 1;
    if (this.beforeTransaction !== null) await this.beforeTransaction();
    await Promise.resolve();
    const fault = this.#transactionFaults.shift();
    if (fault !== undefined) throw fault;
    const puts = new Map<string, unknown>();
    const deletes = new Set<string>();
    let alarm: number | undefined;
    const result = await fn({
      put: async (key, value) => {
        if (this.beforeTxnPut !== null) await this.beforeTxnPut();
        puts.set(key, value);
        deletes.delete(key);
      },
      delete: async key => {
        puts.delete(key);
        deletes.add(key);
      },
      setAlarm: async at => {
        if (this.beforeTxnSetAlarm !== null) await this.beforeTxnSetAlarm();
        const alarmFault = this.#setAlarmFaults.shift();
        if (alarmFault !== undefined) throw alarmFault;
        alarm = at;
      },
    });
    for (const [key, value] of puts) this.data.set(key, value);
    for (const key of deletes) this.data.delete(key);
    if (alarm !== undefined) {
      this.setAlarms.push(alarm);
      this.alarm = alarm;
    }
    if (this.afterTransaction !== null) await this.afterTransaction();
    return result;
  }

  async getAlarm(): Promise<number | null> {
    this.getAlarmCalls += 1;
    await Promise.resolve();
    const fault = this.#getAlarmFaults.shift();
    if (fault !== undefined) throw fault;
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    await Promise.resolve();
    const fault = this.#setAlarmFaults.shift();
    if (fault !== undefined) throw fault;
    this.setAlarms.push(at);
    this.alarm = at;
  }
}

function makeEnv(): Env {
  return {
    UTS_ENVIRONMENT: 'production',
    DO_JURISDICTION: 'eu',
    PAT_LOOKUP_CONNECTIONS: '10',
    WEBAUTHN_RP_ID: 'example.com',
    WEBAUTHN_ORIGINS: 'https://example.com',
    IDENTITY_STORE: { connectionString: 'postgres://unused' },
    UTS_FEED_DO: {
      idFromName: (name: string) => objectId(name),
      jurisdiction: (_jurisdiction: string) => ({
        idFromName: (name: string) => objectId(name),
      }),
    },
  } as unknown as Env;
}

function begin(storage: FakeStorage, id = objectId(FEED_ID)) {
  let loaded: Promise<void> = Promise.resolve();
  const background: Promise<unknown>[] = [];
  const ctx = {
    id,
    storage,
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      loaded = fn();
      return loaded;
    },
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  };
  const instance = new UtsFeedDO(ctx as unknown as DurableObjectState, makeEnv());
  return { instance, loaded, background };
}

async function start(
  storage: FakeStorage,
  id = objectId(FEED_ID)
): Promise<InstanceType<typeof UtsFeedDO>> {
  const { instance, loaded, background } = begin(storage, id);
  await loaded;
  await Promise.all(background);
  return instance;
}

function stateAt(feed: number, now: number): Promise<SignerState> {
  return bootstrapState(feed, now, () => generateFeedKey(feed));
}

let errors: MockInstance<typeof console.error>;
let logs: MockInstance<typeof console.log>;

beforeEach(() => {
  feedBackfill.entered = 0;
  feedBackfill.gate = null;
  feedBackfill.onEntered = null;
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    status: 200,
    text: async () => 'colo=FRA\n',
  } as unknown as Response);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UtsFeedDO cold start resilience', () => {
  it('batches stored state reads and issues them in parallel with getAlarm on cold load', async () => {
    const now = Date.now();
    const state = await stateAt(0, now);
    const forgotten = [{ kid: 'retired-kid', until: now + 60_000 }];
    const storage = new FakeStorage();
    storage.data.set(KEY_STATE, storedSignerState(state));
    storage.data.set(FORGOTTEN_KIDS_KEY, forgotten);
    storage.alarm = now;
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => await gate.promise;

    const loading = start(storage);
    expect(storage.getBatches).toEqual([[KEY_STATE, FORGOTTEN_KIDS_KEY]]);
    expect(storage.getAlarmCalls).toBe(1);

    gate.resolve();
    const instance = await loading;
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    expect(storage.transactionCalls).toBe(0);
    expect(storage.setAlarms).toEqual([]);
    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    expect(keys.keys).toEqual(publishedKeys({ ...state, forgotten }));
  });

  it('keeps the object unloaded after a transient state read error and loads on retry', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 2);
    const instance = await start(storage);

    expect(storage.transactionCalls).toBe(0);
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(0);

    const keys = await instance.publicKeys();
    expect(keys).toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.transactionCalls).toBe(2);
    expect(feedBackfill.entered).toBe(1);
  });

  it('keeps the object unloaded after a transient forgotten-kids read error without re-keying', async () => {
    const now = Date.now();
    const state = await stateAt(0, now);
    const storage = new FakeStorage();
    storage.data.set(KEY_STATE, storedSignerState(state));
    storage.data.set(FORGOTTEN_KIDS_KEY, [{ kid: 'retired-kid', until: now + 60_000 }]);
    storage.failNextGet(FORGOTTEN_KIDS_KEY, 2);
    const instance = await start(storage);

    await expect(instance.head()).resolves.toEqual({ status: 'unavailable' });
    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    expect(keys.keys).toEqual(publishedKeys(state));
    expect(storage.transactionCalls).toBe(1);
    expect(storage.alarm).not.toBeNull();
  });

  it('keeps the object unloaded after a transient bootstrap transaction error and recovers', async () => {
    const storage = new FakeStorage();
    storage.failNextTransaction(2);
    const instance = await start(storage);

    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(KEY_STATE)).toBe(false);
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(2);

    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.transactionCalls).toBe(4);
    expect(storage.data.has(KEY_STATE)).toBe(true);
    expect(feedBackfill.entered).toBe(1);
  });

  it('keeps the object unloaded after a transient getAlarm error and loads the stored keys', async () => {
    const state = await stateAt(0, Date.now());
    const storage = new FakeStorage();
    storage.data.set(KEY_STATE, storedSignerState(state));
    storage.failNextGetAlarm(2);
    const instance = await start(storage);

    await expect(instance.list('A'.repeat(43))).resolves.toEqual({ status: 'unavailable' });
    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    expect(keys.keys).toEqual(publishedKeys(state));
    expect(storage.transactionCalls).toBe(1);
    expect(storage.alarm).not.toBeNull();
  });

  it('recovers a persisted bootstrap after a setAlarm error without regenerating its keys', async () => {
    const storage = new FakeStorage();
    storage.failNextSetAlarm(2);
    const instance = await start(storage);

    const persisted = SignerStateSchema.parse(storage.data.get(KEY_STATE));
    expect(storage.transactionCalls).toBe(2);
    expect(storage.alarm).toBeNull();
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(3);

    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    expect(keys.keys).toEqual(publishedKeys({ ...persisted, forgotten: [] }));
    expect(storage.transactionCalls).toBe(4);
    expect(storage.alarm).not.toBeNull();
    await expect(instance.head()).resolves.toMatchObject({ status: 'ok' });
    await expect(instance.publish([])).resolves.toEqual({ status: 'stored', vouching: true });
  });

  it('answers unavailable from every RPC while load fails and keeps the alarm loop running', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 100);
    const instance = await start(storage);
    const unavailable = { status: 'unavailable' };

    await expect(instance.publicKeys()).resolves.toEqual(unavailable);
    await expect(instance.head()).resolves.toEqual(unavailable);
    await expect(instance.list('A'.repeat(43))).resolves.toEqual(unavailable);
    await expect(instance.lists(['A'.repeat(43)])).resolves.toEqual(unavailable);
    await expect(instance.publish([])).resolves.toEqual(unavailable);
    expect(feedBackfill.entered).toBe(0);

    const before = Date.now();
    await instance.alarm();
    const after = Date.now();
    expect(storage.setAlarms).toHaveLength(1);
    expect(storage.setAlarms[0]).toBeGreaterThanOrEqual(before + FEED_ALARM_INTERVAL_MS);
    expect(storage.setAlarms[0]).toBeLessThanOrEqual(after + FEED_ALARM_INTERVAL_MS);
    expect(feedBackfill.entered).toBe(0);
  });

  it('rejects alarm when scheduling its next run fails so the runtime retries it', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 10);
    const instance = await start(storage);

    storage.failNextSetAlarm(1, 'alarm storage failed');
    await expect(instance.alarm()).rejects.toThrow('alarm storage failed');
    expect(storage.alarm).toBeNull();
  });

  it('coalesces a concurrent wave during a transient outage into one retry attempt', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 2);
    const instance = await start(storage);
    const getsBefore = storage.getCalls.filter(key => key === KEY_STATE).length;

    const results = await Promise.all([
      instance.publicKeys(),
      instance.head(),
      instance.list('A'.repeat(43)),
      instance.lists(['A'.repeat(43)]),
      instance.publish([]),
    ]);
    for (const result of results) {
      expect(result).toEqual({ status: 'unavailable' });
    }
    expect(storage.getCalls.filter(key => key === KEY_STATE)).toHaveLength(getsBefore + 1);
    expect(storage.transactionCalls).toBe(0);

    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.transactionCalls).toBe(2);
  });

  it('coalesces concurrent cold-start RPCs into one load attempt and one backfill', async () => {
    const storage = new FakeStorage();
    storage.failNextTransaction(1);
    const instance = await start(storage);
    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(KEY_STATE)).toBe(false);
    const getsBefore = storage.getCalls.filter(key => key === KEY_STATE).length;

    const gate = Promise.withResolvers<void>();
    storage.beforeTransaction = async () => await gate.promise;
    const calls = Promise.all([
      instance.publicKeys(),
      instance.head(),
      instance.list('A'.repeat(43)),
      instance.lists(['A'.repeat(43)]),
      instance.publish([]),
    ]);
    await vi.waitFor(() => expect(storage.transactionCalls).toBe(2));
    await Promise.resolve();

    expect(storage.getCalls.filter(key => key === KEY_STATE)).toHaveLength(getsBefore + 1);
    expect(feedBackfill.entered).toBe(0);

    gate.resolve();
    const [keys, head, list, lists, publish] = await calls;
    expect(keys.status).toBe('ok');
    expect(head.status).toBe('ok');
    expect(list).toEqual({ status: 'not_found' });
    expect(lists).toEqual({ status: 'ok', lists: [{ status: 'not_found' }] });
    expect(publish).toEqual({ status: 'stored', vouching: true });
    expect(storage.transactionCalls).toBe(3);
    expect(feedBackfill.entered).toBe(1);
  });

  it('recovers head and publish waiting on a startup backfill started by another request', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 1);
    const instance = await start(storage);
    expect(storage.data.has(KEY_STATE)).toBe(false);

    const gate = Promise.withResolvers<void>();
    feedBackfill.gate = gate.promise;
    // The retry load runs in this request and starts the startup backfill there.
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(feedBackfill.entered).toBe(1);
    expect(storage.transactionCalls).toBe(2);

    const head = instance.head();
    const publish = instance.publish([]);
    const early = await Promise.race([
      Promise.all([head, publish]).then(() => 'settled' as const),
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 0)),
    ]);
    expect(early).toBe('pending');
    gate.resolve();
    await expect(head).resolves.toMatchObject({ status: 'ok' });
    await expect(publish).resolves.toEqual({ status: 'stored', vouching: true });
    expect(feedBackfill.entered).toBe(1);
    expect(storage.transactionCalls).toBe(2);
  });

  it('stops the head startup wait 100 ms ahead of the caller deadline', async () => {
    vi.useFakeTimers({ now: Date.now() });
    const now = Date.now();
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 1);
    const instance = await start(storage);
    const gate = Promise.withResolvers<void>();
    feedBackfill.gate = gate.promise;
    try {
      await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
      expect(feedBackfill.entered).toBe(1);
      const baselineTimers = vi.getTimerCount();

      const atMargin = instance.head({ deadlineAt: now + 100 });
      const pastMargin = instance.head({ deadlineAt: now + 110 });
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(baselineTimers + 1);
      await vi.advanceTimersByTimeAsync(9);
      expect(vi.getTimerCount()).toBe(baselineTimers);
      await expect(atMargin).resolves.toEqual({ status: 'unavailable' });
      await expect(pastMargin).resolves.toEqual({ status: 'unavailable' });
    } finally {
      gate.resolve();
      vi.useRealTimers();
    }
  });

  it('bounds the recovery alarm wait by its own timer when the startup backfill timer is lost', async () => {
    const storage = new FakeStorage();
    storage.failNextSetAlarm(1);
    const instance = await start(storage);
    expect(storage.data.has(KEY_STATE)).toBe(true);

    const gate = Promise.withResolvers<void>();
    feedBackfill.gate = gate.promise;
    const entered = Promise.withResolvers<void>();
    feedBackfill.onEntered = () => entered.resolve();
    const clock = { now: Date.now() };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);

    // The startup backfill read never settles, and the clock moves past its deadline while its
    // own timer (which workerd could cancel with the starting event) stays pending.
    const alarm = instance.alarm();
    await entered.promise;
    clock.now += FEED_BACKFILL_DEADLINE_MS;
    const outcome = await Promise.race([
      alarm.then(() => 'alarm' as const),
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 200)),
    ]);
    expect(outcome).toBe('alarm');
    expect(feedBackfill.entered).toBe(1);
    gate.resolve();
    await alarm;
  });

  it('recovers through alarm and awaits the startup backfill without a duplicate query', async () => {
    const storage = new FakeStorage();
    storage.failNextSetAlarm(1);
    const instance = await start(storage);
    expect(storage.data.has(KEY_STATE)).toBe(true);
    expect(storage.transactionCalls).toBe(2);
    expect(storage.alarm).toBeNull();

    const gate = Promise.withResolvers<void>();
    feedBackfill.gate = gate.promise;
    const before = Date.now();
    const alarm = instance.alarm();
    await vi.waitFor(() => expect(feedBackfill.entered).toBe(1));
    const outcome = await Promise.race([
      alarm.then(() => 'alarm' as const),
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 0)),
    ]);
    expect(outcome).toBe('pending');

    gate.resolve();
    await alarm;
    const after = Date.now();
    expect(feedBackfill.entered).toBe(1);
    expect(storage.transactionCalls).toBe(3);
    expect(storage.setAlarms.length).toBeGreaterThanOrEqual(2);
    const nextAlarm = storage.setAlarms.at(-1) ?? 0;
    expect(nextAlarm).toBeGreaterThanOrEqual(before + FEED_ALARM_INTERVAL_MS);
    expect(nextAlarm).toBeLessThanOrEqual(after + FEED_ALARM_INTERVAL_MS);
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok' });
    await expect(instance.head()).resolves.toMatchObject({ status: 'ok' });
    await expect(instance.publish([])).resolves.toEqual({ status: 'stored', vouching: true });
  });

  it('releases the owner lease at expiry, unblocks RPCs and alarms, and finishes the load once', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });
    const rpc = instance.publicKeys();
    const alarm = instance.alarm();
    let rpcSettled = false;
    void rpc.then(() => {
      rpcSettled = true;
    });

    await vi.advanceTimersByTimeAsync(FEED_LOAD_LEASE_MS - 1);
    expect(loadedSettled).toBe(false);
    expect(rpcSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(loadedSettled).toBe(true);
    expect(rpcSettled).toBe(true);
    await loaded;
    await expect(rpc).resolves.toEqual({ status: 'unavailable' });
    await expect(alarm).resolves.toBeUndefined();
    expect(storage.setAlarms).toEqual([now + FEED_LOAD_LEASE_MS + FEED_ALARM_INTERVAL_MS]);
    expect(storage.transactionCalls).toBe(0);
    expect(feedBackfill.entered).toBe(0);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.feed.load_timed_out"')
    );

    // The lease expiry did not supersede the attempt; its long load still completes and loads.
    stall = false;
    gate.resolve();
    await background[0];
    await Promise.all(background);
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.has(KEY_STATE)).toBe(true);
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.transactionCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(background);
    expect(feedBackfill.entered).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts a replacement load when the owner lease expired before its timer fired', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    expect(storage.getCalls).toHaveLength(2);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    // Move the clock past the lease without firing the lease timer, as a suspended event loop can.
    vi.setSystemTime(now + FEED_LOAD_LEASE_MS);
    stall = false;
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.getCalls).toHaveLength(4);
    expect(storage.transactionCalls).toBe(2);
    expect(loadedSettled).toBe(false);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.feed.load_timed_out"')
    );

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.transactionCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    await loaded;
    await Promise.all(background);
    expect(storage.transactionCalls).toBe(2);
    expect(feedBackfill.entered).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fences the load-time alarm write so a superseded attempt cannot overwrite a newer alarm', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeTxnSetAlarm = async () => {
      if (!stall) return;
      stall = false;
      entered.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await entered.promise;
    expect(storage.alarm).toBeNull();
    expect(storage.data.has(KEY_STATE)).toBe(true);

    await vi.advanceTimersByTimeAsync(FEED_LOAD_LEASE_MS);
    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    const replacementAlarm = now + FEED_LOAD_LEASE_MS + FEED_ALARM_INTERVAL_MS;
    expect(storage.alarm).toBe(replacementAlarm);
    expect(storage.setAlarms).toEqual([replacementAlarm]);

    gate.resolve();
    await loaded;
    await Promise.all(background);
    expect(storage.alarm).toBe(replacementAlarm);
    expect(storage.setAlarms).toEqual([replacementAlarm]);
    expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('uts.feed.load_failed'));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(background);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('emits the post-commit bootstrap event even when superseded while the data center lookup is pending', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const entered = Promise.withResolvers<void>();
    const alarmGate = Promise.withResolvers<void>();
    const trace = Promise.withResolvers<Response>();
    let stall = true;
    storage.beforeTxnSetAlarm = async () => {
      if (!stall) return;
      stall = false;
      entered.resolve();
      await alarmGate.promise;
    };
    vi.mocked(globalThis.fetch).mockReturnValue(trace.promise);
    const { instance, loaded, background } = begin(storage);
    await entered.promise;
    const persisted = { ...SignerStateSchema.parse(storage.data.get(KEY_STATE)), forgotten: [] };
    const bootstrapped = () =>
      logs.mock.calls
        .map(call => String(call[0]))
        .filter(line => line.includes('"event":"uts.feed.bootstrapped"'));
    expect(bootstrapped()).toEqual([]);

    await vi.advanceTimersByTimeAsync(FEED_LOAD_LEASE_MS);
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(bootstrapped()).toEqual([]);

    trace.resolve({ status: 503, body: null } as unknown as Response);
    alarmGate.resolve();
    await loaded;
    await Promise.all(background);
    const events = bootstrapped();
    expect(events).toHaveLength(1);
    expect(events[0]).toContain(persisted.current.kid);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(background);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rolls back a superseded bootstrap transaction so it cannot overwrite replacement keys', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let stallPut = true;
    storage.beforeTxnPut = async () => {
      if (!stallPut) return;
      stallPut = false;
      entered.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await entered.promise;
    expect(storage.transactionCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(FEED_LOAD_LEASE_MS);
    await loaded;
    const keys = await instance.publicKeys();
    if (keys.status !== 'ok') throw new Error(`unexpected status ${keys.status}`);
    expect(storage.transactionCalls).toBe(3);
    const replacement = { ...SignerStateSchema.parse(storage.data.get(KEY_STATE)), forgotten: [] };
    expect(publishedKeys(replacement)).toEqual(keys.keys);

    gate.resolve();
    await Promise.all(background);
    expect(storage.transactionCalls).toBe(3);
    const persisted = { ...SignerStateSchema.parse(storage.data.get(KEY_STATE)), forgotten: [] };
    expect(persisted.current.kid).toBe(replacement.current.kid);
    expect(publishedKeys(persisted)).toEqual(keys.keys);
    const bootstrapped = logs.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes('"event":"uts.feed.bootstrapped"'));
    expect(bootstrapped).toHaveLength(1);
    expect(bootstrapped[0]).toContain(replacement.current.kid);
    const failures = errors.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes('uts.feed.load_failed') || line.includes('uts.feed.refused'));
    expect(failures).toEqual([]);
    expect(feedBackfill.entered).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(background);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds coalesced waiters by caller deadlines without releasing the active owner lease', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    const head = instance.head({ deadlineAt: now + 100 });
    const list = instance.list('A'.repeat(43), undefined, now + 200);
    const lists = instance.lists(['A'.repeat(43)], undefined, now + 300);
    const keys = instance.publicKeys();

    await vi.advanceTimersByTimeAsync(100);
    await expect(head).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    await vi.advanceTimersByTimeAsync(100);
    await expect(list).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    await vi.advanceTimersByTimeAsync(100);
    await expect(lists).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);

    const lateKeys = instance.publicKeys();
    stall = false;
    gate.resolve();
    await expect(keys).resolves.toMatchObject({ status: 'ok', feed: 0 });
    await expect(lateKeys).resolves.toMatchObject({ status: 'ok', feed: 0 });
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    expect(storage.transactionCalls).toBe(2);
    await loaded;
    await Promise.all(background);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns unavailable for already-expired deadlines without starting a load', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 1);
    const instance = await start(storage);
    const getsBefore = storage.getCalls.length;
    const now = Date.now();

    await expect(instance.head({ deadlineAt: now - 1 })).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(instance.list('A'.repeat(43), undefined, now)).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(instance.lists(['A'.repeat(43)], undefined, now - 1)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(storage.getCalls).toHaveLength(getsBefore);
    expect(storage.transactionCalls).toBe(0);
  });

  it('returns unavailable when the caller deadline passes while its load is finishing', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    const head = instance.head({ deadlineAt: now + 100 });

    vi.setSystemTime(now + 200);
    stall = false;
    gate.resolve();
    await loaded;
    await expect(head).resolves.toEqual({ status: 'unavailable' });
    await Promise.all(background);
    expect(storage.transactionCalls).toBe(2);
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the owner lease active when the initiating caller leaves at a shorter deadline', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    storage.failNextGet(KEY_STATE, 1);
    const { instance, loaded, background } = begin(storage);
    await loaded;
    await Promise.all(background);
    expect(storage.data.has(KEY_STATE)).toBe(false);
    const getsAfterStart = storage.getCalls.length;

    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const head = instance.head({ deadlineAt: now + 100 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(head).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getCalls).toHaveLength(getsAfterStart + 2);
    expect(vi.getTimerCount()).toBe(1);

    const keys = instance.publicKeys();
    await Promise.resolve();
    expect(storage.getCalls).toHaveLength(getsAfterStart + 2);
    stall = false;
    gate.resolve();
    await expect(keys).resolves.toMatchObject({ status: 'ok', feed: 0 });
    await Promise.all(background);
    expect(storage.transactionCalls).toBe(2);
    expect(feedBackfill.entered).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('latches a permanent load failure raised after lease expiry without a replacement', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });
    const rpc = instance.publicKeys();

    await vi.advanceTimersByTimeAsync(FEED_LOAD_LEASE_MS);
    await loaded;
    expect(loadedSettled).toBe(true);
    await expect(rpc).resolves.toEqual({ status: 'unavailable' });

    storage.data.set(KEY_STATE, { not: 'a feed state' });
    stall = false;
    gate.resolve();
    await background[0];
    await Promise.all(background);
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'misconfigured',
      reason: 'load failed',
    });
    expect(storage.getCalls).toEqual([KEY_STATE, FORGOTTEN_KIDS_KEY]);
    expect(storage.transactionCalls).toBe(0);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('"event":"uts.feed.load_failed"'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('latches misconfigured for stored state owned by another feed object and stops alarms', async () => {
    const now = Date.now();
    const state = await stateAt(0, now);
    const storage = new FakeStorage();
    storage.data.set(KEY_STATE, storedSignerState(state));
    storage.alarm = now + 60_000;
    const instance = await start(storage, objectId('production:feed:1'));
    const refused = {
      status: 'misconfigured',
      reason: "stored state names feed 0, but this is not that feed's production object",
    } as const;

    await expect(instance.publicKeys()).resolves.toEqual(refused);
    await expect(instance.head()).resolves.toEqual({ status: 'misconfigured' });
    await expect(instance.list('A'.repeat(43))).resolves.toEqual({ status: 'misconfigured' });
    await expect(instance.lists(['A'.repeat(43)])).resolves.toEqual({
      status: 'misconfigured',
    });
    await expect(instance.publish([])).resolves.toEqual(refused);
    const setAlarms = storage.setAlarms.length;
    const alarmBefore = storage.alarm;
    await instance.alarm();
    expect(storage.setAlarms).toHaveLength(setAlarms);
    expect(storage.alarm).toBe(alarmBefore);

    const getsBefore = storage.getCalls.length;
    await expect(instance.publicKeys()).resolves.toEqual(refused);
    expect(storage.getCalls).toHaveLength(getsBefore);
  });

  const wrongObjectCases: Array<[string, ReturnType<typeof objectId>, string]> = [
    ['name', objectId('production:feed:7'), 'feed object was not created by its feed name'],
    ['jurisdiction', objectId(FEED_ID, 'none'), 'feed object is in jurisdiction none, not eu'],
  ];
  it.each(wrongObjectCases)(
    'latches misconfigured for a feed object with the wrong %s and stops alarms',
    async (_label: string, id: ReturnType<typeof objectId>, reason: string) => {
      const storage = new FakeStorage();
      const instance = await start(storage, id);
      const refused = { status: 'misconfigured', reason } as const;

      await expect(instance.publicKeys()).resolves.toEqual(refused);
      await expect(instance.head()).resolves.toEqual({ status: 'misconfigured' });
      await expect(instance.publish([])).resolves.toEqual(refused);
      await instance.alarm();
      expect(storage.setAlarms).toEqual([]);
      expect(storage.transactionCalls).toBe(0);
    }
  );

  const corruptCases: Array<[string, CorruptSetup]> = [
    ['an unparseable feed state', { state: { not: 'a feed state' } }],
    ['unparseable forgotten kids', { forgotten: [{ kid: 'missing-until' }] }],
    ['an unimportable signing key', { badKey: true }],
  ];
  it.each(corruptCases)(
    'permanently refuses %s with load failed and stops rescheduling alarms',
    async (_label: string, setup: CorruptSetup) => {
      const now = Date.now();
      const storage = new FakeStorage();
      if (setup.state !== undefined) {
        storage.data.set(KEY_STATE, setup.state);
      } else {
        const persisted = storedSignerState(await stateAt(0, now));
        storage.data.set(
          KEY_STATE,
          setup.badKey === true
            ? {
                ...persisted,
                current: {
                  ...persisted.current,
                  privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'AA', d: 'AA' },
                },
              }
            : persisted
        );
      }
      if (setup.forgotten !== undefined) storage.data.set(FORGOTTEN_KIDS_KEY, setup.forgotten);
      storage.alarm = now + 60_000;
      const instance = await start(storage);
      const refused = { status: 'misconfigured', reason: 'load failed' } as const;

      await expect(instance.publicKeys()).resolves.toEqual(refused);
      await expect(instance.head()).resolves.toEqual({ status: 'misconfigured' });
      await expect(instance.list('A'.repeat(43))).resolves.toEqual({ status: 'misconfigured' });
      await expect(instance.lists(['A'.repeat(43)])).resolves.toEqual({
        status: 'misconfigured',
      });
      await expect(instance.publish([])).resolves.toEqual(refused);

      const getsBefore = storage.getCalls.length;
      await instance.alarm();
      expect(storage.setAlarms).toEqual([]);
      expect(storage.alarm).toBe(now + 60_000);
      await expect(instance.publicKeys()).resolves.toEqual(refused);
      expect(storage.getCalls).toHaveLength(getsBefore);
    }
  );
});
