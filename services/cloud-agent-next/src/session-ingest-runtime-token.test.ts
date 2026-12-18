import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HeldRuntimeToken,
  invalidateSessionIngestRuntimeState,
  recordSessionIngestRuntimeParent,
  SESSION_INGEST_INFLIGHT_TTL_MS,
  SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES,
  SESSION_INGEST_PARENT_CACHE_TTL_MS,
  SessionIngestRuntimeDeniedError,
  sessionIngestRuntimeToken,
} from './session-ingest-runtime-token.js';

const PARENT = {
  parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
  rootSessionId: 'ses_0123456789abcdefghijklmnop',
  orgId: null,
};

function memoryStorage() {
  const map = new Map<string, unknown>();
  let gets = 0;
  return {
    get: async <T>(key: string) => {
      gets += 1;
      return map.get(key) as T | undefined;
    },
    put: async (key: string, value: unknown) => void map.set(key, value),
    get gets() {
      return gets;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const RPC_RECEIVER_MISSING = 'The RPC receiver does not implement the method "mintTokens"';

/**
 * A strict Workers service binding. Its method runs only when the receiver is the binding itself,
 * and the method handle cannot be re-bound: workerd answers the receiver error for a bound copy
 * even though `Function.prototype.bind` keeps the stub as `this`. `mints` counts accepted calls.
 */
function strictSts() {
  const binding = {
    mints: 0,
    async mintTokens(this: unknown, request: MintRequest): Promise<MintResult> {
      if (this !== binding) throw new TypeError(RPC_RECEIVER_MISSING);
      binding.mints += 1;
      return {
        status: 'ok',
        tokens: request.tokens.map(entry => ({
          status: 'issued' as const,
          audience: entry.audience,
          scope: entry.scope,
          token: `sts-${entry.scope}`,
          jti: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
  Object.defineProperty(binding.mintTokens, 'bind', {
    value: () => async () => {
      throw new TypeError(RPC_RECEIVER_MISSING);
    },
  });
  return binding;
}

function mintEnv() {
  const sts = strictSts();
  return {
    env: {
      ENVIRONMENT: 'development',
      STS: sts,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    },
    sts,
  };
}

function answer(status: number, token = 'runtime-1', expiresIn = 300) {
  return status === 200
    ? Response.json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: expiresIn,
        scope: 'session-ingest:runtime.write',
      })
    : Response.json({ error: 'invalid_grant' }, { status });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sessionIngestRuntimeToken', () => {
  it('keeps the existing token path when no parent is recorded', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    const held = { current: null as HeldRuntimeToken };
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('mints from the parent, reuses the token, and renews it a minute before it expires', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(200, 'runtime-1'))
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now: () => now });

    expect(await read()).toBe('runtime-1');
    expect(sts.mints).toBe(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://localhost:8800/internal/session-ingest/runtime-tokens');
    expect(JSON.parse(init.body)).toEqual({
      parent_id: PARENT.parentId,
      root_session_id: PARENT.rootSessionId,
      org_id: null,
    });
    expect(init.headers.Authorization).toBe('Bearer sts-uts:session-ingest.runtime-mint');

    now += 239_000;
    expect(await read()).toBe('runtime-1');
    now += 1_000;
    expect(await read()).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws the terminal denial when UTS refuses the parent or the caller declines', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(400)));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toBeInstanceOf(
      SessionIngestRuntimeDeniedError
    );
    await expect(
      sessionIngestRuntimeToken({ env, storage, held, beforeMint: async () => false })
    ).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
  });

  it('throws on a UTS outage so the caller retries instead of using another token', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(503)));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toThrow('503');
  });

  it('caches both recorded and absent parent state until invalidated', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const now = () => 1_000;
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    expect(storage.gets).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    invalidateSessionIngestRuntimeState(storage);
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    expect(storage.gets).toBe(2);
    await recordSessionIngestRuntimeParent(storage, PARENT);
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    expect(storage.gets).toBe(3);
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    expect(storage.gets).toBe(3);

    const empty = memoryStorage();
    const emptyHeld = { current: null as HeldRuntimeToken };
    const readEmpty = () => sessionIngestRuntimeToken({ env, storage: empty, held: emptyHeld });
    expect(await readEmpty()).toBeUndefined();
    expect(await readEmpty()).toBeUndefined();
    expect(empty.gets).toBe(1);
  });

  it('re-reads the parent once the cache TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const now = () => 1_000;
    await sessionIngestRuntimeToken({ env, storage, held, now });
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets).toBe(1);
    vi.setSystemTime(1_000_000 + SESSION_INGEST_PARENT_CACHE_TTL_MS + 1);
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets).toBe(2);
  });

  it('bounds the parent cache with LRU eviction', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const now = () => 1_000;
    const storages = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES + 1 }, () =>
      memoryStorage()
    );
    for (const storage of storages) {
      await recordSessionIngestRuntimeParent(storage, PARENT);
      await sessionIngestRuntimeToken({ env, storage, held, now });
      expect(storage.gets).toBe(1);
    }
    await sessionIngestRuntimeToken({ env, storage: storages[0], held, now });
    expect(storages[0].gets).toBe(2);
    await sessionIngestRuntimeToken({
      env,
      storage: storages[storages.length - 1],
      held,
      now,
    });
    expect(storages[storages.length - 1].gets).toBe(1);
  });

  it('coalesces concurrent parent reads', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const gate = deferred<void>();
    let getCalls = 0;
    const storage = {
      get: async <T>() => {
        getCalls += 1;
        await gate.promise;
        return undefined as T | undefined;
      },
      put: async () => {},
    };
    const calls = Array.from({ length: 4 }, () =>
      sessionIngestRuntimeToken({ env, storage, held: { current: null } })
    );
    await vi.waitFor(() => expect(getCalls).toBe(1));
    gate.resolve();
    expect(await Promise.all(calls)).toEqual([undefined, undefined, undefined, undefined]);
    expect(getCalls).toBe(1);
  });

  it('coalesces concurrent runtime token mints per storage and cache version', async () => {
    const { env, sts } = mintEnv();
    const fetchGate = deferred<Response>();
    const fetch = vi.fn(() => fetchGate.promise);
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 1_000;
    const calls = Array.from({ length: 4 }, () =>
      sessionIngestRuntimeToken({ env, storage, held, now })
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(sts.mints).toBe(1);
    fetchGate.resolve(answer(200, 'runtime-1'));
    expect(await Promise.all(calls)).toEqual(['runtime-1', 'runtime-1', 'runtime-1', 'runtime-1']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sts.mints).toBe(1);
    expect(held.current?.token).toBe('runtime-1');
  });

  it('keeps beforeMint admission isolated for callers sharing a coalesced mint', async () => {
    const { env, sts } = mintEnv();
    const fetchGate = deferred<Response>();
    const fetch = vi.fn(() => fetchGate.promise);
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 1_000;
    const declined = sessionIngestRuntimeToken({
      env,
      storage,
      held,
      now,
      beforeMint: async () => false,
    });
    const admitted = sessionIngestRuntimeToken({ env, storage, held, now });
    const settled = Promise.allSettled([declined, admitted]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    fetchGate.resolve(answer(200, 'runtime-1'));
    const results = await settled;
    expect(results[0].status).toBe('rejected');
    if (results[0].status === 'rejected') {
      expect(results[0].reason).toBeInstanceOf(SessionIngestRuntimeDeniedError);
    }
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'runtime-1' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sts.mints).toBe(1);
  });

  it('refuses to join an in-flight parent read past the flight TTL', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const gate = deferred<void>();
    const rawParent = {
      parent_id: PARENT.parentId,
      root_session_id: PARENT.rootSessionId,
      org_id: PARENT.orgId,
    };
    let gets = 0;
    const storage = {
      get: async <T>() => {
        gets += 1;
        if (gets === 1) await gate.promise;
        return rawParent as T;
      },
      put: async () => {},
    };
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const first = sessionIngestRuntimeToken({ env, storage, held });
    expect(gets).toBe(1);
    clock += SESSION_INGEST_INFLIGHT_TTL_MS + 1;
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBe('cached-runtime');
    expect(gets).toBe(2);
    gate.resolve();
    expect(await first).toBe('cached-runtime');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses to join an in-flight mint past the flight TTL', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { env, sts } = mintEnv();
    const fetchGate = deferred<Response>();
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => fetchGate.promise)
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const first = sessionIngestRuntimeToken({ env, storage, held });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    clock += SESSION_INGEST_INFLIGHT_TTL_MS + 1;
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sts.mints).toBe(1);
    fetchGate.resolve(answer(200, 'runtime-1'));
    expect(await first).toBe('runtime-1');
    expect(held.current?.token).toBe('runtime-2');
  });

  it('prefers evicting inactive entries when the LRU victim has an in-flight read', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const gate = deferred<void>();
    const rawParent = {
      parent_id: PARENT.parentId,
      root_session_id: PARENT.rootSessionId,
      org_id: PARENT.orgId,
    };
    let gets = 0;
    const active = {
      get: async <T>() => {
        gets += 1;
        await gate.promise;
        return rawParent as T;
      },
      put: async () => {},
    };
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const now = () => 1_000;
    const first = sessionIngestRuntimeToken({ env, storage: active, held, now });
    expect(gets).toBe(1);
    const fillers = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES }, () =>
      memoryStorage()
    );
    for (const filler of fillers) {
      await recordSessionIngestRuntimeParent(filler, PARENT);
      await sessionIngestRuntimeToken({ env, storage: filler, held, now });
    }
    const joined = sessionIngestRuntimeToken({ env, storage: active, held, now });
    expect(gets).toBe(1);
    gate.resolve();
    expect(await Promise.all([first, joined])).toEqual(['cached-runtime', 'cached-runtime']);
    expect(gets).toBe(1);
  });

  it('retries a coalesced mint after a retryable failure', async () => {
    const { env } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 1_000;
    const failed = await Promise.allSettled([
      sessionIngestRuntimeToken({ env, storage, held, now }),
      sessionIngestRuntimeToken({ env, storage, held, now }),
    ]);
    expect(failed.every(result => result.status === 'rejected')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not cache a parent read invalidated by a concurrent write', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const gate = deferred<void>();
    const map = new Map<string, unknown>();
    let gets = 0;
    const storage = {
      get: async <T>(key: string) => {
        gets += 1;
        if (gets === 1) {
          await gate.promise;
          return undefined as T | undefined;
        }
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    const held = { current: null as HeldRuntimeToken };
    const staleRead = sessionIngestRuntimeToken({ env, storage, held });
    await vi.waitFor(() => expect(gets).toBe(1));
    await recordSessionIngestRuntimeParent(storage, PARENT);
    gate.resolve();
    expect(await staleRead).toBe('runtime-1');
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBe('runtime-1');
    expect(gets).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not hold a token from a mint invalidated by a concurrent write', async () => {
    const { env } = mintEnv();
    const fetchGate = deferred<Response>();
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => fetchGate.promise)
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 1_000;
    const staleMint = sessionIngestRuntimeToken({ env, storage, held, now });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await recordSessionIngestRuntimeParent(storage, {
      ...PARENT,
      parentId: '1f1e2d3c-4b5a-4968-8776-655443322111',
    });
    fetchGate.resolve(answer(200, 'runtime-1'));
    expect(await staleMint).toBe('runtime-1');
    expect(held.current).toBeNull();
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('runtime-2');
    expect(held.current?.token).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not pin or evict cache entries when invalidating an uncached storage', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const now = () => 1_000;
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const active = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES }, () =>
      memoryStorage()
    );
    for (const storage of active) {
      await recordSessionIngestRuntimeParent(storage, PARENT);
      await sessionIngestRuntimeToken({ env, storage, held, now });
      expect(storage.gets).toBe(1);
    }
    for (let i = 0; i < SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES; i += 1) {
      invalidateSessionIngestRuntimeState(memoryStorage());
    }
    expect(await sessionIngestRuntimeToken({ env, storage: active[0], held, now })).toBe(
      'cached-runtime'
    );
    expect(active[0].gets).toBe(1);
  });

  it('does not serve a raced parent read after cache eviction during a write', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-new'));
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    const putGate = deferred<void>();
    let blockPut = false;
    let gets = 0;
    const storage = {
      get: async <T>(key: string) => {
        gets += 1;
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: unknown) => {
        if (blockPut) await putGate.promise;
        map.set(key, value);
      },
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = {
      current: {
        parentId: PARENT.parentId,
        token: 'cached-runtime',
        renewAt: Number.MAX_SAFE_INTEGER,
      } as HeldRuntimeToken,
    };
    const now = () => 1_000;
    blockPut = true;
    const nextParent = { ...PARENT, parentId: '1f1e2d3c-4b5a-4968-8776-655443322111' };
    const write = recordSessionIngestRuntimeParent(storage, nextParent);
    const fillers = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES }, () =>
      memoryStorage()
    );
    for (const filler of fillers) {
      await recordSessionIngestRuntimeParent(filler, PARENT);
      await sessionIngestRuntimeToken({ env, storage: filler, held, now });
    }
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('cached-runtime');
    putGate.resolve();
    await write;
    const coldHeld = { current: null as HeldRuntimeToken };
    expect(await sessionIngestRuntimeToken({ env, storage, held: coldHeld, now })).toBe(
      'runtime-new'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body).parent_id).toBe(nextParent.parentId);
    expect(gets).toBeGreaterThan(0);
  });

  it('does not clear a newer held token when an older parent read is superseded', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    const gate = deferred<void>();
    let gets = 0;
    const storage = {
      get: async <T>(key: string) => {
        gets += 1;
        if (gets === 1) {
          const stale = map.get(key) as T | undefined;
          await gate.promise;
          return stale;
        }
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 1_000;
    const older = sessionIngestRuntimeToken({ env, storage, held, now });
    await vi.waitFor(() => expect(gets).toBe(1));
    const nextParent = { ...PARENT, parentId: '1f1e2d3c-4b5a-4968-8776-655443322111' };
    await recordSessionIngestRuntimeParent(storage, nextParent);
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('runtime-2');
    expect(held.current?.parentId).toBe(nextParent.parentId);
    gate.resolve();
    expect(await older).toBe('runtime-2');
    expect(held.current?.token).toBe('runtime-2');
    expect(held.current?.parentId).toBe(nextParent.parentId);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(gets).toBe(2);
  });

  it('keeps a new storage coalescing when every cached entry has an in-flight read', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const gate = deferred<void>();
    let newGets = 0;
    const pendingStorage = (onGet: () => void) => ({
      get: async <T>() => {
        onGet();
        await gate.promise;
        return undefined as T | undefined;
      },
      put: async () => {},
    });
    const active = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES }, () =>
      pendingStorage(() => {})
    );
    const calls: Promise<string | undefined>[] = [];
    for (const storage of active) {
      calls.push(sessionIngestRuntimeToken({ env, storage, held: { current: null } }));
    }
    const fresh = pendingStorage(() => {
      newGets += 1;
    });
    const first = sessionIngestRuntimeToken({ env, storage: fresh, held: { current: null } });
    const second = sessionIngestRuntimeToken({ env, storage: fresh, held: { current: null } });
    expect(newGets).toBe(1);
    gate.resolve();
    await Promise.all([...calls, first, second]);
  });

  it('treats stale in-flight reads as evictable when the cache is full', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn());
    const gate = deferred<void>();
    let newGets = 0;
    const pendingStorage = (onGet: () => void) => ({
      get: async <T>() => {
        onGet();
        await gate.promise;
        return undefined as T | undefined;
      },
      put: async () => {},
    });
    const stale = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES }, () =>
      pendingStorage(() => {})
    );
    const calls: Promise<string | undefined>[] = [];
    for (const storage of stale) {
      calls.push(sessionIngestRuntimeToken({ env, storage, held: { current: null } }));
    }
    clock += SESSION_INGEST_INFLIGHT_TTL_MS + 1;
    const fresh = pendingStorage(() => {
      newGets += 1;
    });
    const first = sessionIngestRuntimeToken({ env, storage: fresh, held: { current: null } });
    const second = sessionIngestRuntimeToken({ env, storage: fresh, held: { current: null } });
    expect(newGets).toBe(1);
    gate.resolve();
    await Promise.all([...calls, first, second]);
  });
});
