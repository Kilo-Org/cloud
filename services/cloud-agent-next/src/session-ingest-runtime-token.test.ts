import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionIngestRuntimeState,
  type HeldRuntimeToken,
  recordSessionIngestRuntimeParent,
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
  let reads = 0;
  return {
    get: async <T>(key: string) => {
      reads += 1;
      return map.get(key) as T | undefined;
    },
    put: async (key: string, value: unknown) => void map.set(key, value),
    clear: () => map.clear(),
    getReads: () => reads,
  };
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

afterEach(() => vi.unstubAllGlobals());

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
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(400));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toBeInstanceOf(
      SessionIngestRuntimeDeniedError
    );
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(
      sessionIngestRuntimeToken({ env, storage, held, beforeMint: async () => false })
    ).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-byte UTS answer chunk', async () => {
    const { env } = mintEnv();
    const body = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue('not bytes');
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: true, body }));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toThrow(
      'Expected a byte stream'
    );
  });

  it('throws on a UTS outage so the caller retries instead of using another token', async () => {
    const { env } = mintEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(503)));
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(sessionIngestRuntimeToken({ env, storage, held })).rejects.toThrow('503');
  });

  it('caches an absent parent and expires it after the TTL', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    const held = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(storage.getReads()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    now += SESSION_INGEST_PARENT_CACHE_TTL_MS;
    expect(await read()).toBeUndefined();
    expect(storage.getReads()).toBe(2);
  });

  it('caches a resolved parent and refreshes it after the TTL', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(await read()).toBe('runtime-1');
    expect(await read()).toBe('runtime-1');
    expect(storage.getReads()).toBe(1);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += SESSION_INGEST_PARENT_CACHE_TTL_MS;
    expect(await read()).toBe('runtime-1');
    expect(storage.getReads()).toBe(2);
  });

  it('prunes an expired cached parent on one storage when another storage is accessed', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const first = memoryStorage();
    const second = memoryStorage();
    await recordSessionIngestRuntimeParent(first, PARENT);
    await recordSessionIngestRuntimeParent(second, PARENT);
    const held: { current: HeldRuntimeToken } = {
      current: {
        parentId: PARENT.parentId,
        token: 'warm',
        renewAt: Number.MAX_SAFE_INTEGER,
      },
    };
    let now = 1_000_000;
    const read = (storage: ReturnType<typeof memoryStorage>) =>
      sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(await read(first)).toBe('warm');
    expect(first.getReads()).toBe(1);
    now += SESSION_INGEST_PARENT_CACHE_TTL_MS;
    expect(await read(second)).toBe('warm');
    expect(second.getReads()).toBe(1);
    // Step back before the first entry's expiry: the second access pruned it.
    now -= SESSION_INGEST_PARENT_CACHE_TTL_MS - 1;
    expect(await read(first)).toBe('warm');
    expect(first.getReads()).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('invalidates the parent cache on writes and discards stale in-flight reads', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(200, 'runtime-old'))
      .mockResolvedValueOnce(answer(200, 'runtime-new'));
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    let reads = 0;
    let releaseFirstRead: () => void = () => undefined;
    const firstReadGate = new Promise<void>(resolve => {
      releaseFirstRead = resolve;
    });
    const storage = {
      get: async <T>(key: string) => {
        reads += 1;
        const value = map.get(key);
        if (reads === 1) await firstReadGate;
        return value as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const read = () => sessionIngestRuntimeToken({ env, storage, held });
    const stale = read();
    const parent2 = {
      ...PARENT,
      parentId: '11111111-2222-4333-8444-555555555555',
      rootSessionId: 'ses_22222222222222222222222222',
    };
    await recordSessionIngestRuntimeParent(storage, parent2);
    releaseFirstRead();
    expect(await stale).toBe('runtime-old');
    expect(await read()).toBe('runtime-new');
    expect(reads).toBe(2);
    expect(sts.mints).toBe(1);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[1]).toEqual({
      parent_id: parent2.parentId,
      root_session_id: parent2.rootSessionId,
      org_id: null,
    });
  });

  it('coalesces concurrent cold parent reads and token mints', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const read = () => sessionIngestRuntimeToken({ env, storage, held });
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toBe('runtime-1');
    expect(second).toBe('runtime-1');
    expect(storage.getReads()).toBe(1);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent token mints for a warm parent', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held: { current: HeldRuntimeToken } = {
      current: {
        parentId: PARENT.parentId,
        token: 'warm',
        renewAt: 2_000_000,
      },
    };
    const now = () => 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now });
    expect(await read()).toBe('warm');
    expect(storage.getReads()).toBe(1);
    expect(sts.mints).toBe(0);
    held.current = null;
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toBe('runtime-1');
    expect(second).toBe('runtime-1');
    expect(storage.getReads()).toBe(1);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('runs every caller beforeMint admission before joining a mint', async () => {
    const { env, sts } = mintEnv();
    let releaseFetch: () => void = () => undefined;
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    let signalFetch: () => void = () => undefined;
    const fetchStarted = new Promise<void>(resolve => {
      signalFetch = resolve;
    });
    const fetch = vi.fn(async () => {
      signalFetch();
      await fetchGate;
      return answer(200, 'runtime-1');
    });
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held: { current: HeldRuntimeToken } = {
      current: {
        parentId: PARENT.parentId,
        token: 'warm',
        renewAt: 2_000_000,
      },
    };
    const now = () => 1_000_000;
    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('warm');
    expect(storage.getReads()).toBe(1);
    held.current = null;
    const admitted = sessionIngestRuntimeToken({ env, storage, held, now });
    await fetchStarted;
    const declined = sessionIngestRuntimeToken({
      env,
      storage,
      held,
      now,
      beforeMint: async () => false,
    });
    await Promise.resolve();
    releaseFetch();
    await expect(declined).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
    await expect(admitted).resolves.toBe('runtime-1');
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed or denied mint and clears the in-flight slot', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(400))
      .mockResolvedValueOnce(answer(200, 'runtime-final'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const read = () => sessionIngestRuntimeToken({ env, storage, held });
    await expect(read()).rejects.toThrow('503');
    await expect(read()).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
    expect(await read()).toBe('runtime-final');
    expect(storage.getReads()).toBe(1);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('bounds the parent cache with eviction', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const held: { current: HeldRuntimeToken } = {
      current: {
        parentId: PARENT.parentId,
        token: 'warm',
        renewAt: Number.MAX_SAFE_INTEGER,
      },
    };
    const storages = Array.from({ length: SESSION_INGEST_PARENT_CACHE_MAX_ENTRIES + 1 }, () =>
      memoryStorage()
    );
    for (const storage of storages) {
      await recordSessionIngestRuntimeParent(storage, PARENT);
      expect(await sessionIngestRuntimeToken({ env, storage, held })).toBe('warm');
    }
    const first = storages[0]!;
    expect(first.getReads()).toBe(1);
    expect(await sessionIngestRuntimeToken({ env, storage: first, held })).toBe('warm');
    expect(first.getReads()).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('drops cached parent state and held tokens on storage reset', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockResolvedValue(answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const read = () => sessionIngestRuntimeToken({ env, storage, held });
    expect(await read()).toBe('runtime-1');
    expect(held.current?.token).toBe('runtime-1');

    storage.clear();
    clearSessionIngestRuntimeState(storage, held);

    expect(held.current).toBeNull();
    expect(await read()).toBeUndefined();
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not restore the held token when a mint settles after a storage reset', async () => {
    const { env } = mintEnv();
    let releaseFetch: () => void = () => undefined;
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    let signalFetch: () => void = () => undefined;
    const fetchStarted = new Promise<void>(resolve => {
      signalFetch = resolve;
    });
    const fetch = vi.fn(async () => {
      signalFetch();
      await fetchGate;
      return answer(200, 'runtime-1');
    });
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const pending = sessionIngestRuntimeToken({ env, storage, held });
    await fetchStarted;
    storage.clear();
    clearSessionIngestRuntimeState(storage, held);
    releaseFetch();
    expect(await pending).toBe('runtime-1');
    expect(held.current).toBeNull();
    expect(await sessionIngestRuntimeToken({ env, storage, held })).toBeUndefined();
  });

  it('does not mint when storage resets while the parent read is in flight', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    let reads = 0;
    let releaseRead: () => void = () => undefined;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    let signalRead: () => void = () => undefined;
    const readStarted = new Promise<void>(resolve => {
      signalRead = resolve;
    });
    const storage = {
      get: async <T>(key: string) => {
        reads += 1;
        const value = map.get(key);
        if (reads === 1) {
          signalRead();
          await readGate;
        }
        return value as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const pending = sessionIngestRuntimeToken({ env, storage, held });
    await readStarted;
    map.clear();
    clearSessionIngestRuntimeState(storage, held);
    releaseRead();
    expect(await pending).toBeUndefined();
    expect(held.current).toBeNull();
    expect(sts.mints).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not mint when storage resets while beforeMint is in flight', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    let releaseAdmission: () => void = () => undefined;
    const admissionGate = new Promise<void>(resolve => {
      releaseAdmission = resolve;
    });
    let signalAdmission: () => void = () => undefined;
    const admissionStarted = new Promise<void>(resolve => {
      signalAdmission = resolve;
    });
    let admissions = 0;
    const pending = sessionIngestRuntimeToken({
      env,
      storage,
      held,
      beforeMint: async () => {
        admissions += 1;
        signalAdmission();
        await admissionGate;
        return true;
      },
    });
    await admissionStarted;
    storage.clear();
    clearSessionIngestRuntimeState(storage, held);
    releaseAdmission();
    expect(await pending).toBeUndefined();
    expect(admissions).toBe(1);
    expect(held.current).toBeNull();
    expect(sts.mints).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('prunes an expired parent cache entry before refreshing it', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn().mockImplementation(async () => answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    let reads = 0;
    let failRead = false;
    const storage = {
      get: async <T>(key: string) => {
        reads += 1;
        if (failRead) throw new Error('storage unavailable');
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
      clear: () => map.clear(),
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    const read = () => sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(await read()).toBe('runtime-1');
    now += SESSION_INGEST_PARENT_CACHE_TTL_MS;
    held.current = null;
    failRead = true;
    await expect(read()).rejects.toThrow('storage unavailable');
    failRead = false;
    // Step back before the old entry's expiry: the failed refresh must have dropped it.
    now -= 1;
    expect(await read()).toBe('runtime-1');
    expect(reads).toBe(3);
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
