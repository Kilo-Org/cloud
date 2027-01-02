import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCEPTED_HANDLES_CACHE_MAX_ENTRIES,
  ACCEPTED_HANDLES_CACHE_TTL_MS,
  CANONICAL_HANDLES_KEY,
  addAcceptedHandleSync,
  invalidateAcceptedHandlesCache,
  listAcceptedHandlesForScopeIncludingExpired,
  loadAcceptedHandles,
  lookupAcceptedHandle,
  readCanonicalHandle,
  retireAcceptedHandlesSync,
  setCanonicalHandleSync,
  validCanonicalHandlePointer,
  type AcceptedHandleFence,
  type AcceptedHandleStorage,
  type AcceptedRuntimeProxyHandle,
  type CanonicalHandlePointer,
  type SyncAcceptedHandleStorage,
} from './accepted-handles.js';

const KEY = 'runtime_proxy_accepted_handles';

const FENCE: AcceptedHandleFence = {
  plane: 'control',
  allocationId: 'allocation-1',
  providerInstanceId: 'provider-1',
  connectionId: 'connection-1',
  wrapperInstanceId: 'wrapper-1',
};

function handleString(name: string): string {
  return `handle-${name}`;
}

function handleDigest(name: string): string {
  return createHash('sha256').update(handleString(name)).digest('hex');
}

function handle(name: string, overrides: Partial<AcceptedRuntimeProxyHandle> = {}) {
  return {
    handleDigest: handleDigest(name),
    handle: handleString(name),
    issuerSessionId: 'issuer-1',
    scopeId: 'scope-1',
    exp: 100_000,
    fence: FENCE,
    ...overrides,
  } satisfies AcceptedRuntimeProxyHandle;
}

function fixture(initial: Record<string, unknown> = {}) {
  const kvStore = new Map<string, unknown>(Object.entries(initial));
  let getCount = 0;
  let putCount = 0;
  let deleteCount = 0;
  const kv = {
    get<T>(key: string): T | undefined {
      return kvStore.get(key) as T | undefined;
    },
    put(key: string, value: unknown): void {
      putCount += 1;
      kvStore.set(key, value);
    },
    delete(key: string): boolean {
      deleteCount += 1;
      return kvStore.delete(key);
    },
    list(): Iterable<[string, unknown]> {
      return kvStore.entries();
    },
  };
  const asyncStorage = {
    kv,
    get: async <T>(key: string) => {
      getCount += 1;
      return kvStore.get(key) as T | undefined;
    },
    put: async (key: string, value: unknown) => kv.put(key, value),
    delete: async (key: string) => kv.delete(key),
  };
  return {
    kv,
    asyncStorage: asyncStorage as AcceptedHandleStorage,
    kvStore,
    gets: () => getCount,
    puts: () => putCount,
    deletes: () => deleteCount,
    resetCounts() {
      getCount = 0;
      putCount = 0;
      deleteCount = 0;
    },
  };
}

async function lookup(fixtureValue: ReturnType<typeof fixture>, name: string) {
  return lookupAcceptedHandle(fixtureValue.asyncStorage, handleString(name), FENCE, 50_000);
}

describe('accepted-handles cache', () => {
  it('reuses the cached store across async lookups and sync writes share its identity', async () => {
    const state = fixture();
    addAcceptedHandleSync(state.kv, 'scope-1', handle('a'));
    state.resetCounts();

    expect(await lookup(state, 'a')).toBeDefined();
    expect(await lookup(state, 'a')).toBeDefined();
    expect(state.gets()).toBe(1);

    addAcceptedHandleSync(state.kv, 'scope-1', handle('b'));
    expect(await lookup(state, 'b')).toBeDefined();
    expect(state.gets()).toBe(2);
  });

  it('expires cached entries after the TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const state = fixture();
      addAcceptedHandleSync(state.kv, 'scope-1', handle('a'));
      state.resetCounts();

      await lookup(state, 'a');
      expect(state.gets()).toBe(1);

      now.mockReturnValue(10_000 + ACCEPTED_HANDLES_CACHE_TTL_MS - 1);
      await lookup(state, 'a');
      expect(state.gets()).toBe(1);

      now.mockReturnValue(10_000 + ACCEPTED_HANDLES_CACHE_TTL_MS);
      await lookup(state, 'a');
      expect(state.gets()).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('bounds cached storages and evicts the least recently used', async () => {
    const states = Array.from({ length: ACCEPTED_HANDLES_CACHE_MAX_ENTRIES + 1 }, () => fixture());
    for (const state of states) {
      await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE);
    }
    expect(states[0].gets()).toBe(1);

    await listAcceptedHandlesForScopeIncludingExpired(states[0].asyncStorage, 'scope-1', FENCE);
    expect(states[0].gets()).toBe(2);

    await listAcceptedHandlesForScopeIncludingExpired(
      states.at(-1)!.asyncStorage,
      'scope-1',
      FENCE
    );
    expect(states.at(-1)!.gets()).toBe(1);
  });

  it('invalidates cached state on add, retire, and explicit invalidation', async () => {
    const state = fixture();
    addAcceptedHandleSync(state.kv, 'scope-1', handle('a'));
    await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE);
    state.resetCounts();

    addAcceptedHandleSync(state.kv, 'scope-1', handle('b'));
    const afterAdd = await listAcceptedHandlesForScopeIncludingExpired(
      state.asyncStorage,
      'scope-1',
      FENCE
    );
    expect(afterAdd.map(entry => entry.handleDigest)).toEqual(
      expect.arrayContaining([handleDigest('a'), handleDigest('b')])
    );
    expect(state.gets()).toBe(1);

    retireAcceptedHandlesSync(state.kv, 'scope-1');
    expect(
      await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE)
    ).toEqual([]);
    expect(state.gets()).toBe(2);

    await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE);
    invalidateAcceptedHandlesCache(state.kv);
    await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE);
    expect(state.gets()).toBe(3);
  });

  it('does not cache malformed payloads and replaces them on write', async () => {
    const state = fixture({ [KEY]: { 'scope-1': 'malformed' } });

    expect(
      await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE)
    ).toEqual([]);
    expect(
      await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE)
    ).toEqual([]);
    expect(state.gets()).toBe(2);

    addAcceptedHandleSync(state.kv, 'scope-1', handle('a'));
    expect(
      (await listAcceptedHandlesForScopeIncludingExpired(state.asyncStorage, 'scope-1', FENCE)).map(
        entry => entry.handleDigest
      )
    ).toEqual([handleDigest('a')]);
  });

  it('prevents an in-flight read started before invalidation from caching stale data', async () => {
    const kvStore = new Map<string, unknown>();
    let getCount = 0;
    const kv: SyncAcceptedHandleStorage = {
      get<T>(key: string): T | undefined {
        return kvStore.get(key) as T | undefined;
      },
      put(key: string, value: unknown): void {
        kvStore.set(key, value);
      },
      delete(key: string): boolean {
        return kvStore.delete(key);
      },
      list(): Iterable<[string, unknown]> {
        return kvStore.entries();
      },
    };
    let resolvePending: ((value: unknown) => void) | undefined;
    let pendingStarted: (() => void) | undefined;
    let intercepted = false;
    const started = new Promise<void>(resolve => {
      pendingStarted = resolve;
    });
    const pendingRead = new Promise<unknown>(resolve => {
      resolvePending = resolve;
    });
    const asyncStorage: AcceptedHandleStorage = {
      kv,
      get: async <T>(key: string) => {
        getCount += 1;
        if (key === KEY && !intercepted) {
          intercepted = true;
          pendingStarted?.();
          return (await pendingRead) as T | undefined;
        }
        return kv.get<T>(key);
      },
      put: async (key: string, value: unknown) => kv.put(key, value),
      delete: async (key: string) => kv.delete(key),
    } as AcceptedHandleStorage;

    const staleRead = listAcceptedHandlesForScopeIncludingExpired(asyncStorage, 'scope-1', FENCE);
    await started;
    addAcceptedHandleSync(kv, 'scope-1', handle('a'));
    resolvePending?.(undefined);
    expect(await staleRead).toEqual([]);

    const fresh = await listAcceptedHandlesForScopeIncludingExpired(asyncStorage, 'scope-1', FENCE);
    expect(fresh.map(entry => entry.handleDigest)).toEqual([handleDigest('a')]);
    expect(getCount).toBeGreaterThanOrEqual(2);
  });

  it('round-trips a stored connection ordinal and rejects identifiers beyond UTS bounds', async () => {
    const state = fixture();
    const fence: AcceptedHandleFence = { ...FENCE, connectionOrdinal: 3 };
    expect(addAcceptedHandleSync(state.kv, 'scope-1', handle('a', { fence }), 50_000)).toBe(
      'added'
    );
    const stored = await listAcceptedHandlesForScopeIncludingExpired(
      state.asyncStorage,
      'scope-1',
      fence
    );
    expect(stored[0]?.fence).toEqual(fence);

    const overlong = fixture({
      [KEY]: {
        'scope-1': [handle('b', { fence: { ...FENCE, connectionId: 'x'.repeat(257) } })],
      },
    });
    expect(
      await listAcceptedHandlesForScopeIncludingExpired(overlong.asyncStorage, 'scope-1', FENCE)
    ).toEqual([]);
  });

  it('loads and validates the store once per turn and reuses the snapshot for reads and sync adds', async () => {
    const state = fixture({ [KEY]: { 'scope-1': 'malformed' } });
    const view = await loadAcceptedHandles(state.asyncStorage);
    expect(state.gets()).toBe(1);

    expect(view.listForScope('scope-1', FENCE, 50_000)).toEqual([]);
    expect(view.listForScopeIncludingExpired('scope-1', FENCE)).toEqual([]);
    expect(view.hasForScope('scope-1', FENCE)).toBe(false);
    expect(await view.lookup(handleString('a'), FENCE, 50_000)).toBeUndefined();
    expect(state.gets()).toBe(1);

    expect(view.addSync(state.kv, 'scope-1', handle('a'), 50_000)).toBe('added');
    expect(state.gets()).toBe(1);
    expect(state.puts()).toBe(1);
    expect(await view.lookup(handleString('a'), FENCE, 50_000)).toMatchObject({
      scopeGrantId: 'scope-1',
    });
  });
});

describe('canonical handle pointer', () => {
  const pointer = (
    name: string,
    overrides: Partial<CanonicalHandlePointer> = {}
  ): CanonicalHandlePointer => ({
    handle: handleString(name),
    handleDigest: handleDigest(name),
    exp: 100_000,
    fence: FENCE,
    ...overrides,
  });

  it('persists, caches, and invalidates the per-scope canonical pointer', async () => {
    const state = fixture();
    setCanonicalHandleSync(state.kv, 'scope-1', pointer('a'));
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toEqual(pointer('a'));
    expect(state.kvStore.get(CANONICAL_HANDLES_KEY)).toEqual({ 'scope-1': pointer('a') });

    setCanonicalHandleSync(state.kv, 'scope-1', pointer('b'));
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toEqual(pointer('b'));
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-2')).toBeNull();
  });

  it('requires matching fence, future expiry, and presence in accepted handles', () => {
    const entry = handle('a');
    const candidate = pointer('a');
    expect(validCanonicalHandlePointer(candidate, FENCE, [entry], 50_000)).toEqual(candidate);
    expect(
      validCanonicalHandlePointer(
        candidate,
        { ...FENCE, wrapperInstanceId: 'wrapper-2' },
        [entry],
        50_000
      )
    ).toBeNull();
    expect(validCanonicalHandlePointer(candidate, FENCE, [entry], 100_000)).toBeNull();
    expect(validCanonicalHandlePointer(candidate, FENCE, [handle('b')], 50_000)).toBeNull();
    expect(validCanonicalHandlePointer(null, FENCE, [entry], 50_000)).toBeNull();
  });

  it('retires canonical pointers synchronously with accepted handles', async () => {
    const state = fixture();
    addAcceptedHandleSync(state.kv, 'scope-1', handle('a'), 50_000);
    addAcceptedHandleSync(state.kv, 'scope-2', handle('b', { scopeId: 'scope-2' }), 50_000);
    setCanonicalHandleSync(state.kv, 'scope-1', pointer('a'));
    setCanonicalHandleSync(state.kv, 'scope-2', pointer('b'));
    await readCanonicalHandle(state.asyncStorage, 'scope-1');

    retireAcceptedHandlesSync(state.kv, 'scope-1');
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toBeNull();
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-2')).toEqual(pointer('b'));

    retireAcceptedHandlesSync(state.kv);
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-2')).toBeNull();
    expect(state.kvStore.has(KEY)).toBe(false);
    expect(state.kvStore.has(CANONICAL_HANDLES_KEY)).toBe(false);
  });

  it('replaces a malformed canonical store on write and removes it on retirement', async () => {
    const state = fixture({ [CANONICAL_HANDLES_KEY]: { 'scope-1': 'malformed' } });
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toBeNull();

    setCanonicalHandleSync(state.kv, 'scope-1', pointer('a'));
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toEqual(pointer('a'));

    state.kvStore.set(CANONICAL_HANDLES_KEY, { 'scope-1': 'malformed' });
    invalidateAcceptedHandlesCache(state.kv);
    retireAcceptedHandlesSync(state.kv, 'scope-1');
    expect(await readCanonicalHandle(state.asyncStorage, 'scope-1')).toBeNull();
    expect(state.kvStore.has(CANONICAL_HANDLES_KEY)).toBe(false);
  });
});

describe('addAcceptedHandleSync full rejections', () => {
  it('skips store.put when pruning and filtering leave the full entry list unchanged', () => {
    const state = fixture();
    for (const digit of ['a', 'b', 'c', 'd']) {
      expect(addAcceptedHandleSync(state.kv, 'scope-1', handle(digit), 50_000)).toBe('added');
    }
    state.resetCounts();

    expect(addAcceptedHandleSync(state.kv, 'scope-1', handle('e'), 50_000)).toBe('full');
    expect(state.puts()).toBe(0);
    expect(state.deletes()).toBe(0);
  });

  it('persists and invalidates when pruning removed entries before rejecting as full', () => {
    const state = fixture({
      [KEY]: {
        'scope-1': [
          handle('a', { exp: 100_000 }),
          handle('b', { exp: 100_000 }),
          handle('c', { exp: 100_000 }),
          handle('d', { exp: 100_000 }),
          handle('e', { exp: 40_000 }),
        ],
      },
    });

    expect(addAcceptedHandleSync(state.kv, 'scope-1', handle('f'), 50_000)).toBe('full');
    expect(state.puts()).toBe(1);
    const stored = state.kvStore.get(KEY) as Record<string, AcceptedRuntimeProxyHandle[]>;
    expect(stored['scope-1'].map(entry => entry.handleDigest)).toEqual([
      handleDigest('a'),
      handleDigest('b'),
      handleDigest('c'),
      handleDigest('d'),
    ]);
  });
});
