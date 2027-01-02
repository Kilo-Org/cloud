import {
  toManagerJwk,
  type ManagerPrivateJwk,
  type ManagerPublicJwk,
} from '@kilocode/sts-contracts';
import { decodeProtectedHeader } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as rpcAuth from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';
import { generateEs384OidcKey, generateSigningKey } from '../../src/keys/ed25519';
import {
  bootstrapState,
  nextChangeAt,
  OIDC_ES384_STATE_KEY,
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

const { KeyLock } = await import('../../src/dos/key-lock');
const { UtsManagerAuthDO } = await import('../../src/dos/UtsManagerAuthDO');
const { UtsSignerDO, SIGNER_ALARM_RETRY_MS } = await import('../../src/dos/UtsSignerDO');

const LOGIN_KEY_NAME = 'manager-login-key';
const STATE_KEY = 'signer-state';
const MANAGER_AUTH_ID = 'production:manager-auth';
const SIGNER_ID = 'production:signer:00';

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function objectId(name: string, jurisdiction = 'eu') {
  return {
    name,
    jurisdiction,
    equals: (other: unknown) => {
      const candidate = other as { name?: string; jurisdiction?: string } | undefined;
      return candidate?.name === name && (candidate.jurisdiction ?? 'none') === jurisdiction;
    },
    toString: () => name,
  };
}

function dropFirstTimeout() {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  let drop = true;
  return vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (drop) {
      drop = false;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return (realSetTimeout as (...callArgs: unknown[]) => ReturnType<typeof setTimeout>)(
      fn,
      ms,
      ...args
    );
  }) as typeof setTimeout);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('KeyLock lease and waiter recovery', () => {
  it('releases and wakes a queued waiter immediately without baton passing', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock();
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = lock.run(async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
    });
    const secondDone = Promise.withResolvers<void>();
    void lock.run(async () => {
      order.push('second');
      secondDone.resolve();
    });
    await flush();
    expect(order).toEqual(['first:start']);

    gate.resolve();
    await first;
    await flush();
    expect(order).toEqual(['first:start', 'first:end', 'second']);
    await secondDone.promise;
    expect(lock.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers after a queued waiter is canceled before its finally can run', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock();
    const holderDone = Promise.withResolvers<void>();
    const first = lock.run(async () => {
      await holderDone.promise;
    });
    // A second waiter acquires after the first releases and then stalls forever, as a canceled
    // request whose continuation never resumes.
    const stalled = lock.run(() => new Promise<void>(() => undefined));
    const stalledExpectation = expect(stalled).rejects.toMatchObject({
      name: 'KeyLockTimeoutError',
    });
    await flush();

    holderDone.resolve();
    await first;
    await flush();
    expect(lock.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    let nextRan = false;
    void lock.run(async () => {
      nextRan = true;
    });
    await flush();
    expect(nextRan).toBe(false);

    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(nextRan).toBe(true);
    expect(lock.busy).toBe(false);
    await stalledExpectation;
  });

  it('releases a stalled holder whose owner timer was dropped via a waiter timer', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock();
    dropFirstTimeout();
    let holderSettled = false;
    let holderError: unknown;
    void lock
      .run(() => new Promise<void>(() => undefined))
      .catch(error => {
        holderSettled = true;
        holderError = error;
      });
    await flush();

    let waiterSettled = false;
    let waiterError: unknown;
    void lock
      .run(async () => undefined)
      .then(
        () => {
          waiterSettled = true;
        },
        error => {
          waiterSettled = true;
          waiterError = error;
        }
      );
    await flush();
    expect(waiterSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(waiterSettled).toBe(true);
    expect(waiterError).toBeInstanceOf(Error);
    expect((waiterError as Error).name).toBe('KeyLockTimeoutError');
    expect(holderSettled).toBe(true);
    expect(holderError).toBeInstanceOf(Error);

    let laterRan = false;
    void lock.run(async () => {
      laterRan = true;
    });
    await flush();
    expect(laterRan).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lazily reaps a stalled holder with a dropped timer and no waiters', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock();
    dropFirstTimeout();
    void lock.run(() => new Promise<void>(() => undefined)).catch(() => undefined);
    await flush();
    expect(lock.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(lock.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    let ran = false;
    await lock.run(async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(lock.busy).toBe(false);
  });

  it('does not let a stale holder release a newer holder or leak a rejection', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock();
    const staleGate = Promise.withResolvers<void>();
    let staleSignal: AbortSignal | undefined;
    const staleRun = lock.run(async signal => {
      staleSignal = signal;
      await staleGate.promise;
    });
    await flush();

    await vi.advanceTimersByTimeAsync(1);
    const newGate = Promise.withResolvers<void>();
    let newStarted = false;
    const newRun = lock.run(async () => {
      newStarted = true;
      await newGate.promise;
    });
    await flush();
    expect(newStarted).toBe(false);

    const staleExpectation = expect(staleRun).rejects.toMatchObject({
      name: 'KeyLockTimeoutError',
    });
    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(newStarted).toBe(true);
    expect(staleSignal?.aborted).toBe(true);
    await staleExpectation;

    staleGate.reject(new Error('stale holder failed late'));
    await flush();
    expect(lock.busy).toBe(true);

    newGate.resolve();
    await newRun;
    expect(lock.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases synchronously when work throws and honors custom options', async () => {
    vi.useFakeTimers();
    const lock = new KeyLock({ leaseMs: 200, waitTimeoutMs: 50 });
    await expect(
      lock.run(() => {
        throw new Error('sync failure');
      })
    ).rejects.toThrow('sync failure');
    expect(lock.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const gate = Promise.withResolvers<void>();
    const holder = lock.run(async () => {
      await gate.promise;
    });
    const holderExpectation = expect(holder).rejects.toMatchObject({
      name: 'KeyLockTimeoutError',
    });
    await flush();
    const timedOutWaiter = lock.run(async () => undefined);
    const timedOutExpectation = expect(timedOutWaiter).rejects.toMatchObject({
      name: 'KeyLockTimeoutError',
    });
    await vi.advanceTimersByTimeAsync(50);
    await timedOutExpectation;
    expect(lock.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(lock.busy).toBe(false);
    await holderExpectation;
    expect(vi.getTimerCount()).toBe(0);
  });
});

type StoredLoginKey = {
  kid: string;
  privateJwk: ManagerPrivateJwk;
  publicJwk: ManagerPublicJwk;
};

class ManagerStorage {
  readonly data = new Map<string, unknown>();
  readonly putCalls: Array<{ key: string; value: unknown }> = [];
  getCalls = 0;
  onGet: ((call: number) => Promise<void> | void) | null = null;

  async get(key: string): Promise<unknown> {
    this.getCalls += 1;
    const value = this.data.get(key);
    await Promise.resolve();
    if (this.onGet !== null) await this.onGet(this.getCalls);
    await Promise.resolve();
    return value;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.putCalls.push({ key, value });
    this.data.set(key, value);
    await Promise.resolve();
  }
}

function makeManagerEnv(): Env {
  return {
    UTS_ENVIRONMENT: 'production',
    DO_JURISDICTION: 'eu',
    PAT_LOOKUP_CONNECTIONS: '10',
    WEBAUTHN_RP_ID: 'example.com',
    WEBAUTHN_ORIGINS: 'https://example.com',
    UTS_MANAGER_AUTH_DO: {
      idFromName: (name: string) => objectId(name),
      jurisdiction: (_jurisdiction: string) => ({
        idFromName: (name: string) => objectId(name),
      }),
    },
  } as unknown as Env;
}

async function startManager(
  storage: ManagerStorage
): Promise<InstanceType<typeof UtsManagerAuthDO>> {
  let loaded: Promise<void> = Promise.resolve();
  const ctx = {
    id: objectId(MANAGER_AUTH_ID),
    storage,
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      loaded = fn();
      return loaded;
    },
  };
  const instance = new UtsManagerAuthDO(ctx as unknown as DurableObjectState, makeManagerEnv());
  await loaded;
  return instance;
}

class SignerStorage {
  readonly data = new Map<string, unknown>();
  readonly kv = { list: () => [] };
  alarm: number | null = null;
  readonly setAlarms: number[] = [];
  beforeTransaction: (() => Promise<void>) | null = null;

  async get(keys: string | string[]): Promise<unknown> {
    if (Array.isArray(keys)) {
      const found = new Map<string, unknown>();
      for (const key of keys) if (this.data.has(key)) found.set(key, this.data.get(key));
      return found;
    }
    return this.data.get(keys);
  }

  async getAlarm(): Promise<number | null> {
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
    if (this.beforeTransaction !== null) await this.beforeTransaction();
    return await fn({
      put: async (key, value) => {
        this.data.set(key, value);
      },
      delete: async key => {
        this.data.delete(key);
      },
      getAlarm: async () => this.alarm,
      setAlarm: async at => {
        this.alarm = at;
      },
    });
  }
}

async function signerStateWithRetiredKey(now: number): Promise<SignerState> {
  const state = await bootstrapState(0, now, () => generateSigningKey(0));
  const retired = await generateSigningKey(0);
  return {
    ...state,
    retired: [
      {
        kid: retired.kid,
        publicJwk: retired.publicJwk,
        retiredAt: now - 1_000,
        publishedUntil: now + 60_000,
      },
    ],
  };
}

function makeSignerEnv(): Env {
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

async function startSigner(storage: SignerStorage): Promise<InstanceType<typeof UtsSignerDO>> {
  let loaded: Promise<void> = Promise.resolve();
  const background: Promise<unknown>[] = [];
  const ctx = {
    id: objectId(SIGNER_ID),
    storage,
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      loaded = fn();
      return loaded;
    },
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  };
  const instance = new UtsSignerDO(ctx as unknown as DurableObjectState, makeSignerEnv());
  await loaded;
  await Promise.all(background);
  return instance;
}

describe('Durable Object recovery from lock timeouts', () => {
  it('recovers manager-auth from a stalled key creation and ignores the late attempt', async () => {
    vi.useFakeTimers();
    const storage = new ManagerStorage();
    const instance = await startManager(storage);
    expect(storage.getCalls).toBe(1);

    const gate = Promise.withResolvers<void>();
    storage.onGet = async call => {
      if (call === 2) await gate.promise;
    };
    let stalledSettled = false;
    const stalled = instance.signLoginJwt().then(result => {
      stalledSettled = true;
      return result;
    });
    await flush();
    expect(storage.getCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);

    let queuedSettled = false;
    let queuedResult: Awaited<ReturnType<typeof instance.jwks>> | undefined;
    const queued = instance.jwks().then(result => {
      queuedSettled = true;
      queuedResult = result;
      return result;
    });
    await flush();
    expect(queuedSettled).toBe(false);

    // The queued JWKS read is bounded below its caller deadline, so it answers unavailable while
    // the stalled key creation still holds the lock instead of waiting for lease expiry.
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(queuedSettled).toBe(true);
    expect(queuedResult).toEqual({ status: 'unavailable' });
    await queued;
    expect(stalledSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    await flush();
    await expect(stalled).resolves.toEqual({ status: 'unavailable' });
    expect(stalledSettled).toBe(true);
    await expect(instance.jwks()).resolves.toEqual({ status: 'ok', jwks: { keys: [] } });

    const next = await instance.signLoginJwt();
    expect(next.status).toBe('signed');
    if (next.status !== 'signed') throw new Error(`unexpected status ${next.status}`);
    expect(storage.putCalls).toHaveLength(1);
    const created = storage.data.get(LOGIN_KEY_NAME);
    expect(created).toBeDefined();
    const createdKey = created as StoredLoginKey;
    expect(decodeProtectedHeader(next.jwt).kid).toBe(createdKey.kid);

    // Release the expired attempt: it must neither create a second key nor overwrite the phase.
    gate.resolve();
    await flush();
    expect(storage.putCalls).toHaveLength(1);
    expect((storage.data.get(LOGIN_KEY_NAME) as StoredLoginKey).kid).toBe(createdKey.kid);
    await expect(instance.jwks()).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(createdKey.publicJwk, createdKey.kid)] },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers signer publicKeys from a stalled removeKid transaction without stale commit', async () => {
    const now = Date.now();
    const state = await signerStateWithRetiredKey(now);
    const storage = new SignerStorage();
    storage.data.set(STATE_KEY, storedSignerState(state));
    storage.data.set(
      OIDC_ES384_STATE_KEY,
      await bootstrapState(0, now, () => generateEs384OidcKey(0))
    );
    storage.alarm = nextChangeAt(state);
    const originalStored = storage.data.get(STATE_KEY);
    const instance = await startSigner(storage);

    vi.useFakeTimers();
    let enteredFlag = false;
    const gate = Promise.withResolvers<void>();
    storage.beforeTransaction = async () => {
      enteredFlag = true;
      await gate.promise;
    };

    let removedSettled = false;
    let removedResult: Awaited<ReturnType<typeof instance.removeKid>> | undefined;
    void instance.removeKid(state.retired[0]!.kid).then(result => {
      removedSettled = true;
      removedResult = result;
    });
    for (let index = 0; index < 100 && !enteredFlag; index += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(enteredFlag).toBe(true);
    await vi.advanceTimersByTimeAsync(1);

    let keysSettled = false;
    let keysResult: Awaited<ReturnType<typeof instance.publicKeys>> | undefined;
    void instance.publicKeys().then(result => {
      keysSettled = true;
      keysResult = result;
    });
    await flush();
    expect(keysSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(removedSettled).toBe(true);
    expect(removedResult).toEqual({ status: 'unavailable' });
    expect(keysSettled).toBe(true);
    expect(keysResult?.status).toBe('ok');

    gate.resolve();
    await flush();
    expect(storage.data.get(STATE_KEY)).toEqual(originalStored);
  });

  it('re-arms the signer rotation alarm when the alarm lock wait times out', async () => {
    const now = Date.now();
    const state = await signerStateWithRetiredKey(now);
    const storage = new SignerStorage();
    storage.data.set(STATE_KEY, storedSignerState(state));
    storage.data.set(
      OIDC_ES384_STATE_KEY,
      await bootstrapState(0, now, () => generateEs384OidcKey(0))
    );
    storage.alarm = nextChangeAt(state);
    const instance = await startSigner(storage);

    vi.useFakeTimers();
    let enteredFlag = false;
    const gate = Promise.withResolvers<void>();
    storage.beforeTransaction = async () => {
      enteredFlag = true;
      await gate.promise;
    };
    void instance.removeKid(state.retired[0]!.kid).catch(() => undefined);
    for (let index = 0; index < 100 && !enteredFlag; index += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(enteredFlag).toBe(true);

    let alarmSettled = false;
    const alarm = instance.alarm().then(() => {
      alarmSettled = true;
    });
    await flush();
    expect(alarmSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(alarmSettled).toBe(true);
    await alarm;
    const expectedRetryAt = Date.now() + SIGNER_ALARM_RETRY_MS;
    expect(storage.alarm).toBeGreaterThanOrEqual(expectedRetryAt - 100);
    expect(storage.alarm).toBeLessThanOrEqual(expectedRetryAt + 100);
    expect(storage.setAlarms).toHaveLength(1);
    gate.resolve();
  });
});
