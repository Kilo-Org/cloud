import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as rpcAuth from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';
import { generateEs384OidcKey, generateSigningKey } from '../../src/keys/ed25519';
import {
  bootstrapState,
  FORGOTTEN_KIDS_KEY,
  nextChangeAt,
  OIDC_ES384_STATE_KEY,
  OidcEs384StateSchema,
  SignerStateSchema,
  storedSignerState,
  type SignerState,
} from '../../src/keys/lifecycle';

const retryableMarks = vi.hoisted(() => [] as unknown[]);
const verifiedAuth = vi.hoisted(() => ({ enabled: false }));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof rpcAuth>();
  return {
    ...actual,
    verifyDoRpcAuth: (async (...args: Parameters<typeof actual.verifyDoRpcAuth>) =>
      verifiedAuth.enabled
        ? { mode: 'verified' as const }
        : actual.verifyDoRpcAuth(...args)) as typeof actual.verifyDoRpcAuth,
  };
});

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
  retryable: (fn: unknown) => {
    retryableMarks.push(fn);
  },
}));

const { UtsSignerDO, SIGNER_ALARM_RETRY_MS, SIGNER_LOAD_LEASE_MS } =
  await import('../../src/dos/UtsSignerDO');

const STATE_KEY = 'signer-state';
const SIGNER_ID = 'production:signer:00';
/** Every stored record a cold start reads, in its one read. */
const STORED_KEYS = [STATE_KEY, FORGOTTEN_KIDS_KEY, OIDC_ES384_STATE_KEY];

type TestObjectId = {
  name: string | undefined;
  jurisdiction: string;
  equals: (other: unknown) => boolean;
  toString: () => string;
};

function objectId(name: string, jurisdiction = 'eu'): TestObjectId {
  return {
    name,
    jurisdiction,
    equals: (other: unknown) => (other as { name?: string } | undefined)?.name === name,
    toString: () => name,
  };
}

/** An id opened from its raw hex string, as an alarm does: it carries no object name. */
function rawObjectId(): TestObjectId {
  return {
    name: undefined,
    jurisdiction: 'eu',
    equals: (other: unknown) => (other as { name?: string } | undefined)?.name === SIGNER_ID,
    toString: () => 'raw',
  };
}

class FakeStorage {
  readonly data = new Map<string, unknown>();
  /** The synchronous store of signing receipts, which the alarm prunes; always empty here. */
  readonly kv = { list: () => [] };
  alarm: number | null = null;
  readonly getArgs: string[][] = [];
  readonly setAlarms: number[] = [];
  readonly txnSetAlarms: number[] = [];
  readonly alarmSawPendingKeyRead: boolean[] = [];
  getAlarmCalls = 0;
  transactionCalls = 0;
  beforeGet: (() => Promise<void>) | null = null;
  beforeGetAlarm: (() => Promise<void>) | null = null;
  beforeSetAlarm: (() => Promise<void>) | null = null;
  beforeTransaction: (() => Promise<void>) | null = null;
  beforeTxnPut: (() => Promise<void>) | null = null;
  beforeTxnSetAlarm: (() => Promise<void>) | null = null;
  afterTransaction: (() => Promise<void>) | null = null;
  #keyReadResolved = false;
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
    this.getArgs.push(list);
    if (this.beforeGet !== null) await this.beforeGet();
    if (Array.isArray(keys)) {
      await Promise.resolve();
      for (const key of keys) {
        const fault = this.#getFaults.get(key)?.shift();
        if (fault !== undefined) throw fault;
      }
      const found = new Map<string, unknown>();
      for (const key of keys) {
        if (this.data.has(key)) found.set(key, this.data.get(key));
      }
      this.#keyReadResolved = true;
      return found;
    }
    const value = this.data.get(keys);
    await Promise.resolve();
    const fault = this.#getFaults.get(keys)?.shift();
    if (fault !== undefined) throw fault;
    this.#keyReadResolved = true;
    return value;
  }

  async getAlarm(): Promise<number | null> {
    this.getAlarmCalls += 1;
    this.alarmSawPendingKeyRead.push(!this.#keyReadResolved);
    if (this.beforeGetAlarm !== null) await this.beforeGetAlarm();
    await Promise.resolve();
    const fault = this.#getAlarmFaults.shift();
    if (fault !== undefined) throw fault;
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    await Promise.resolve();
    if (this.beforeSetAlarm !== null) await this.beforeSetAlarm();
    const fault = this.#setAlarmFaults.shift();
    if (fault !== undefined) throw fault;
    this.setAlarms.push(at);
    this.alarm = at;
  }

  async transaction<T>(
    fn: (txn: {
      put: (key: string, value: unknown) => Promise<void>;
      delete: (key: string) => Promise<void>;
      getAlarm: () => Promise<number | null>;
      setAlarm: (at: number) => Promise<void>;
    }) => Promise<T>
  ): Promise<T> {
    this.transactionCalls += 1;
    if (this.beforeTransaction !== null) await this.beforeTransaction();
    await Promise.resolve();
    const fault = this.#transactionFaults.shift();
    if (fault !== undefined) throw fault;
    let alarm = this.alarm;
    const puts = new Map<string, unknown>();
    const deletes = new Set<string>();
    const setAlarms: number[] = [];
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
      getAlarm: async () => alarm,
      setAlarm: async at => {
        if (this.beforeTxnSetAlarm !== null) await this.beforeTxnSetAlarm();
        const fault = this.#setAlarmFaults.shift();
        if (fault !== undefined) throw fault;
        setAlarms.push(at);
        alarm = at;
      },
    });
    for (const [key, value] of puts) this.data.set(key, value);
    for (const key of deletes) this.data.delete(key);
    if (setAlarms.length > 0) {
      this.txnSetAlarms.push(...setAlarms);
      this.alarm = alarm;
    }
    if (this.afterTransaction !== null) await this.afterTransaction();
    return result;
  }
}

function makeEnv(): Env {
  return {
    UTS_ENVIRONMENT: 'production',
    DO_JURISDICTION: 'eu',
    PAT_LOOKUP_CONNECTIONS: '10',
    WEBAUTHN_RP_ID: 'example.com',
    WEBAUTHN_ORIGINS: 'https://example.com',
    UTS_SIGNER_DO: {
      idFromName: (name: string) => objectId(name),
      jurisdiction: (_jurisdiction: string) => ({
        idFromName: (name: string) => objectId(name),
      }),
    },
  } as unknown as Env;
}

function begin(
  storage: FakeStorage,
  id: string | TestObjectId = SIGNER_ID
): {
  instance: InstanceType<typeof UtsSignerDO>;
  loaded: Promise<void>;
  background: Promise<unknown>[];
} {
  let loaded: Promise<void> = Promise.resolve();
  const background: Promise<unknown>[] = [];
  const ctx = {
    id: typeof id === 'string' ? objectId(id) : id,
    storage,
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      loaded = fn();
      return loaded;
    },
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  };
  const instance = new UtsSignerDO(ctx as unknown as DurableObjectState, makeEnv());
  return { instance, loaded, background };
}

async function start(
  storage: FakeStorage,
  id: string | TestObjectId = SIGNER_ID
): Promise<InstanceType<typeof UtsSignerDO>> {
  const { instance, loaded, background } = begin(storage, id);
  await loaded;
  await Promise.all(background);
  return instance;
}

function stateAt(now: number): Promise<SignerState> {
  return bootstrapState(0, now, () => generateSigningKey(0));
}

/** Stores `state` with an OIDC key state of the same age beside it. */
async function seed(storage: FakeStorage, state: SignerState): Promise<void> {
  storage.data.set(STATE_KEY, storedSignerState(state));
  storage.data.set(
    OIDC_ES384_STATE_KEY,
    await bootstrapState(0, state.current.activatedAt, () => generateEs384OidcKey(0))
  );
}

let errors: MockInstance<typeof console.error>;
let logs: MockInstance<typeof console.log>;
let fetchMock: MockInstance<typeof fetch>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    status: 200,
    text: async () => 'colo=FRA\n',
  } as unknown as Response);
});

afterEach(() => {
  verifiedAuth.enabled = false;
  vi.useRealTimers();
  fetchMock.mockRestore();
  errors.mockRestore();
  logs.mockRestore();
});

describe('UtsSignerDO native retries', () => {
  it('marks exactly publicKeys and the stateless signing RPCs retryable', () => {
    const descriptors = Object.getOwnPropertyDescriptors(UtsSignerDO.prototype);
    const names = retryableMarks.map(mark => {
      const entry = Object.entries(descriptors).find(([, descriptor]) => descriptor.value === mark);
      return entry?.[0];
    });
    expect(names).toEqual([
      'publicKeys',
      'sign',
      'signMany',
      'signIdToken',
      'signManyWithIdToken',
      'signLogoutToken',
    ]);
  });
});

describe('UtsSignerDO cold start', () => {
  it('batches stored reads and looks up the alarm in one concurrent wave', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.data.set(FORGOTTEN_KIDS_KEY, [{ kid: 'old-kid', until: due + 1_000 }]);
    storage.alarm = due;

    await start(storage);

    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.alarmSawPendingKeyRead).toEqual([true]);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.alarm).toBe(due);
  });

  it.each([
    ['missing', null],
    ['stale', 1_234],
  ])('repairs a %s alarm with one write and no second alarm read', async (_label, existing) => {
    const now = Date.now();
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = existing;

    await start(storage);

    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.alarmSawPendingKeyRead).toEqual([true]);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.txnSetAlarms).toEqual([due]);
    expect(storage.alarm).toBe(due);
  });

  it('commits a due rotation and keeps the post-commit alarm', async () => {
    const now = Date.now();
    const seeded = await stateAt(now);
    const dueState: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: now - 1_000 },
    };
    const storage = new FakeStorage();
    await seed(storage, dueState);
    storage.alarm = 1_234;

    await start(storage);

    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.alarmSawPendingKeyRead).toEqual([true]);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.txnSetAlarms).toHaveLength(1);
    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.current.kid).toBe(seeded.next.kid);
    const expectedAlarm = nextChangeAt({ ...stored, forgotten: [] });
    expect(storage.txnSetAlarms).toEqual([expectedAlarm]);
    expect(storage.alarm).toBe(expectedAlarm);
  });

  it('bootstraps a new object in one read wave and persists its state', async () => {
    const storage = new FakeStorage();

    await start(storage);

    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.alarmSawPendingKeyRead).toEqual([true]);
    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.signer).toBe(0);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.txnSetAlarms).toHaveLength(1);
    expect(storage.alarm).toBe(storage.txnSetAlarms[0]);
  });

  it('adds OIDC keys to an object of an earlier release without changing its token keys', async () => {
    const state = await stateAt(Date.now());
    const storage = new FakeStorage();
    storage.data.set(STATE_KEY, storedSignerState(state));
    storage.alarm = nextChangeAt(state);

    await start(storage);

    // An earlier release parses this record strictly after a rollback.
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    const oidc = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
    expect(oidc.signer).toBe(0);
    for (const key of [oidc.current, oidc.next]) {
      expect(key.kid).toMatch(/^uts-oidc-00-/);
      expect(key.publicJwk.alg).toBe('ES384');
    }
    expect(storage.alarm).toBe(nextChangeAt(state));

    // The next start keeps them.
    await start(storage);
    expect(storage.data.get(OIDC_ES384_STATE_KEY)).toEqual(oidc);
  });

  it('wakes for the OIDC keys when they change before the token keys, and rotates only them', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, state);
    const oidc = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
    const earlier = now + 60_000;
    storage.data.set(OIDC_ES384_STATE_KEY, {
      ...oidc,
      next: { ...oidc.next, activatesAt: earlier },
    });
    storage.alarm = nextChangeAt(state);

    const instance = await start(storage);
    expect(storage.alarm).toBe(earlier);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(earlier);
    try {
      await instance.alarm();
    } finally {
      clock.mockRestore();
    }
    const rotated = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
    expect(rotated.current.kid).toBe(oidc.next.kid);
    expect(rotated.next.kid).toMatch(/^uts-oidc-00-/);
    expect(rotated.retired.map(key => key.kid)).toEqual([oidc.current.kid]);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(storage.alarm).toBe(rotated.retired[0]?.publishedUntil);
  });

  it('replaces an OIDC state that cannot parse and keeps the token keys', async () => {
    const state = await stateAt(Date.now());
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.data.set(OIDC_ES384_STATE_KEY, { not: 'a key state' });
    storage.alarm = nextChangeAt(state);

    await start(storage);

    expect(OidcEs384StateSchema.safeParse(storage.data.get(OIDC_ES384_STATE_KEY)).success).toBe(
      true
    );
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(errors).toHaveBeenCalledWith(
      JSON.stringify({ event: 'uts.signer.oidc_state_invalid', signer: 0 })
    );
  });

  it('replaces an OIDC state that holds a token key and never publishes that key as an OIDC key', async () => {
    const state = await stateAt(Date.now());
    const storage = new FakeStorage();
    await seed(storage, state);
    const oidc = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
    storage.data.set(OIDC_ES384_STATE_KEY, {
      ...oidc,
      current: { ...(await generateSigningKey(0)), activatedAt: oidc.current.activatedAt },
    });
    storage.alarm = nextChangeAt(state);

    await start(storage);

    const replaced = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
    expect(replaced.next.kid).not.toBe(oidc.next.kid);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
  });

  it.each(['current', 'next'] as const)(
    'replaces an OIDC state whose %s key does not import and keeps the token keys',
    async slot => {
      const state = await stateAt(Date.now());
      const storage = new FakeStorage();
      await seed(storage, state);
      const oidc = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
      // Well-formed coordinates off the curve and a private scalar outside the valid range.
      const point = { x: 'A'.repeat(64), y: 'A'.repeat(64) };
      const broken = {
        ...oidc,
        [slot]: {
          ...oidc[slot],
          publicJwk: { ...oidc[slot].publicJwk, ...point },
          privateJwk: { ...oidc[slot].privateJwk, ...point, d: 'A'.repeat(64) },
        },
      };
      expect(OidcEs384StateSchema.safeParse(broken).success).toBe(true);
      storage.data.set(OIDC_ES384_STATE_KEY, broken);
      storage.alarm = nextChangeAt(state);

      await start(storage);

      const replaced = OidcEs384StateSchema.parse(storage.data.get(OIDC_ES384_STATE_KEY));
      expect(replaced.current.kid).not.toBe(oidc.current.kid);
      expect(replaced.next.kid).not.toBe(oidc.next.kid);
      expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining('"event":"uts.signer.oidc_key_import_failed"')
      );
      expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('uts.signer.load_failed'));
    }
  );

  it('refuses stored state owned by another object', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = nextChangeAt(state);

    const instance = await start(storage, 'production:signer:01');

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'misconfigured',
      reason: "stored state names signer 0, but this is not that signer's production object",
    });
    await instance.alarm();
    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.setAlarms).toEqual([]);
  });

  it.each([
    ['stored state', STATE_KEY, { not: 'a signer state' }],
    ['forgotten kids', FORGOTTEN_KIDS_KEY, [{ kid: 'missing-until' }]],
  ])('answers misconfigured when %s cannot parse', async (_label, key, value) => {
    const now = Date.now();
    const state = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.data.set(key, value);
    storage.alarm = nextChangeAt(state);

    const instance = await start(storage);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'misconfigured',
      reason: 'load failed',
    });
    await instance.alarm();
    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.setAlarms).toEqual([]);
  });

  it('keeps the signer unloaded after transient storage.get failures and loads persisted keys on retry', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = due;
    storage.failNextGet(STATE_KEY, 2);

    const instance = await start(storage);

    expect(storage.transactionCalls).toBe(0);
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(0);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(storage.alarm).toBe(due);
    expect(storage.setAlarms).toEqual([]);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.getArgs).toHaveLength(3);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(storage.alarm).toBe(due);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.signer.load_failed"')
    );
  });

  it('keeps the signer unloaded after transient storage.getAlarm failures and loads stored keys on retry', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = due;
    storage.failNextGetAlarm(2);

    const instance = await start(storage);

    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(0);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(storage.alarm).toBe(due);
    expect(storage.setAlarms).toEqual([]);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    expect(storage.alarm).toBe(due);
    expect(storage.setAlarms).toEqual([]);
  });

  it('stays unloaded until a cold-start alarm write succeeds', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = null;
    storage.failNextSetAlarm(2);

    const instance = await start(storage);

    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.alarm).toBeNull();
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.alarm).toBe(due);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.txnSetAlarms).toEqual([due]);
    expect(storage.transactionCalls).toBe(3);
  });

  it('does not cache a ready state when the cold-start bootstrap transaction fails', async () => {
    const storage = new FakeStorage();
    storage.failNextTransaction(2);

    const instance = await start(storage);

    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(STATE_KEY)).toBe(false);
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.has(STATE_KEY)).toBe(false);
    expect(storage.alarm).toBeNull();

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(3);
    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.signer).toBe(0);
    expect(storage.alarm).toBe(nextChangeAt({ ...stored, forgotten: [] }));
  });

  it('retries a failed rotation transaction from persisted keys without re-keying', async () => {
    const now = Date.now();
    const seeded = await stateAt(now);
    const dueState: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: now - 1_000 },
    };
    const storage = new FakeStorage();
    await seed(storage, dueState);
    storage.alarm = 1_234;
    storage.failNextTransaction(2);

    const instance = await start(storage);

    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(dueState));
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(dueState));
    expect(storage.alarm).toBe(1_234);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(3);
    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.current.kid).toBe(dueState.next.kid);
    expect(stored.next.kid).not.toBe(dueState.next.kid);
    expect(stored.retired.map(key => key.kid)).toEqual([dueState.current.kid]);
    const expectedAlarm = nextChangeAt({ ...stored, forgotten: [] });
    expect(storage.txnSetAlarms).toEqual([expectedAlarm]);
    expect(storage.alarm).toBe(expectedAlarm);
  });

  const recoveryIds: Array<[string, string | TestObjectId]> = [
    ['named', SIGNER_ID],
    ['raw', rawObjectId()],
  ];
  it.each(recoveryIds)(
    'recovers through alarm after a one-shot cold-start failure and rotates a due key (%s id)',
    async (_label, id) => {
      const now = Date.now();
      const seeded = await stateAt(now);
      const dueState: SignerState = {
        ...seeded,
        next: { ...seeded.next, activatesAt: now - 1_000 },
      };
      const storage = new FakeStorage();
      await seed(storage, dueState);
      storage.alarm = 1_234;
      storage.failNextGet(STATE_KEY, 1);

      const instance = await start(storage, id);
      expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(dueState));

      const before = Date.now();
      await instance.alarm();

      expect(storage.transactionCalls).toBe(1);
      const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
      expect(stored.current.kid).toBe(dueState.next.kid);
      expect(stored.retired.map(key => key.kid)).toEqual([dueState.current.kid]);
      const expectedAlarm = nextChangeAt({ ...stored, forgotten: [] });
      expect(expectedAlarm).toBeGreaterThanOrEqual(before);
      expect(storage.alarm).toBe(expectedAlarm);
      expect(storage.setAlarms).toEqual([]);
      expect(storage.txnSetAlarms).toEqual([expectedAlarm]);
      await expect(instance.publicKeys()).resolves.toEqual({
        status: 'refused',
        reason: 'unauthorized',
      });
    }
  );

  it('keeps the key-rotation alarm alive during a persistent storage outage', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(STATE_KEY, 100);
    const instance = await start(storage);
    await expect(instance.publicKeys()).resolves.toEqual({ status: 'unavailable' });

    const before = Date.now();
    await instance.alarm();
    const after = Date.now();

    expect(storage.setAlarms).toHaveLength(1);
    const retryAt = storage.setAlarms[0] ?? 0;
    expect(retryAt).toBeGreaterThanOrEqual(before + SIGNER_ALARM_RETRY_MS);
    expect(retryAt).toBeLessThanOrEqual(after + SIGNER_ALARM_RETRY_MS);
    expect(storage.alarm).toBe(retryAt);
    expect(storage.transactionCalls).toBe(0);
  });

  it('rejects alarm scheduling during an outage so the runtime retries it', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(STATE_KEY, 10);
    const instance = await start(storage);

    storage.failNextSetAlarm(1, 'alarm storage failed');
    await expect(instance.alarm()).rejects.toThrow('alarm storage failed');
    expect(storage.alarm).toBeNull();
    expect(storage.setAlarms).toEqual([]);
  });

  it('coalesces a concurrent RPC wave during a transient outage into one load attempt', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(STATE_KEY, 2);
    const instance = await start(storage);
    const getsBefore = storage.getArgs.length;
    const alarmsBefore = storage.getAlarmCalls;
    const continuation = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      expiresAt: Date.now() + 1_000,
    };

    const results = await Promise.all([
      instance.publicKeys(),
      instance.sign({}),
      instance.signMany([{}]),
      instance.signManyWithIdToken([{}], {}),
      instance.signIdToken({}),
      instance.signLogoutToken({}),
      instance.signCommittedBatch([{}], continuation),
      instance.removeKid('uts-token-00-unknown'),
    ]);

    for (const result of results) {
      expect(result).toEqual({ status: 'unavailable' });
    }
    expect(storage.getArgs).toHaveLength(getsBefore + 1);
    expect(storage.getAlarmCalls).toBe(alarmsBefore + 1);
    expect(storage.transactionCalls).toBe(0);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(STATE_KEY)).toBe(true);
  });

  it('coalesces concurrent cold-start recovery RPCs into one bootstrap transaction', async () => {
    const storage = new FakeStorage();
    storage.failNextTransaction(1);
    const instance = await start(storage);
    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(STATE_KEY)).toBe(false);
    const getsBefore = storage.getArgs.length;

    const gate = Promise.withResolvers<void>();
    storage.beforeTransaction = async () => await gate.promise;
    const continuation = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      expiresAt: Date.now() + 1_000,
    };
    const calls = Promise.all([
      instance.publicKeys(),
      instance.sign({}),
      instance.signMany([{}]),
      instance.signManyWithIdToken([{}], {}),
      instance.signIdToken({}),
      instance.signLogoutToken({}),
      instance.signCommittedBatch([{}], continuation),
      instance.removeKid('uts-token-00-unknown'),
    ]);
    await vi.waitFor(() => expect(storage.transactionCalls).toBe(2));
    await Promise.resolve();

    expect(storage.getArgs).toHaveLength(getsBefore + 1);
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.has(STATE_KEY)).toBe(false);

    gate.resolve();
    const results = await calls;
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', reason: 'unauthorized' });
    }
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.has(STATE_KEY)).toBe(true);
    expect(storage.getArgs).toHaveLength(getsBefore + 1);
    storage.beforeTransaction = null;
  });

  it('latches misconfigured for an unimportable persisted token signing key without retrying storage', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const broken: SignerState = {
      ...state,
      current: {
        ...state.current,
        privateJwk:
          state.current.privateJwk.kty === 'AKP'
            ? { ...state.current.privateJwk, priv: 'A'.repeat(16) }
            : { ...state.current.privateJwk, d: 'A'.repeat(16) },
      },
    };
    expect(SignerStateSchema.safeParse(storedSignerState(broken)).success).toBe(true);
    const storage = new FakeStorage();
    storage.data.set(STATE_KEY, storedSignerState(broken));
    storage.data.set(
      OIDC_ES384_STATE_KEY,
      await bootstrapState(0, state.current.activatedAt, () => generateEs384OidcKey(0))
    );
    storage.alarm = nextChangeAt(state);

    const instance = await start(storage);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'misconfigured',
      reason: 'load failed',
    });
    await instance.alarm();
    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.setAlarms).toEqual([]);
    expect(storage.transactionCalls).toBe(0);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.signer.load_failed"')
    );
  });

  it('releases the owner lease and waiters at expiry while the un-superseded load finishes', async () => {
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
    expect(storage.getArgs).toEqual([STORED_KEYS]);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });
    const rpc = instance.publicKeys();
    const retry = instance.alarm();
    let rpcSettled = false;
    void rpc.then(() => {
      rpcSettled = true;
    });

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS - 1);
    expect(loadedSettled).toBe(false);
    expect(rpcSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(loadedSettled).toBe(true);
    expect(rpcSettled).toBe(true);
    await loaded;
    await expect(rpc).resolves.toEqual({ status: 'unavailable' });
    await expect(retry).resolves.toBeUndefined();
    expect(storage.setAlarms).toEqual([now + SIGNER_LOAD_LEASE_MS + SIGNER_ALARM_RETRY_MS]);

    // The lease expiry did not supersede the attempt; its long load still completes and loads.
    stall = false;
    gate.resolve();
    await background[0];
    expect(storage.getArgs).toHaveLength(1);
    expect(storage.transactionCalls).toBe(1);
    expect(storage.data.has(STATE_KEY)).toBe(true);
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.getArgs).toHaveLength(1);
    await Promise.all(background);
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
    const rpc = instance.publicKeys();
    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await loaded;
    await expect(rpc).resolves.toEqual({ status: 'unavailable' });

    storage.data.set(STATE_KEY, { corrupt: true });
    stall = false;
    gate.resolve();
    await background[0];
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'misconfigured',
      reason: 'load failed',
    });
    expect(storage.transactionCalls).toBe(0);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.signer.load_failed"')
    );
    await Promise.all(background);
  });

  it('starts a replacement load when the owner lease has expired before its timer fires', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    let stall = true;
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    expect(storage.getArgs).toHaveLength(1);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    // Move the clock past the lease without firing the lease timer, as a suspending event loop can.
    vi.setSystemTime(now + SIGNER_LOAD_LEASE_MS);
    stall = false;
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.getArgs).toHaveLength(2);
    expect(storage.transactionCalls).toBe(1);
    expect(loadedSettled).toBe(false);

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.transactionCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    await loaded;
    await Promise.all(background);
  });

  it('registers a waiter before an already-elapsed lease expiry drains the queue', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => await gate.promise;
    const { instance, loaded } = begin(storage);
    const clock = vi.spyOn(Date, 'now');
    let calls = 0;
    clock.mockImplementation(() => {
      calls += 1;
      return calls >= 3 ? now + SIGNER_LOAD_LEASE_MS : now;
    });
    const follower = instance.publicKeys();
    let settled = false;
    void follower.then(() => {
      settled = true;
    });
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(settled).toBe(true);
    await expect(follower).resolves.toEqual({ status: 'unavailable' });
    clock.mockRestore();

    gate.resolve();
    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await loaded;
  });

  it('lets an alarm repair whose write outlives the lease finish without a replacement', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const due = nextChangeAt(seeded);
    const storage = new FakeStorage();
    await seed(storage, seeded);
    storage.alarm = 1_234;
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    storage.beforeTxnSetAlarm = async () => {
      storage.beforeTxnSetAlarm = null;
      writeStarted.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await writeStarted.promise;
    expect(storage.getArgs).toHaveLength(1);
    expect(storage.txnSetAlarms).toEqual([]);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    expect(loadedSettled).toBe(true);
    await loaded;
    expect(storage.getArgs).toHaveLength(1);

    gate.resolve();
    await background[0];
    expect(storage.transactionCalls).toBe(1);
    expect(storage.txnSetAlarms).toEqual([due]);
    expect(storage.alarm).toBe(due);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.getArgs).toHaveLength(1);
    await Promise.all(background);
  });

  it('rolls back a superseded alarm write so it cannot overwrite a replacement alarm', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const dueAt = now + 1_000;
    const soonDue: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: dueAt },
    };
    const storage = new FakeStorage();
    await seed(storage, soonDue);
    storage.alarm = 1_234;
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    storage.beforeTxnSetAlarm = async () => {
      storage.beforeTxnSetAlarm = null;
      writeStarted.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await writeStarted.promise;
    expect(storage.transactionCalls).toBe(1);
    expect(storage.getArgs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await loaded;
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(2);
    const rotated = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(rotated.current.kid).toBe(soonDue.next.kid);
    const replacementAlarm = nextChangeAt({ ...rotated, forgotten: [] });
    expect(replacementAlarm).not.toBe(dueAt);
    expect(storage.alarm).toBe(replacementAlarm);
    expect(storage.txnSetAlarms).toEqual([replacementAlarm]);

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.alarm).toBe(replacementAlarm);
    expect(storage.txnSetAlarms).toEqual([replacementAlarm]);
    expect(storage.transactionCalls).toBe(2);
    await Promise.all(background);
  });

  it('keeps the post-commit phase and key-event audit log when the lease expires during commit', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const dueState: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: now - 1_000 },
    };
    const storage = new FakeStorage();
    await seed(storage, dueState);
    storage.alarm = 1_234;
    const gate = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    storage.afterTransaction = async () => {
      storage.afterTransaction = null;
      committed.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await committed.promise;
    expect(storage.transactionCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await loaded;
    gate.resolve();
    await background[0];
    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.current.kid).toBe(dueState.next.kid);
    expect(storage.transactionCalls).toBe(1);
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('"event":"uts.signer.key_event"'));

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(1);
    const keyEvents = logs.mock.calls.filter(call =>
      String(call[0]).includes('"event":"uts.signer.key_event"')
    );
    expect(keyEvents).toHaveLength(1);
    expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('uts.signer.load_failed'));
    await Promise.all(background);
  });

  it('keeps the post-commit phase and key-event audit log when the lease expires during a transition commit', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const dueAt = now + 60_000;
    const soonDue: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: dueAt },
    };
    const storage = new FakeStorage();
    await seed(storage, soonDue);
    storage.alarm = nextChangeAt(soonDue);
    const instance = await start(storage);
    verifiedAuth.enabled = true;
    const transactionsBefore = storage.transactionCalls;
    await vi.advanceTimersByTimeAsync(60_000);

    const gate = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    storage.afterTransaction = async () => {
      storage.afterTransaction = null;
      committed.resolve();
      await gate.promise;
    };
    const read = instance.publicKeys();
    await committed.promise;
    expect(storage.transactionCalls).toBe(transactionsBefore + 1);

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await expect(read).resolves.toEqual({ status: 'unavailable' });
    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();

    const stored = SignerStateSchema.parse(storage.data.get(STATE_KEY));
    expect(stored.current.kid).toBe(soonDue.next.kid);
    expect(storage.transactionCalls).toBe(transactionsBefore + 1);
    expect(
      logs.mock.calls.filter(call => String(call[0]).includes('"event":"uts.signer.key_event"'))
    ).toHaveLength(1);

    const published = await instance.publicKeys();
    expect(published.status).toBe('ok');
    if (published.status !== 'ok') throw new Error('expected published keys');
    expect(published.keys.map(key => key.kid)).toEqual([
      stored.current.kid,
      stored.next.kid,
      ...stored.retired.map(key => key.kid),
    ]);
    expect(storage.transactionCalls).toBe(transactionsBefore + 1);
    expect(
      logs.mock.calls.filter(call => String(call[0]).includes('"event":"uts.signer.key_event"'))
    ).toHaveLength(1);
  });

  it('keeps the scheduled alarm after the lease expires during a transition alarm write', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const state = await stateAt(now);
    const due = nextChangeAt(state);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = due;
    const instance = await start(storage);
    verifiedAuth.enabled = true;
    await expect(instance.publicKeys()).resolves.toMatchObject({ status: 'ok' });
    storage.alarm = 1_234;
    const alarmsBefore = storage.getAlarmCalls;

    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    storage.beforeSetAlarm = async () => {
      storage.beforeSetAlarm = null;
      writeStarted.resolve();
      await gate.promise;
    };
    const running = instance.alarm();
    await writeStarted.promise;
    expect(storage.alarm).toBe(1_234);

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    await expect(running).resolves.toBeUndefined();
    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.alarm).toBe(due);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'ok',
      signer: state.signer,
      keys: expect.any(Array),
    });
    expect(storage.getAlarmCalls).toBe(alarmsBefore + 1);
  });

  it('bounds coalesced waiters by their deadlines without releasing the active load lease', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, seeded);
    storage.alarm = nextChangeAt(seeded);
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded } = begin(storage);
    const short = instance.publicKeys(undefined, { deadlineAt: now + 1_000 });
    const long = instance.publicKeys();
    let shortSettled = false;
    void short.then(() => {
      shortSettled = true;
    });
    let longSettled = false;
    void long.then(() => {
      longSettled = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(shortSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(shortSettled).toBe(true);
    expect(longSettled).toBe(false);
    await expect(short).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getArgs).toHaveLength(1);

    stall = false;
    gate.resolve();
    await loaded;
    await expect(long).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
    expect(storage.getArgs).toHaveLength(1);
    expect(storage.transactionCalls).toBe(0);
  });

  it('bounds the initiating caller by its deadline without releasing the active load lease', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, seeded);
    storage.alarm = nextChangeAt(seeded);
    storage.failNextGet(STATE_KEY, 1);
    const { instance, loaded, background } = begin(storage);
    await loaded;
    expect(storage.getArgs).toHaveLength(1);
    const backgroundBefore = background.length;

    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => await gate.promise;
    const initiating = instance.publicKeys(undefined, { deadlineAt: now + 1_000 });
    const follower = instance.publicKeys();
    let attemptSettled = false;
    void background[backgroundBefore]?.then(() => {
      attemptSettled = true;
    });
    let initiatingSettled = false;
    void initiating.then(() => {
      initiatingSettled = true;
    });
    let followerSettled = false;
    void follower.then(() => {
      followerSettled = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(initiatingSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(initiatingSettled).toBe(true);
    expect(followerSettled).toBe(false);
    await expect(initiating).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getArgs).toHaveLength(2);
    // The early deadline return keeps the in-flight attempt alive through waitUntil.
    expect(background).toHaveLength(backgroundBefore + 1);
    expect(attemptSettled).toBe(false);

    storage.beforeGet = null;
    gate.resolve();
    await expect(follower).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
    await background[backgroundBefore];
    expect(attemptSettled).toBe(true);
    expect(storage.getArgs).toHaveLength(2);
    expect(storage.transactionCalls).toBe(0);
    await Promise.all(background);
  });

  it('rolls back a superseded load transaction interrupted while writing storage', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    const putStarted = Promise.withResolvers<void>();
    storage.beforeTxnPut = async () => {
      storage.beforeTxnPut = null;
      putStarted.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await putStarted.promise;
    expect(storage.transactionCalls).toBe(1);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    expect(loadedSettled).toBe(true);
    await loaded;
    expect(storage.data.has(STATE_KEY)).toBe(false);

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(2);
    const committed = storage.data.get(STATE_KEY);
    expect(committed).toBeDefined();
    const alarm = storage.alarm;
    expect(background).toHaveLength(3);

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.transactionCalls).toBe(2);
    expect(storage.data.get(STATE_KEY)).toBe(committed);
    expect(storage.alarm).toBe(alarm);
    expect(background).toHaveLength(3);
    await Promise.all(background);
  });

  it('fences a superseded cold-start attempt after storage reads and recovers on the next call', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const storage = new FakeStorage();
    const gate = Promise.withResolvers<void>();
    const txnStarted = Promise.withResolvers<void>();
    storage.beforeTransaction = async () => {
      txnStarted.resolve();
      await gate.promise;
    };
    const { instance, loaded, background } = begin(storage);
    await txnStarted.promise;
    expect(storage.transactionCalls).toBe(1);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });
    const short = instance.publicKeys(undefined, { deadlineAt: now + 1_000 });
    let shortSettled = false;
    void short.then(() => {
      shortSettled = true;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(shortSettled).toBe(true);
    await expect(short).resolves.toEqual({ status: 'unavailable' });
    expect(storage.transactionCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS - 1_000);
    expect(loadedSettled).toBe(true);
    await loaded;

    storage.beforeTransaction = null;
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(2);
    const committed = storage.data.get(STATE_KEY);
    expect(committed).toBeDefined();
    const alarm = storage.alarm;
    expect(background).toHaveLength(3);

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.data.get(STATE_KEY)).toBe(committed);
    expect(storage.alarm).toBe(alarm);
    expect(storage.transactionCalls).toBe(2);
    expect(background).toHaveLength(3);
    await Promise.all(background);
  });

  it('fences a superseded load from rewriting the alarm after storage reads resolve late', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const seeded = await stateAt(now);
    const oldDue = now + 1_000;
    const dueState: SignerState = {
      ...seeded,
      next: { ...seeded.next, activatesAt: oldDue },
    };
    const storage = new FakeStorage();
    await seed(storage, dueState);
    storage.alarm = 1_234;
    const gate = Promise.withResolvers<void>();
    let stall = true;
    storage.beforeGetAlarm = async () => {
      if (stall) await gate.promise;
    };
    const { instance, loaded } = begin(storage);
    expect(storage.getAlarmCalls).toBe(1);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    await vi.advanceTimersByTimeAsync(SIGNER_LOAD_LEASE_MS);
    expect(loadedSettled).toBe(true);
    await loaded;

    stall = false;
    storage.beforeGetAlarm = null;
    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.transactionCalls).toBe(1);
    expect(storage.setAlarms).toEqual([]);
    const rotatedAlarm = storage.alarm;
    expect(rotatedAlarm).not.toBe(oldDue);
    expect(rotatedAlarm).not.toBe(1_234);

    gate.resolve();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(storage.setAlarms).toEqual([]);
    expect(storage.alarm).toBe(rotatedAlarm);
    expect(storage.transactionCalls).toBe(1);
  });

  it('latches misconfigured for a new signer object under the wrong name or jurisdiction', async () => {
    for (const [id, reason] of [
      [objectId('development:signer:00'), 'signer object was not created by its signer name'],
      [objectId(SIGNER_ID, 'none'), 'signer object is in jurisdiction none, not eu'],
    ] as const) {
      const storage = new FakeStorage();
      const instance = await start(storage, id);
      const refused = { status: 'misconfigured', reason };

      await expect(instance.publicKeys()).resolves.toEqual(refused);
      await expect(instance.sign({})).resolves.toEqual(refused);
      await instance.alarm();

      expect(storage.getArgs).toEqual([STORED_KEYS]);
      expect(storage.getAlarmCalls).toBe(1);
      expect(storage.setAlarms).toEqual([]);
      expect(storage.transactionCalls).toBe(0);
      expect(storage.data.size).toBe(0);
    }
  });
});
