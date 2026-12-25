import { CancelledError, hashKey, type QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { isListReconciling, markListNeedsReconcile, reconcileList } from './list-reconciliation';

type QueryCacheEvent = {
  type: 'updated' | 'removed';
  query: { queryKey: readonly unknown[] };
  action?: { type: string; manual?: boolean; error?: unknown };
};

function createFakeClient() {
  const listeners = new Set<(event: QueryCacheEvent) => void>();
  const invalidateQueries = vi.fn().mockResolvedValue(undefined);
  const client = {
    invalidateQueries,
    getQueryCache: () => ({
      subscribe: (listener: (event: QueryCacheEvent) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    }),
  } as unknown as QueryClient;
  const emit = (
    actionType: string,
    queryKey: readonly unknown[] = ['keys'],
    extra: { manual?: boolean; error?: unknown } = {}
  ) => {
    for (const listener of listeners) {
      listener({
        type: 'updated',
        query: { queryKey },
        action: { type: actionType, ...extra },
      });
    }
  };
  return { client, invalidateQueries, emit, listenerCount: () => listeners.size };
}

afterEach(() => {
  setSignOutActive(false);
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

    emit('error');
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('ignores manual cache writes and cancelled reads', () => {
    const { client, emit } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    emit('success', queryKey, { manual: true });
    emit('error', queryKey, { error: new CancelledError() });
    expect(isListReconciling(client, hash)).toBe(true);

    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('ignores query cache events for other list keys', () => {
    const { client, emit } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    emit('success', ['other']);
    expect(isListReconciling(client, hash)).toBe(true);

    emit('success', queryKey);
    expect(isListReconciling(client, hash)).toBe(false);
  });

  it('drops the mark and listener when the auth epoch changes', () => {
    const { client, emit, listenerCount } = createFakeClient();
    const queryKey = ['keys'];
    const hash = hashKey(queryKey);

    reconcileList(client, hash, queryKey);
    bumpAuthEpoch();
    expect(isListReconciling(client, hash)).toBe(false);
    expect(listenerCount()).toBe(0);
    expect(() => {
      emit('success');
    }).not.toThrow();
  });

  it('treats a marked list as not reconciling during sign-out', () => {
    const { client } = createFakeClient();
    const hash = hashKey(['keys']);

    markListNeedsReconcile(client, hash);
    setSignOutActive(true);
    expect(isListReconciling(client, hash)).toBe(false);
  });
});
