/* eslint-disable max-lines -- cohesive mount suite for identity resolution, mismatch recovery, and persister lifecycle */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV and SecureStore factories settle without await because they resolve immediately */
import { createElement, useSyncExternalStore } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { type Mutation } from '@tanstack/react-query';
import { type PersistedQueryClientSaveOptions } from '@tanstack/react-query-persist-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch, markAccountBoundaryCleared } from '@/lib/auth/auth-epoch';
import {
  isSignOutActive,
  setSignOutActive,
  subscribeSignOutActive,
} from '@/lib/auth/sign-out-state';
import {
  CachePersistenceMount,
  resetCachePersistenceMountForTests,
} from './cache-persistence-mount';
import { readCacheScope } from './cache-scope';
import { queryClient } from '@/lib/query-client';
import {
  clearCacheScopeForSignOut,
  createReadCachePersister,
  resetReadCacheForTests,
  restorePersistedCacheOnColdStart,
  shouldPersistReadCacheQuery,
  takeOverColdStartRestore,
} from './read-cache';
import { GET_ME_QUERY_KEY, makePersistedClient } from './test-fixtures';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

type Identity = {
  userId: string | undefined;
  isLoading: boolean;
  isError: boolean;
};

const identityMock = vi.hoisted<{ value: Identity }>(() => ({
  value: { userId: undefined, isLoading: true, isError: false },
}));

const authMock = vi.hoisted<{ value: { authEpoch: number; isSigningOut: boolean } }>(() => ({
  value: { authEpoch: 0, isSigningOut: false },
}));

const persistQueryClientSubscribeMock = vi.hoisted(() =>
  vi.fn<(options: PersistedQueryClientSaveOptions) => () => void>()
);
const persistQueryClientRestoreMock = vi.hoisted(() => vi.fn(async () => undefined));
const unsubscribeMock = vi.hoisted(() => vi.fn<() => void>());

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn(async (): Promise<string | null> => null),
  setItem: vi.fn(async (): Promise<void> => undefined),
  removeItem: vi.fn(async (): Promise<void> => undefined),
  clearScope: vi.fn(async (): Promise<void> => undefined),
  clearScopePrefix: vi.fn(async (): Promise<void> => undefined),
}));

const secureStoreMock = vi.hoisted(() => ({
  getItemAsync: vi.fn(async (): Promise<string | null> => null),
  setItemAsync: vi.fn(async (): Promise<void> => undefined),
  deleteItemAsync: vi.fn(async (): Promise<void> => undefined),
}));

// Hoisted so the account-switch test can assert the offline translation cache
// is dropped beside the read-cache scope without loading the native KV chain.
const toolSummaryTranslationCacheMock = vi.hoisted(() => ({
  clearToolSummaryTranslationsForSignOut: vi.fn(async (): Promise<boolean> => true),
}));

vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  clearToolSummaryTranslationsForSignOut:
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut,
}));

// Hoisted so the account-switch test can assert the runtime reset settles the
// writes it dispatched before the disk scope clear, without loading the
// transcript graph.
const toolSummaryTranslationRuntimeMock = vi.hoisted(() => ({
  clearToolSummaryTranslationMemoryForSignOut: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock(
  '@/lib/tool-summary-translation/tool-summary-translation-runtime',
  async importOriginal => ({
    ...(await importOriginal()),
    clearToolSummaryTranslationMemoryForSignOut:
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut,
  })
);

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: vi.fn(() => identityMock.value),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: vi.fn(() => authMock.value),
}));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kvMock.getItem,
  setItem: kvMock.setItem,
  removeItem: kvMock.removeItem,
  clearScope: kvMock.clearScope,
  clearScopePrefix: kvMock.clearScopePrefix,
}));

vi.mock('@tanstack/react-query-persist-client', () => ({
  persistQueryClientSubscribe: persistQueryClientSubscribeMock,
  persistQueryClientRestore: persistQueryClientRestoreMock,
}));

vi.mock('expo-secure-store', () => secureStoreMock);

beforeEach(() => {
  vi.clearAllMocks();
  resetReadCacheForTests();
  resetCachePersistenceMountForTests();
  bumpAuthEpoch();
  identityMock.value = { userId: undefined, isLoading: true, isError: false };
  authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: false };
  kvMock.getItem.mockResolvedValue(null);
  kvMock.setItem.mockResolvedValue(undefined);
  kvMock.removeItem.mockResolvedValue(undefined);
  kvMock.clearScope.mockResolvedValue(undefined);
  kvMock.clearScopePrefix.mockResolvedValue(undefined);
  secureStoreMock.getItemAsync.mockResolvedValue(null);
  secureStoreMock.setItemAsync.mockResolvedValue(undefined);
  secureStoreMock.deleteItemAsync.mockResolvedValue(undefined);
  toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockResolvedValue(true);
  persistQueryClientSubscribeMock.mockReturnValue(unsubscribeMock);
  persistQueryClientRestoreMock.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mount(): TestRenderer.ReactTestRenderer {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  act(() => {
    rendererRef.current = TestRenderer.create(createElement(CachePersistenceMount));
  });
  if (!rendererRef.current) {
    throw new Error('CachePersistenceMount did not render');
  }
  return rendererRef.current;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function latestPersistOptions(): PersistedQueryClientSaveOptions | undefined {
  return persistQueryClientSubscribeMock.mock.calls.at(-1)?.[0];
}

function mutationLike(state: Partial<Mutation['state']>): Mutation {
  return { state } as unknown as Mutation;
}

describe('CachePersistenceMount', () => {
  it('resolves identity, writes the hint, and subscribes one scoped persister', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    // The identity hint for the next cold start was written via the fenced helper.
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');

    // One mounted subscription with the allowlist-only dehydrate filters. The
    // root layout already performed the only cold-start restore, so the mount
    // subscribes without restoring — no `maxAge` and no restore promise. The
    // schema version lives in the scope, so no `buster` is passed.
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    expect(latestPersistOptions()).toMatchObject({
      queryClient,
      dehydrateOptions: {
        shouldDehydrateQuery: shouldPersistReadCacheQuery,
        shouldDehydrateMutation: expect.any(Function),
      },
    });
    expect(latestPersistOptions()?.buster).toBeUndefined();

    // The persister is bound to exactly the user's scope for the schema.
    await latestPersistOptions()?.persister.restoreClient();
    expect(kvMock.getItem).toHaveBeenCalledWith(readCacheScope('u1'), 'read-cache');

    // No cold-start restore claimed a scope, so nothing is cleared.
    expect(kvMock.clearScope).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('regression: a failed identity-hint write never escapes as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      identityMock.value = { userId: 'u1', isLoading: false, isError: false };
      secureStoreMock.setItemAsync.mockRejectedValueOnce(new Error('keychain unavailable'));
      const renderer = mount();
      await flushMicrotasks();

      // The hint write was still attempted even though SecureStore rejects.
      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');
      // Give the runtime a turn to flag an unhandled rejection if the mount
      // ever fires the write without containing it.
      await new Promise(resolve => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);

      act(() => {
        renderer.unmount();
      });
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('does nothing while identity is loading', () => {
    identityMock.value = { userId: undefined, isLoading: true, isError: false };
    const renderer = mount();

    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('does nothing when identity resolution errored', () => {
    identityMock.value = { userId: undefined, isLoading: false, isError: true };
    const renderer = mount();

    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('does nothing before a userId resolves', () => {
    identityMock.value = { userId: undefined, isLoading: false, isError: false };
    const renderer = mount();

    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps a restored scope that matches the authoritative user', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('u1');
    await restorePersistedCacheOnColdStart(queryClient);

    const clearSpy = vi.spyOn(queryClient, 'clear');
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    // The mount consumed the cold-start takeover and did not clear anything.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(kvMock.clearScope).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    clearSpy.mockRestore();
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a mismatched restored scope and the query client before rescoping', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    await restorePersistedCacheOnColdStart(queryClient);

    const clearSpy = vi.spyOn(queryClient, 'clear');
    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    // Authoritative identity wins: the other account's restored data and the
    // query client are cleared before the new scope subscribes.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(kvMock.clearScope).toHaveBeenCalledWith(readCacheScope('user-a'));
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    await latestPersistOptions()?.persister.restoreClient();
    expect(kvMock.getItem).toHaveBeenCalledWith(readCacheScope('user-b'), 'read-cache');

    clearSpy.mockRestore();
    act(() => {
      renderer.unmount();
    });
  });

  it('unsubscribes the previous persister when the user changes', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(unsubscribeMock).toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('fences the translation runtime synchronously before a held read-cache deletion settles', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const gate = Promise.withResolvers<undefined>();
    kvMock.clearScopePrefix.mockReturnValueOnce(gate.promise);
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });

    // The read-cache deletion is still pending, but the translation runtime is
    // fenced synchronously so the incoming account cannot read or retry the
    // leaving account's in-memory summaries in the meantime.
    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('clears the previous account cache scope and offline translations when the user changes', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();

    // The runtime reset settles the writes it already dispatched, so hold it
    // open: an invocation-order assertion alone cannot see a dropped `await`,
    // because both mocks are invoked synchronously in that order either way.
    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );

    // A direct account switch (no sign-out): the mount must drop the old
    // account's read-cache scope and offline translation cache before
    // subscribing for the new account.
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    // The runtime reset (generation bump + dispatched-write drain) runs before
    // the disk scope is cleared, so a fire-and-forget persist from the previous
    // account cannot land after the scope is gone.
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    // The disk scope still holds the previous account's tool text, so the clear
    // must not run while the reset that settles its dispatched writes is in
    // flight.
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    // The incoming account must not be published or subscribed while the
    // leaving account's cleanup is still settling.
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');

    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    const runtimeResetOrder =
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mock
        .invocationCallOrder[0] ?? 0;
    const translationClearOrder =
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mock
        .invocationCallOrder[0] ?? 0;
    expect(runtimeResetOrder).toBeLessThan(translationClearOrder);
    act(() => {
      renderer.unmount();
    });
  });

  it('still clears disk translations when the direct-switch memory reset rejects', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockRejectedValueOnce(
      new Error('reset subscriber failed')
    );

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    act(() => {
      renderer.unmount();
    });

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
  });

  it('skips redundant cleanup when the auth boundary already cleared this epoch', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    bumpAuthEpoch();
    const epoch = currentAuthEpoch();
    markAccountBoundaryCleared(epoch);
    authMock.value = { authEpoch: epoch, isSigningOut: false };
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('fences a stale switch by the module auth epoch without a rerender', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // The module epoch moves without a rerender or unmount: the in-flight
    // switch is superseded on its own and must neither wipe the newer epoch's
    // translation scope nor publish a stale subscription.
    bumpAuthEpoch();
    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    act(() => {
      renderer.unmount();
    });
  });

  it('does not let a stale switch clear a newer epoch’s translation scope', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );
    bumpAuthEpoch();
    authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: false };
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // A newer auth boundary arrives while the first switch's memory reset is
    // still in flight, and subscribes the new account.
    bumpAuthEpoch();
    const newerEpoch = currentAuthEpoch();
    markAccountBoundaryCleared(newerEpoch);
    authMock.value = { authEpoch: newerEpoch, isSigningOut: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    // Activation waits behind the still-pending cleanup from the older epoch.
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a same-epoch direct switch after an auth-boundary-cleared sign-in', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    bumpAuthEpoch();
    const epoch = currentAuthEpoch();
    markAccountBoundaryCleared(epoch, {
      fromUserId: 'u1',
      toUserId: 'u2',
      readCacheCleared: true,
      translationsCleared: true,
    });
    authMock.value = { authEpoch: epoch, isSigningOut: false };
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();

    // Authoritative identity moves u2 -> u3 without an epoch bump: the boundary
    // marker covered u1 -> u2 only, so u2 still needs both cleanups.
    identityMock.value = { userId: 'u3', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u2:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(3);
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a same-epoch direct switch after a marked sign-in across a remount', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const first = mount();
    await flushMicrotasks();

    bumpAuthEpoch();
    const epoch = currentAuthEpoch();
    markAccountBoundaryCleared(epoch, {
      fromUserId: 'u1',
      toUserId: 'u2',
      readCacheCleared: true,
      translationsCleared: true,
    });
    authMock.value = { authEpoch: epoch, isSigningOut: false };
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      first.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    act(() => {
      first.unmount();
    });

    identityMock.value = { userId: 'u3', isLoading: false, isError: false };
    const second = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u2:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    act(() => {
      second.unmount();
    });
  });

  it('retains a mismatched cold-start cleanup across an unmount and remount', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    await restorePersistedCacheOnColdStart(queryClient);
    const clearSpy = vi.spyOn(queryClient, 'clear');
    const gate = Promise.withResolvers<undefined>();
    kvMock.clearScope.mockReturnValueOnce(gate.promise);

    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    const first = mount();
    await flushMicrotasks();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(kvMock.clearScope).toHaveBeenCalledWith(readCacheScope('user-a'));
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    act(() => {
      first.unmount();
    });
    const second = mount();
    await flushMicrotasks();

    // The replacement effect joins the pending cleanup instead of losing the
    // restored scope or subscribing while it is still held open.
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(kvMock.clearScope).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      second.unmount();
    });
    clearSpy.mockRestore();
  });

  it('waits for a pending destructive clear before reactivating the returning account', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    secureStoreMock.setItemAsync.mockClear();

    const diskGate = Promise.withResolvers<boolean>();
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockReturnValueOnce(
      diskGate.promise
    );
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // Switch back to the account that was already subscribed before the
    // leaving account's disk clear settles.
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    // The returning effect has no cleanup of its own, but it must still wait
    // behind the in-flight destructive clear before publishing or subscribing.
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');

    diskGate.resolve(true);
    await flushMicrotasks();

    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');
    act(() => {
      renderer.unmount();
    });
  });

  it('clears the previous account after an unmount and remount direct switch', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const first = mount();
    await flushMicrotasks();
    act(() => {
      first.unmount();
    });

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    const second = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      second.unmount();
    });
  });

  it('unsubscribes the persister on unmount', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    act(() => {
      renderer.unmount();
    });

    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('denies every mutation from the persisted client, including paused ones', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const shouldDehydrateMutation =
      latestPersistOptions()?.dehydrateOptions?.shouldDehydrateMutation;
    expect(shouldDehydrateMutation).toBeTypeOf('function');
    // The library default dehydrates paused mutations; the mount denies them
    // so a restored read cache can never replay one (never-replay).
    expect(shouldDehydrateMutation?.(mutationLike({ isPaused: true }))).toBe(false);
    expect(shouldDehydrateMutation?.(mutationLike({ isPaused: false }))).toBe(false);
    act(() => {
      renderer.unmount();
    });
  });

  it('unsubscribes and resubscribes when the auth epoch changes and the user stays equal', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    bumpAuthEpoch();
    authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: false };
    const renderer = mount();
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // The epoch bumps (sign-out or newer sign-in) while the authoritative user
    // id stays equal: the mount must tear down the old persister and
    // resubscribe so the new subscription is fenced on the current epoch.
    bumpAuthEpoch();
    authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    expect(unsubscribeMock).toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: sign-out unsubscribes the mount and a query update during delayed cleanup never rewrites the old user blob', async () => {
    // The old user id stays cached for the whole sign-out teardown (the query
    // client is only cleared at the end of sign-out).
    queryClient.setQueryData(GET_ME_QUERY_KEY, { id: 'u1' });
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const signOutStartEpoch = currentAuthEpoch();
    authMock.value = { authEpoch: signOutStartEpoch, isSigningOut: false };
    const renderer = mount();
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    const stalePersister = latestPersistOptions()?.persister;
    expect(stalePersister).toBeDefined();

    // Delay the sign-out scope clear so a query update can land mid-teardown.
    const cleanupGate: { release: (() => void) | null } = { release: null };
    const cleanupHeld = new Promise<void>(resolve => {
      cleanupGate.release = resolve;
    });
    kvMock.clearScopePrefix.mockImplementationOnce(async () => {
      await cleanupHeld;
    });

    // Sign-out starts: the module epoch bumps and the reactive sign-out state
    // flips in the same render while the old user id is still cached.
    bumpAuthEpoch();
    setSignOutActive(true);
    authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: true };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    // The mount tore down the old subscription and refused to resubscribe.
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // The sign-out cleanup starts and is held open.
    const cleanupPromise = clearCacheScopeForSignOut('u1');
    await vi.waitFor(() => {
      expect(kvMock.clearScopePrefix).toHaveBeenCalled();
    });

    // A query update fires a throttled save from the torn-down subscription
    // while cleanup is still in flight: no cache blob may be written.
    await stalePersister?.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kvMock.setItem).not.toHaveBeenCalled();

    cleanupGate.release?.();
    await cleanupPromise;

    // Even a persister created at the CURRENT epoch with a matching cached
    // user id (the resubscription the race used to create) refuses to publish
    // while sign-out is active, so cleanup is final: a save after the clear
    // also writes nothing.
    const freshPersister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    await freshPersister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kvMock.setItem).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
    queryClient.removeQueries({ queryKey: GET_ME_QUERY_KEY });
  });

  it('keeps a pending translation clear when a newer epoch did not clear it', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // A new epoch starts and then reverts to the old identity without a
    // completed translation clear or boundary marker.
    bumpAuthEpoch();
    authMock.value = { authEpoch: currentAuthEpoch(), isSigningOut: false };
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('retries an uncovered boundary transition from the mount', async () => {
    bumpAuthEpoch();
    const epoch = currentAuthEpoch();
    markAccountBoundaryCleared(epoch, {
      fromUserId: null,
      toUserId: 'u2',
      readCacheCleared: false,
      translationsCleared: false,
    });
    authMock.value = { authEpoch: epoch, isSigningOut: false };
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('does not let a hung read-cache clear block activation', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    kvMock.clearScopePrefix.mockImplementationOnce(
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- the mock hands back a promise that never settles
      () => new Promise<void>(() => undefined)
    );
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      act(() => {
        renderer.update(createElement(CachePersistenceMount));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('does not let a hung mismatched-scope clear block activation', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    await restorePersistedCacheOnColdStart(queryClient);
    const clearSpy = vi.spyOn(queryClient, 'clear');
    kvMock.clearScope.mockImplementationOnce(
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- the mock hands back a promise that never settles
      () => new Promise<void>(() => undefined)
    );
    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      renderer = mount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
      clearSpy.mockRestore();
    }
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('feeds one flag to both consumers: the React subscriber and the cache write fence', async () => {
    queryClient.setQueryData(GET_ME_QUERY_KEY, { id: 'u1' });
    const persister = createReadCachePersister({
      queryClient,
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });

    // The exact subscription the auth context uses for `isSigningOut`.
    const observed: boolean[] = [];
    function SignOutConsumer(): null {
      observed.push(useSyncExternalStore(subscribeSignOutActive, isSignOutActive));
      return null;
    }
    const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
      current: undefined,
    };
    act(() => {
      rendererRef.current = TestRenderer.create(createElement(SignOutConsumer));
    });
    expect(observed.at(-1)).toBe(false);

    // ONE setter: there is no second flag to keep in sync by hand.
    act(() => {
      setSignOutActive(true);
    });
    // The React consumer re-rendered with the in-progress state.
    expect(observed.at(-1)).toBe(true);

    // The write path reads the same flag and refuses the KV write.
    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kvMock.setItem).not.toHaveBeenCalled();

    // Clearing the one flag opens both consumers again.
    act(() => {
      setSignOutActive(false);
    });
    expect(observed.at(-1)).toBe(false);
    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);

    act(() => {
      rendererRef.current?.unmount();
    });
    queryClient.removeQueries({ queryKey: GET_ME_QUERY_KEY });
  });
});
