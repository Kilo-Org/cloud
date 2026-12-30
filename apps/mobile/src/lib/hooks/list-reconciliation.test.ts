import { CancelledError, hashKey, type QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { isListReconciling, markListNeedsReconcile, reconcileList } from './list-reconciliation';

type QueryCacheEvent = {
  type: 'updated' | 'removed';
  query: { queryKey: readonly unknown[]; queryHash: string };
  action?: { type: string; manual?: boolean; error?: unknown };
};

function createFakeCache() {
  const listeners = new Set<(event: QueryCacheEvent) => void>();
  const queryCache = {
    subscribe: (listener: (event: QueryCacheEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const emitEvent = (event: QueryCacheEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const emit = (
    actionType: string,
    queryKey: readonly unknown[] = ['keys'],
    extra: { manual?: boolean; error?: unknown } = {}
  ) => {
    emitEvent({
      type: 'updated',
      query: { queryKey, queryHash: hashKey(queryKey) },
      action: { type: actionType, ...extra },
    });
  };
  return {
    queryCache,
    emit,
    emitEvent,
    listenerCount: () => listeners.size,
  };
}

function createFakeClient(cache: ReturnType<typeof createFakeCache> = createFakeCache()) {
  const invalidateQueries = vi.fn().mockResolvedValue(undefined);
  const cancelQueries = vi.fn().mockResolvedValue(undefined);
  const getQueryState = vi.fn();
  const client = {
    invalidateQueries,
    cancelQueries,
    getQueryState,
    getQueryCache: () => cache.queryCache,
  } as unknown as QueryClient;
  return {
    client,
    invalidateQueries,
    cancelQueries,
    getQueryState,
    emit: cache.emit,
    emitEvent: cache.emitEvent,
    listenerCount: cache.listenerCount,
  };
}

const RECONCILIATION_TTL_MS = 30 * 60_000;
const MAX_RECONCILIATIONS_PER_CLIENT = 64;

afterEach(() => {
  setSignOutActive(false);
  vi.useRealTimers();
});

describe('list-reconciliation', () => {
  it('stays reconciling until a query fetch settles, not when invalidation resolves', async () => {
    const { client, emit, invalidateQueries, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    await Promise.resolve();

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey });
    expect(isListReconciling(client, hash)).toBe(true);

    emit('invalidate');
    emit('fetch');
    expect(isListReconciling(client, hash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('success');
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('keeps reconciling when invalidation is cancelled or rejected', async () => {
    const { client, emit, invalidateQueries, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    invalidateQueries.mockRejectedValueOnce(new Error('cancelled'));

    reconcileList(client, hash, queryKey);
    await Promise.resolve();
    await Promise.resolve();

    expect(isListReconciling(client, hash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('fetch');
    emit('error');
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('ignores manual cache writes, cancelled reads, and reads started before subscribing', () => {
    const { client, emit, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    // A fetch that started before this reconciliation is not proof of a new read.
    emit('success', queryKey);
    emit('error', queryKey, { error: new Error('pre-existing failure') });
    expect(isListReconciling(client, hash)).toBe(true);

    emit('fetch');
    emit('success', queryKey, { manual: true });
    emit('error', queryKey, { error: new CancelledError() });
    expect(isListReconciling(client, hash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('ignores query cache events for other list keys', () => {
    const { client, emit } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    emit('fetch', ['other']);
    emit('success', ['other']);
    expect(isListReconciling(client, hash)).toBe(true);

    emit('fetch', queryKey);
    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('drops the mark and listener when the auth epoch changes', () => {
    const { client, emit, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    bumpAuthEpoch();
    // Emit before any isListReconciling call so the listener's own epoch check runs.
    emit('fetch');
    expect(listenerCount()).toBe(0);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('treats a marked list as not reconciling during sign-out', () => {
    const { client } = createFakeClient();
    const hash = hashKey(['keys']);

    markListNeedsReconcile(client, hash);
    setSignOutActive(true);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('keeps the barrier when its TTL expires and re-invalidates the list', () => {
    vi.useFakeTimers();
    const { client, emit, invalidateQueries, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(RECONCILIATION_TTL_MS + 1);
    expect(isListReconciling(client, hash)).toBe(true);
    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(listenerCount()).toBe(1);

    emit('fetch', queryKey);
    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('retains a marked barrier without a query key past its TTL', () => {
    vi.useFakeTimers();
    const { client, invalidateQueries } = createFakeClient();
    const hash = hashKey(['keys']);

    markListNeedsReconcile(client, hash);
    vi.advanceTimersByTime(RECONCILIATION_TTL_MS + 1);

    expect(isListReconciling(client, hash)).toBe(true);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('refuses a new mark at capacity instead of evicting an unresolved barrier', () => {
    const { client, emit, listenerCount } = createFakeClient();
    const oldestKey = ['oldest'];
    const oldestHash = hashKey(oldestKey);
    reconcileList(client, oldestHash, oldestKey);

    for (let index = 0; index < MAX_RECONCILIATIONS_PER_CLIENT - 1; index += 1) {
      markListNeedsReconcile(client, hashKey([`list-${index}`]));
    }
    const overflowHash = hashKey(['overflow']);
    markListNeedsReconcile(client, overflowHash);

    expect(isListReconciling(client, oldestHash)).toBe(true);
    expect(listenerCount()).toBe(1);
    expect(isListReconciling(client, overflowHash)).toBe(false);

    emit('fetch', oldestKey);
    emit('success', oldestKey);
    expect(isListReconciling(client, oldestHash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('drops barriers from a previous auth epoch before refreshing or checking capacity', () => {
    vi.useFakeTimers();
    const { client, invalidateQueries, listenerCount } = createFakeClient();
    const oldKey = ['old'];
    const oldHash = hashKey(oldKey);
    reconcileList(client, oldHash, oldKey);
    for (let index = 0; index < MAX_RECONCILIATIONS_PER_CLIENT - 1; index += 1) {
      markListNeedsReconcile(client, hashKey([`old-list-${index}`]));
    }
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    vi.advanceTimersByTime(RECONCILIATION_TTL_MS + 1);
    const newKey = ['new'];
    const newHash = hashKey(newKey);
    reconcileList(client, newHash, newKey);

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenLastCalledWith({ queryKey: newKey });
    expect(isListReconciling(client, newHash)).toBe(true);
    expect(isListReconciling(client, oldHash)).toBe(false);
    expect(listenerCount()).toBe(1);
  });

  it('starts a fresh observed fetch when a reconcile replaces an expired in-flight read', () => {
    vi.useFakeTimers();
    const { client, invalidateQueries, cancelQueries, getQueryState, emit } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    let inFlight = false;
    getQueryState.mockImplementation(() => ({
      fetchStatus: inFlight ? 'fetching' : 'idle',
    }));
    invalidateQueries.mockImplementation(() => {
      if (!inFlight) {
        inFlight = true;
        emit('fetch', queryKey);
      }
      return Promise.resolve();
    });
    cancelQueries.mockImplementation(() => {
      inFlight = false;
      return Promise.resolve();
    });

    reconcileList(client, hash, queryKey);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(inFlight).toBe(true);

    vi.advanceTimersByTime(RECONCILIATION_TTL_MS + 1);
    reconcileList(client, hash, queryKey);

    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('does not re-invalidate an expired barrier while sign-out is active', () => {
    vi.useFakeTimers();
    const { client, invalidateQueries } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    reconcileList(client, hash, queryKey);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    setSignOutActive(true);
    vi.advanceTimersByTime(RECONCILIATION_TTL_MS + 1);
    expect(isListReconciling(client, hash)).toBe(false);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it('shares one dispatcher across barriers and routes without reading query keys', () => {
    const { client, emit, emitEvent, listenerCount } = createFakeClient();
    const firstKey = ['keys', 'first'];
    const secondKey = ['keys', 'second'];
    const firstHash = hashKey(firstKey);
    const secondHash = hashKey(secondKey);
    reconcileList(client, firstHash, firstKey);
    reconcileList(client, secondHash, secondKey);
    expect(listenerCount()).toBe(1);

    let queryKeyReads = 0;
    emitEvent({
      type: 'updated',
      query: {
        get queryKey() {
          queryKeyReads += 1;
          return ['unrelated'];
        },
        queryHash: hashKey(['unrelated']),
      },
      action: { type: 'invalidate' },
    });
    expect(queryKeyReads).toBe(0);
    expect(isListReconciling(client, firstHash)).toBe(true);
    expect(isListReconciling(client, secondHash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('fetch', firstKey);
    emit('success', firstKey);
    expect(isListReconciling(client, firstHash)).toBe(false);
    expect(isListReconciling(client, secondHash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('fetch', secondKey);
    emit('success', secondKey);
    expect(isListReconciling(client, secondHash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('notifies matching active barriers across clients sharing a cache', () => {
    const cache = createFakeCache();
    const first = createFakeClient(cache);
    const second = createFakeClient(cache);
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    const otherKey = ['other'];
    const otherHash = hashKey(otherKey);
    reconcileList(first.client, hash, queryKey);
    reconcileList(second.client, otherHash, otherKey);
    expect(cache.listenerCount()).toBe(1);

    cache.emit('fetch', queryKey);
    cache.emit('success', queryKey);
    expect(isListReconciling(first.client, hash)).toBe(false);
    expect(isListReconciling(second.client, otherHash)).toBe(true);
    expect(cache.listenerCount()).toBe(1);

    cache.emit('fetch', otherKey);
    cache.emit('success', otherKey);
    expect(isListReconciling(second.client, otherHash)).toBe(false);
    expect(cache.listenerCount()).toBe(0);
  });

  it('replaces the registration before cancellation and before invalidation events', () => {
    const { client, invalidateQueries, cancelQueries, getQueryState, emit, listenerCount } =
      createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    let inFlight = false;
    getQueryState.mockImplementation(() => ({
      fetchStatus: inFlight ? 'fetching' : 'idle',
    }));
    invalidateQueries.mockImplementation(() => {
      inFlight = true;
      emit('fetch', queryKey);
      return Promise.resolve();
    });
    cancelQueries.mockImplementation(() => {
      inFlight = false;
      // Cancellation events happen after the old registration is removed and
      // before the replacement is registered, so they must not seed a fetch.
      emit('fetch', queryKey);
      emit('success', queryKey);
      return Promise.resolve();
    });

    reconcileList(client, hash, queryKey);
    expect(isListReconciling(client, hash)).toBe(true);
    expect(listenerCount()).toBe(1);

    reconcileList(client, hash, queryKey);
    expect(isListReconciling(client, hash)).toBe(true);
    expect(listenerCount()).toBe(1);

    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('cleans up stale registered barriers on non-updated events after an auth epoch change', () => {
    const { client, emitEvent, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);
    reconcileList(client, hash, queryKey);
    expect(listenerCount()).toBe(1);

    bumpAuthEpoch();
    emitEvent({
      type: 'removed',
      query: { queryKey: ['other'], queryHash: hashKey(['other']) },
    });
    expect(listenerCount()).toBe(0);
    expect(isListReconciling(client, hash)).toBe(false);
  });
});
