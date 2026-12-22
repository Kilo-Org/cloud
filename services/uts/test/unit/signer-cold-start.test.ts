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

const { UtsSignerDO } = await import('../../src/dos/UtsSignerDO');

const STATE_KEY = 'signer-state';
const SIGNER_ID = 'production:signer:00';
/** Every stored record a cold start reads, in its one read. */
const STORED_KEYS = [STATE_KEY, FORGOTTEN_KIDS_KEY, OIDC_ES384_STATE_KEY];

function objectId(name: string) {
  return {
    name,
    jurisdiction: 'eu',
    equals: (other: unknown) => (other as { name?: string } | undefined)?.name === name,
    toString: () => name,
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
  #keyReadResolved = false;

  async get(keys: string | string[]): Promise<unknown> {
    const list = Array.isArray(keys) ? keys : [keys];
    this.getArgs.push(list);
    if (Array.isArray(keys)) {
      const found = new Map<string, unknown>();
      for (const key of keys) {
        if (this.data.has(key)) found.set(key, this.data.get(key));
      }
      await Promise.resolve();
      this.#keyReadResolved = true;
      return found;
    }
    const value = this.data.get(keys);
    await Promise.resolve();
    this.#keyReadResolved = true;
    return value;
  }

  async getAlarm(): Promise<number | null> {
    this.getAlarmCalls += 1;
    this.alarmSawPendingKeyRead.push(!this.#keyReadResolved);
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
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

async function start(
  storage: FakeStorage,
  idName = SIGNER_ID
): Promise<InstanceType<typeof UtsSignerDO>> {
  let loaded: Promise<void> = Promise.resolve();
  const background: Promise<unknown>[] = [];
  const ctx = {
    id: objectId(idName),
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
    expect(storage.getArgs).toEqual([STORED_KEYS]);
    expect(storage.getAlarmCalls).toBe(1);
    expect(storage.setAlarms).toEqual([]);
  });
});
