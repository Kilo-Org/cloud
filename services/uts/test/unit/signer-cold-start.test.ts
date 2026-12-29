import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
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

const { UtsSignerDO, SIGNER_ALARM_RETRY_MS } = await import('../../src/dos/UtsSignerDO');
const { mintDoRpcAuth, signerRpcIdentity } = await import('../../src/dos/rpc-auth');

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
  beforeTransaction: (() => Promise<void>) | null = null;
  beforeGet: ((keys: string | string[]) => Promise<void>) | null = null;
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
    if (this.beforeGet !== null) await this.beforeGet(keys);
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
    return await fn({
      put: async (key, value) => {
        this.data.set(key, value);
      },
      delete: async key => {
        this.data.delete(key);
      },
      getAlarm: async () => this.alarm,
      setAlarm: async at => {
        this.txnSetAlarms.push(at);
        this.alarm = at;
      },
    });
  }
}

function makeEnv(extra: Record<string, unknown> = {}): Env {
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
    ...extra,
  } as unknown as Env;
}

function createInstance(
  storage: FakeStorage,
  id: string | TestObjectId = SIGNER_ID,
  env = makeEnv()
) {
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
  const instance = new UtsSignerDO(ctx as unknown as DurableObjectState, env);
  return { instance, loaded, background };
}

async function start(
  storage: FakeStorage,
  id: string | TestObjectId = SIGNER_ID,
  env = makeEnv()
): Promise<InstanceType<typeof UtsSignerDO>> {
  const { instance, loaded, background } = createInstance(storage, id, env);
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
    expect(storage.setAlarms).toEqual([due]);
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
    expect(storage.transactionCalls).toBe(0);
    expect(storage.data.get(STATE_KEY)).toEqual(storedSignerState(state));

    await expect(instance.publicKeys()).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    expect(storage.alarm).toBe(due);
    expect(storage.setAlarms).toEqual([due]);
    expect(storage.transactionCalls).toBe(0);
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

  it('returns unavailable without starting storage I/O when the caller deadline has already elapsed', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(STATE_KEY, 1);
    const instance = await start(storage);
    const getsBefore = storage.getArgs.length;
    const transactionsBefore = storage.transactionCalls;

    await expect(instance.signMany([{}], undefined, Date.now() - 1)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(storage.getArgs).toHaveLength(getsBefore);
    expect(storage.transactionCalls).toBe(transactionsBefore);
  });

  it('bounds cold-start loading by the caller deadline while keeping the shared load alive', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = nextChangeAt(state);
    storage.failNextGet(STATE_KEY, 1);
    const { instance, loaded, background } = createInstance(storage);
    await loaded;
    await Promise.all(background);
    // The initial constructor load failed transiently, leaving the signer unloaded.
    expect(storage.transactionCalls).toBe(0);

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async keys => {
      if (!Array.isArray(keys)) return;
      entered.resolve();
      await gate.promise;
    };

    vi.useFakeTimers();
    try {
      const deadlineAt = Date.now() + 50;
      const leader = instance.signMany([{}], undefined, deadlineAt);
      await entered.promise;
      const follower = instance.signIdToken({}, undefined, undefined, deadlineAt);
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(50);
      await expect(leader).resolves.toEqual({ status: 'unavailable' });
      await expect(follower).resolves.toEqual({ status: 'unavailable' });
      const batchReads = () => storage.getArgs.filter(keys => keys.includes(STATE_KEY)).length;
      expect(batchReads()).toBe(2);

      gate.resolve();
      await Promise.all(background);
      storage.beforeGet = null;
      await expect(instance.publicKeys()).resolves.toEqual({
        status: 'refused',
        reason: 'unauthorized',
      });
      expect(batchReads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards the caller deadline to DO RPC auth verification on a loaded signer', async () => {
    const now = Date.now();
    const state = await stateAt(now);
    const storage = new FakeStorage();
    await seed(storage, state);
    storage.alarm = nextChangeAt(state);
    const env = makeEnv({ UTS_DO_RPC_HMAC_KEY: 'cold-start-rpc-auth-fixture-key-01' });
    const instance = await start(storage, SIGNER_ID, env);
    const authConfig = { environment: 'production' as const, jurisdiction: 'eu' as const };
    const minted = await mintDoRpcAuth(env, authConfig, undefined, {
      class: 'UtsSignerDO',
      method: 'signMany',
      object: signerRpcIdentity(authConfig, 0),
    });
    if (minted.status !== 'token') throw new Error(`mint answered ${minted.status}`);

    await expect(instance.signMany([{}], minted.token, Date.now() - 1)).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(instance.signMany([{}])).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });
});
