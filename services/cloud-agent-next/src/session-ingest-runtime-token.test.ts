import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HeldRuntimeToken,
  invalidateSessionIngestRuntimeCache,
  recordSessionIngestRuntimeParent,
  SessionIngestRuntimeDeniedError,
  SESSION_INGEST_RUNTIME_CACHE_MAX_ENTRIES,
  SESSION_INGEST_RUNTIME_CACHE_TTL_MS,
  sessionIngestRuntimeToken,
} from './session-ingest-runtime-token.js';

const PARENT = {
  parentId: '0f1e2d3c-4b5a-4968-8776-655443322110',
  rootSessionId: 'ses_0123456789abcdefghijklmnop',
  orgId: null,
};

const PARENT_B = {
  parentId: 'aa1e2d3c-4b5a-4968-8776-655443322110',
  rootSessionId: 'ses_abcdef0123456789abcdefghij',
  orgId: 'bb1e2d3c-4b5a-4968-8776-655443322110',
};

/**
 * A fetch whose start and answer the test controls: `started` resolves once fetch is invoked, so a
 * test never advances on a guestimate number of microtasks, and `gate` answers the pending request.
 */
function gatedFetch() {
  const started = deferred<void>();
  const gate = deferred<Response>();
  const fetch = vi.fn(async () => {
    started.resolve();
    return gate.promise;
  });
  return { fetch, started: started.promise, gate };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function memoryStorage() {
  const map = new Map<string, unknown>();
  let gets = 0;
  return {
    map,
    gets: () => gets,
    get: async <T>(key: string) => {
      gets += 1;
      return map.get(key) as T | undefined;
    },
    put: async (key: string, value: unknown) => void map.set(key, value),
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

  it('caches absent and present parent lookups with TTL and backward-clock expiry', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockImplementation(async () => answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);

    const absent = memoryStorage();
    const absentHeld = { current: null as HeldRuntimeToken };
    let now = 1_000_000;
    expect(
      await sessionIngestRuntimeToken({ env, storage: absent, held: absentHeld, now: () => now })
    ).toBeUndefined();
    expect(
      await sessionIngestRuntimeToken({ env, storage: absent, held: absentHeld, now: () => now })
    ).toBeUndefined();
    expect(absent.gets()).toBe(1);

    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    await sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(storage.gets()).toBe(1);

    // Synthetic clock moves backwards: the entry is treated as expired.
    now -= 1;
    await sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(storage.gets()).toBe(2);

    now += SESSION_INGEST_RUNTIME_CACHE_TTL_MS;
    await sessionIngestRuntimeToken({ env, storage, held, now: () => now });
    expect(storage.gets()).toBe(3);
  });

  it('bounds cached parent lookups by an LRU size cap', async () => {
    const { env } = mintEnv();
    const storages = Array.from({ length: SESSION_INGEST_RUNTIME_CACHE_MAX_ENTRIES + 1 }, () =>
      memoryStorage()
    );
    for (const storage of storages) {
      await sessionIngestRuntimeToken({
        env,
        storage,
        held: { current: null },
        now: () => 2_000_000,
      });
    }
    const first = storages[0]!;
    expect(first.gets()).toBe(1);
    await sessionIngestRuntimeToken({
      env,
      storage: first,
      held: { current: null },
      now: () => 2_000_000,
    });
    expect(first.gets()).toBe(2);
  });

  it('invalidates cached parent state on writes and explicit resets', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockImplementation(async () => answer(200, 'runtime-1'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 3_000_000;
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets()).toBe(1);

    await recordSessionIngestRuntimeParent(storage, PARENT);
    expect(held.current).not.toBeNull();
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets()).toBe(2);

    const parentNow = storage.map.get('session_ingest_runtime_parent');
    expect(parentNow).toMatchObject({ parent_id: PARENT.parentId });

    await recordSessionIngestRuntimeParent(storage, PARENT_B);
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets()).toBe(3);
    const lastCall = fetch.mock.calls[fetch.mock.calls.length - 1]!;
    const lastBody = JSON.parse(lastCall[1].body);
    expect(lastBody.parent_id).toBe(PARENT_B.parentId);

    invalidateSessionIngestRuntimeCache(storage, held);
    expect(held.current).toBeNull();
    await sessionIngestRuntimeToken({ env, storage, held, now });
    expect(storage.gets()).toBe(4);
  });

  it('coalesces concurrent parent reads and runtime token mints', async () => {
    const { env, sts } = mintEnv();
    const { fetch, started, gate } = gatedFetch();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const getsBefore = storage.gets();
    const held = { current: null as HeldRuntimeToken };
    const now = () => 4_000_000;

    const first = sessionIngestRuntimeToken({ env, storage, held, now });
    const second = sessionIngestRuntimeToken({ env, storage, held, now });
    await started;
    expect(storage.gets()).toBe(getsBefore + 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    gate.resolve(answer(200, 'runtime-shared'));

    expect(await first).toBe('runtime-shared');
    expect(await second).toBe('runtime-shared');
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('runs each beforeMint check and re-checks held before minting', async () => {
    const { env, sts } = mintEnv();
    const { fetch, started, gate } = gatedFetch();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 5_000_000;
    const admission = deferred<boolean>();

    const admitted = sessionIngestRuntimeToken({
      env,
      storage,
      held,
      now,
      beforeMint: async () => true,
    });
    const waiting = sessionIngestRuntimeToken({
      env,
      storage,
      held,
      now,
      beforeMint: () => admission.promise,
    });
    await started;
    gate.resolve(answer(200, 'runtime-held'));
    expect(await admitted).toBe('runtime-held');
    admission.resolve(true);
    expect(await waiting).toBe('runtime-held');
    expect(sts.mints).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('propagates denial to joined callers without caching it and retries fresh', async () => {
    const { env } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(400))
      .mockResolvedValueOnce(answer(200, 'runtime-2'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const heldA = { current: null as HeldRuntimeToken };
    const heldB = { current: null as HeldRuntimeToken };

    const results = await Promise.allSettled([
      sessionIngestRuntimeToken({ env, storage, held: heldA }),
      sessionIngestRuntimeToken({ env, storage, held: heldB }),
    ]);
    expect(results).toEqual([
      { status: 'rejected', reason: expect.any(SessionIngestRuntimeDeniedError) },
      { status: 'rejected', reason: expect.any(SessionIngestRuntimeDeniedError) },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);

    expect(await sessionIngestRuntimeToken({ env, storage, held: heldA })).toBe('runtime-2');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('propagates a retryable outage to joined callers and retries fresh', async () => {
    const { env } = mintEnv();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(200, 'runtime-ok'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const heldA = { current: null as HeldRuntimeToken };
    const heldB = { current: null as HeldRuntimeToken };

    const results = await Promise.allSettled([
      sessionIngestRuntimeToken({ env, storage, held: heldA }),
      sessionIngestRuntimeToken({ env, storage, held: heldB }),
    ]);
    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);

    expect(await sessionIngestRuntimeToken({ env, storage, held: heldA })).toBe('runtime-ok');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps an in-flight mint from populating held state after invalidation', async () => {
    const { env } = mintEnv();
    const started = deferred<void>();
    const gate = deferred<Response>();
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        started.resolve();
        return gate.promise;
      })
      .mockResolvedValueOnce(answer(200, 'runtime-fresh'));
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    const now = () => 6_000_000;

    const minting = sessionIngestRuntimeToken({ env, storage, held, now });
    await started.promise;
    expect(fetch).toHaveBeenCalledTimes(1);
    invalidateSessionIngestRuntimeCache(storage, held);
    gate.resolve(answer(200, 'runtime-stale'));
    expect(await minting).toBe('runtime-stale');
    expect(held.current).toBeNull();

    expect(await sessionIngestRuntimeToken({ env, storage, held, now })).toBe('runtime-fresh');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(held.current).toMatchObject({ token: 'runtime-fresh' });
  });

  it('retries an in-flight parent read when invalidated before it resolves', async () => {
    const { env } = mintEnv();
    const fetch = vi.fn().mockImplementation(async () => answer(200, 'runtime-b'));
    vi.stubGlobal('fetch', fetch);
    const map = new Map<string, unknown>();
    const gate = deferred<void>();
    const readStarted = deferred<void>();
    const staleParent = {
      parent_id: PARENT.parentId,
      root_session_id: PARENT.rootSessionId,
      org_id: PARENT.orgId,
    };
    let gets = 0;
    const storage = {
      get: async <T>(key: string) => {
        gets += 1;
        if (gets === 1) {
          readStarted.resolve();
          await gate.promise;
          return staleParent as T;
        }
        return map.get(key) as T | undefined;
      },
      put: async (key: string, value: unknown) => void map.set(key, value),
    };
    await recordSessionIngestRuntimeParent(storage, PARENT);
    gets = 0;
    map.set('session_ingest_runtime_parent', {
      parent_id: PARENT_B.parentId,
      root_session_id: PARENT_B.rootSessionId,
      org_id: PARENT_B.orgId,
    });
    const held = { current: null as HeldRuntimeToken };

    const reading = sessionIngestRuntimeToken({ env, storage, held, now: () => 7_000_000 });
    await readStarted.promise;
    invalidateSessionIngestRuntimeCache(storage);
    gate.resolve();
    expect(await reading).toBe('runtime-b');
    expect(gets).toBe(2);
    const body = JSON.parse(fetch.mock.calls[0]![1].body);
    expect(body.parent_id).toBe(PARENT_B.parentId);

    await sessionIngestRuntimeToken({ env, storage, held, now: () => 7_000_000 });
    expect(gets).toBe(2);
  });

  it('does not mint when beforeMint declines', async () => {
    const { env, sts } = mintEnv();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const storage = memoryStorage();
    await recordSessionIngestRuntimeParent(storage, PARENT);
    const held = { current: null as HeldRuntimeToken };
    await expect(
      sessionIngestRuntimeToken({ env, storage, held, beforeMint: async () => false })
    ).rejects.toBeInstanceOf(SessionIngestRuntimeDeniedError);
    expect(fetch).not.toHaveBeenCalled();
    expect(sts.mints).toBe(0);
  });
});
