import {
  MANAGER_LOGIN_ALGORITHM,
  ManagerPrivateJwkSchema,
  ManagerPublicJwkSchema,
  toManagerJwk,
  type ManagerPrivateJwk,
  type ManagerPublicJwk,
} from '@kilocode/sts-contracts';
import { calculateJwkThumbprint, decodeProtectedHeader, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as rpcAuth from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';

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

const {
  UtsManagerAuthDO,
  MANAGER_AUTH_LOAD_DEADLINE_MS,
  MANAGER_AUTH_MAX_LOAD_WAITERS,
  MANAGER_AUTH_JWKS_LOCK_WAIT_MS,
} = await import('../../src/dos/UtsManagerAuthDO');

const LOGIN_KEY_NAME = 'manager-login-key';
const MANAGER_AUTH_ID = 'production:manager-auth';

type StoredLoginKey = {
  kid: string;
  privateJwk: ManagerPrivateJwk;
  publicJwk: ManagerPublicJwk;
};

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
  readonly getCalls: string[] = [];
  readonly putCalls: Array<{ key: string; value: unknown }> = [];
  beforeGet: (() => Promise<void>) | null = null;
  readonly #getFaults = new Map<string, Error[]>();

  failNextGet(key: string, times = 1, message = `storage.get(${key}) failed`): void {
    const queue = this.#getFaults.get(key) ?? [];
    for (let index = 0; index < times; index += 1) queue.push(new Error(message));
    this.#getFaults.set(key, queue);
  }

  async get(key: string): Promise<unknown> {
    this.getCalls.push(key);
    await Promise.resolve();
    if (this.beforeGet !== null) await this.beforeGet();
    const fault = this.#getFaults.get(key)?.shift();
    if (fault !== undefined) throw fault;
    const value = this.data.get(key);
    await Promise.resolve();
    return value;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
    this.putCalls.push({ key, value });
    await Promise.resolve();
  }
}

function makeEnv(): Env {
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

function createInstance(storage: FakeStorage, id = objectId(MANAGER_AUTH_ID)) {
  let loaded: Promise<void> = Promise.resolve();
  const ctx = {
    id,
    storage,
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      loaded = fn();
      return loaded;
    },
  };
  const instance = new UtsManagerAuthDO(ctx as unknown as DurableObjectState, makeEnv());
  return { instance, loaded };
}

async function start(
  storage: FakeStorage,
  id = objectId(MANAGER_AUTH_ID)
): Promise<InstanceType<typeof UtsManagerAuthDO>> {
  const { instance, loaded } = createInstance(storage, id);
  await loaded;
  return instance;
}

function loadTimeoutLogs(): number {
  return vi
    .mocked(console.error)
    .mock.calls.filter(
      ([line]) => typeof line === 'string' && line.includes('uts.manager_auth.load_timed_out')
    ).length;
}

function expectRecovered(
  instance: InstanceType<typeof UtsManagerAuthDO>,
  stored: StoredLoginKey
): Promise<void> {
  return expect(instance.jwks()).resolves.toEqual({
    status: 'ok',
    jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
  });
}

async function createStoredKey(): Promise<StoredLoginKey> {
  const pair = await generateKeyPair(MANAGER_LOGIN_ALGORITHM, { extractable: true });
  const publicJwk = ManagerPublicJwkSchema.parse(await exportJWK(pair.publicKey));
  return {
    kid: await calculateJwkThumbprint(publicJwk),
    privateJwk: ManagerPrivateJwkSchema.parse(await exportJWK(pair.privateKey)),
    publicJwk,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('UtsManagerAuthDO cold-start resilience', () => {
  it('stays unloaded through transient storage failures and recovers the stored key without re-keying', async () => {
    const stored = await createStoredKey();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 3);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);

    await expect(instance.jwks()).resolves.toEqual({ status: 'unavailable' });
    await expect(instance.signLoginJwt()).resolves.toEqual({ status: 'unavailable' });
    expect(storage.getCalls).toHaveLength(3);

    await expect(instance.jwks()).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
    });
    const signed = await instance.signLoginJwt();
    expect(signed.status).toBe('signed');
    if (signed.status !== 'signed') throw new Error(`unexpected status ${signed.status}`);
    expect(decodeProtectedHeader(signed.jwt).kid).toBe(stored.kid);
    expect(storage.putCalls).toEqual([]);
    expect(storage.data.get(LOGIN_KEY_NAME)).toBe(stored);
  });

  it('recovers an empty key store and creates the key once on the first login', async () => {
    const storage = new FakeStorage();
    storage.failNextGet(LOGIN_KEY_NAME, 2);
    const instance = await start(storage);

    await expect(instance.jwks()).resolves.toEqual({ status: 'unavailable' });
    await expect(instance.jwks()).resolves.toEqual({ status: 'ok', jwks: { keys: [] } });

    const signed = await instance.signLoginJwt();
    expect(signed.status).toBe('signed');
    if (signed.status !== 'signed') throw new Error(`unexpected status ${signed.status}`);
    expect(storage.putCalls).toHaveLength(1);
    const stored = storage.data.get(LOGIN_KEY_NAME) as StoredLoginKey;
    expect(decodeProtectedHeader(signed.jwt).kid).toBe(stored.kid);
    await expect(instance.jwks()).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
    });
    expect(storage.putCalls).toHaveLength(1);
  });

  it('coalesces concurrent cold-start calls into one retry load attempt', async () => {
    const stored = await createStoredKey();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 1);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);
    expect(storage.data.has(LOGIN_KEY_NAME)).toBe(true);

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => {
      entered.resolve();
      await gate.promise;
    };
    const calls = Promise.all([
      instance.jwks(),
      instance.jwks(),
      instance.signLoginJwt(),
      instance.signLoginJwt(),
    ]);
    await entered.promise;
    await Promise.resolve();

    expect(storage.getCalls).toHaveLength(2);
    gate.resolve();
    const [firstJwks, secondJwks, firstSign, secondSign] = await calls;
    expect(firstJwks).toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
    });
    expect(secondJwks).toEqual(firstJwks);
    expect(firstSign.status).toBe('signed');
    expect(secondSign.status).toBe('signed');
    expect(storage.getCalls).toHaveLength(2);
    expect(storage.putCalls).toEqual([]);
  });

  it.each([
    ['name', objectId('production:manager-auth-other')],
    ['jurisdiction', objectId(MANAGER_AUTH_ID, 'none')],
  ])(
    'permanently refuses an object with the wrong %s without reading storage',
    async (_label, id) => {
      const storage = new FakeStorage();
      const instance = await start(storage, id);
      const refused = {
        status: 'misconfigured',
        reason: 'manager auth object was not created by its name in this environment',
      } as const;

      await expect(instance.jwks()).resolves.toEqual(refused);
      await expect(instance.signLoginJwt()).resolves.toEqual(refused);
      expect(storage.getCalls).toEqual([]);
    }
  );

  it.each([
    ['an unparseable stored key', { not: 'a login key' }],
    [
      'an unimportable private JWK',
      {
        kid: 'bad-key',
        privateJwk: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA', d: 'AA' },
        publicJwk: { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA' },
      },
    ],
  ])('permanently refuses %s and stops rereading storage', async (_label, stored) => {
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    const instance = await start(storage);
    const refused = { status: 'misconfigured', reason: 'load failed' } as const;

    await expect(instance.jwks()).resolves.toEqual(refused);
    await expect(instance.signLoginJwt()).resolves.toEqual(refused);
    expect(storage.getCalls).toHaveLength(1);
    await expect(instance.jwks()).resolves.toEqual(refused);
    expect(storage.getCalls).toHaveLength(1);
  });

  it('times out a stalled constructor load and recovers without re-keying', async () => {
    const stored = await createStoredKey();
    vi.useFakeTimers();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    let stall = true;
    storage.beforeGet = async () => {
      if (stall) await new Promise<void>(() => undefined);
    };
    const { instance, loaded } = createInstance(storage);
    let loadedSettled = false;
    void loaded.then(() => {
      loadedSettled = true;
    });

    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_LOAD_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(loadedSettled).toBe(true);
    expect(storage.getCalls).toHaveLength(1);
    expect(loadTimeoutLogs()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    stall = false;
    storage.beforeGet = null;
    await expectRecovered(instance, stored);
    const signed = await instance.signLoginJwt();
    expect(signed.status).toBe('signed');
    expect(storage.putCalls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces stalled retry waiters, ignores a late corrupt resolution, and recovers next wave', async () => {
    const stored = await createStoredKey();
    const corrupt = { not: 'a login key' };
    vi.useFakeTimers();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 1);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);

    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let nextGate = 0;
    storage.beforeGet = async () => {
      const gate = gates[nextGate++];
      if (gate !== undefined) await gate.promise;
    };
    const firstWave: string[] = [];
    const wave = Promise.all([
      instance.jwks().then(result => {
        firstWave.push(result.status);
        return result;
      }),
      instance.jwks().then(result => {
        firstWave.push(result.status);
        return result;
      }),
      instance.signLoginJwt().then(result => {
        firstWave.push(result.status);
        return result;
      }),
      instance.signLoginJwt().then(result => {
        firstWave.push(result.status);
        return result;
      }),
    ]);

    await vi.advanceTimersByTimeAsync(0);
    expect(storage.getCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_LOAD_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(firstWave).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable']);
    expect(loadTimeoutLogs()).toBe(1);
    expect(storage.getCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    await wave;

    let secondResult: Awaited<ReturnType<typeof instance.jwks>> | undefined;
    const second = instance.jwks().then(result => {
      secondResult = result;
      return result;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.getCalls).toHaveLength(3);

    storage.data.set(LOGIN_KEY_NAME, corrupt);
    gates[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(secondResult).toBeUndefined();
    expect(storage.getCalls).toHaveLength(3);

    storage.data.set(LOGIN_KEY_NAME, stored);
    gates[1]!.resolve();
    await expect(second).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
    });
    expect(loadTimeoutLogs()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases waiters for a canceled owner whose timer never runs and then recovers', async () => {
    const stored = await createStoredKey();
    vi.useFakeTimers();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 1);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);

    const entered = Promise.withResolvers<void>();
    storage.beforeGet = async () => {
      entered.resolve();
      await new Promise<void>(() => undefined);
    };
    const fakeSetTimeout = globalThis.setTimeout.bind(globalThis);
    let dropOwnerTimer = true;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (dropOwnerTimer) {
        dropOwnerTimer = false;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return (fakeSetTimeout as (...callArgs: unknown[]) => ReturnType<typeof setTimeout>)(
        fn,
        ms,
        ...args
      );
    }) as typeof setTimeout);

    void instance.jwks();
    await entered.promise;
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(storage.getCalls).toHaveLength(2);

    const waiterResults: string[] = [];
    const waiters = [
      instance.jwks().then(result => {
        waiterResults.push(result.status);
        return result;
      }),
      instance.signLoginJwt().then(result => {
        waiterResults.push(result.status);
        return result;
      }),
    ];
    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_LOAD_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(waiterResults).toHaveLength(2);
    expect(waiterResults).toEqual(['unavailable', 'unavailable']);
    expect(loadTimeoutLogs()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all(waiters);

    storage.beforeGet = null;
    await expectRecovered(instance, stored);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reaps an expired canceled-owner lease on the next call without waiters', async () => {
    const stored = await createStoredKey();
    vi.useFakeTimers();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 1);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);

    const entered = Promise.withResolvers<void>();
    let drop = true;
    storage.beforeGet = async () => {
      if (storage.getCalls.length !== 2) return;
      entered.resolve();
      await new Promise<void>(() => undefined);
    };
    const fakeSetTimeout = globalThis.setTimeout.bind(globalThis);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (drop) {
        drop = false;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return (fakeSetTimeout as (...callArgs: unknown[]) => ReturnType<typeof setTimeout>)(
        fn,
        ms,
        ...args
      );
    }) as typeof setTimeout);

    void instance.jwks();
    await entered.promise;
    expect(storage.getCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_LOAD_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(loadTimeoutLogs()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    storage.beforeGet = null;
    await expectRecovered(instance, stored);
    expect(storage.getCalls).toHaveLength(3);
    expect(loadTimeoutLogs()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the jwks wait behind a first-login key creation below the caller deadline', async () => {
    const stored = await createStoredKey();
    vi.useFakeTimers();
    const storage = new FakeStorage();
    const instance = await start(storage);

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    storage.beforeGet = async () => {
      storage.beforeGet = null;
      entered.resolve();
      await gate.promise;
    };
    const sign = instance.signLoginJwt();
    await entered.promise;

    let jwksSettled = false;
    const jwks = instance.jwks().then(result => {
      jwksSettled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_JWKS_LOCK_WAIT_MS - 1);
    expect(jwksSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(jwks).resolves.toEqual({ status: 'unavailable' });
    expect(MANAGER_AUTH_JWKS_LOCK_WAIT_MS).toBeLessThan(1_500);

    storage.data.set(LOGIN_KEY_NAME, stored);
    gate.resolve();
    const signed = await sign;
    expect(signed.status).toBe('signed');
    await expect(instance.jwks()).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [toManagerJwk(stored.publicJwk, stored.kid)] },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('caps waiters behind a stalled load and fails excess callers fast', async () => {
    const stored = await createStoredKey();
    vi.useFakeTimers();
    const storage = new FakeStorage();
    storage.data.set(LOGIN_KEY_NAME, stored);
    storage.failNextGet(LOGIN_KEY_NAME, 1);
    const instance = await start(storage);
    expect(storage.getCalls).toHaveLength(1);

    const entered = Promise.withResolvers<void>();
    storage.beforeGet = async () => {
      entered.resolve();
      await new Promise<void>(() => undefined);
    };
    void instance.jwks();
    await entered.promise;
    expect(storage.getCalls).toHaveLength(2);

    const settled = new Map<number, string>();
    const calls: Array<Promise<unknown>> = [];
    for (let index = 0; index < MANAGER_AUTH_MAX_LOAD_WAITERS + 2; index += 1) {
      const call = index % 2 === 0 ? instance.jwks() : instance.signLoginJwt();
      calls.push(
        call.then(result => {
          settled.set(index, result.status);
          return result;
        })
      );
    }
    await vi.advanceTimersByTimeAsync(0);
    const overflowStart = MANAGER_AUTH_MAX_LOAD_WAITERS;
    expect(settled.get(overflowStart)).toBe('unavailable');
    expect(settled.get(overflowStart + 1)).toBe('unavailable');
    expect(settled.size).toBe(2);
    expect(vi.getTimerCount()).toBe(1 + MANAGER_AUTH_MAX_LOAD_WAITERS);

    await vi.advanceTimersByTimeAsync(MANAGER_AUTH_LOAD_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled.size).toBe(MANAGER_AUTH_MAX_LOAD_WAITERS + 2);
    for (const status of settled.values()) expect(status).toBe('unavailable');
    expect(loadTimeoutLogs()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all(calls);

    storage.beforeGet = null;
    await expectRecovered(instance, stored);
    expect(vi.getTimerCount()).toBe(0);
  });
});
