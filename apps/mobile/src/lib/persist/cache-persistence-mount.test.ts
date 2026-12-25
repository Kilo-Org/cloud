/* eslint-disable max-lines -- cohesive mount suite for identity resolution, mismatch recovery, and persister lifecycle */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV and SecureStore factories settle without await because they resolve immediately */
import { createElement, useSyncExternalStore } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { type Mutation } from '@tanstack/react-query';
import { type PersistedQueryClientSaveOptions } from '@tanstack/react-query-persist-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  isSignOutActive,
  setSignOutActive,
  subscribeSignOutActive,
} from '@/lib/auth/sign-out-state';
import { CachePersistenceMount } from './cache-persistence-mount';
import { readCacheScope } from './cache-scope';
import { queryClient } from '@/lib/query-client';
import {
  clearCacheScopeForSignOut,
  COLD_START_HINT_TIMEOUT_MS,
  createReadCachePersister,
  resetReadCacheForTests,
  restorePersistedCacheOnColdStart,
  shouldPersistReadCacheQuery,
  takeOverColdStartHint,
  takeOverColdStartRestore,
} from './read-cache';
import { type CachedToolSummaryTranslation } from './tool-summary-translation-cache';
import { GET_ME_QUERY_KEY, makePersistedClient } from './test-fixtures';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import {
  clearToolSummaryTranslationMemory,
  ensureTranslation,
  getTranslation,
  resetToolSummaryTranslationRuntimeForTests,
  setConfig,
} from '@/lib/tool-summary-translation/tool-summary-translation-runtime';

const TRANSLATION_MODEL = { id: 'kilo-auto/small', name: 'Auto Small' };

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
const persistQueryClientRestoreMock = vi.hoisted(() =>
  vi.fn(async (_options: { persister: { restoreClient: () => Promise<unknown> } }) => undefined)
);
const unsubscribeMock = vi.hoisted(() => vi.fn<() => void>());

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn(async (): Promise<string | null> => null),
  setItem: vi.fn(async (): Promise<void> => undefined),
  removeItem: vi.fn(async (): Promise<void> => undefined),
  getItems: vi.fn(async (): Promise<Map<string, string>> => new Map()),
  setItems: vi.fn(async (): Promise<void> => undefined),
  removeItems: vi.fn(async (): Promise<void> => undefined),
  listEntries: vi.fn(async (): Promise<{ k: string; updatedAt: number }[]> => []),
  clearScope: vi.fn(async (): Promise<void> => undefined),
  clearScopePrefix: vi.fn(async (): Promise<void> => undefined),
}));

const secureStoreMock = vi.hoisted(() => ({
  getItemAsync: vi.fn(async (): Promise<string | null> => null),
  setItemAsync: vi.fn(async (): Promise<void> => undefined),
  deleteItemAsync: vi.fn(async (): Promise<void> => undefined),
}));

// Hoisted so the account-switch tests can assert the offline translation cache
// reads, writes, and clears without loading the native KV chain.
const toolSummaryTranslationCacheMock = vi.hoisted(() => ({
  clearToolSummaryTranslationsForSignOut: vi.fn(async (): Promise<void> => undefined),
  readToolSummaryTranslations: vi.fn(async (): Promise<CachedToolSummaryTranslation[]> => []),
  writeToolSummaryTranslations: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  clearToolSummaryTranslationsForSignOut:
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut,
  readToolSummaryTranslations: toolSummaryTranslationCacheMock.readToolSummaryTranslations,
  writeToolSummaryTranslations: toolSummaryTranslationCacheMock.writeToolSummaryTranslations,
}));

const requestToolSummaryTranslationsMock = vi.hoisted(() =>
  vi.fn(async ({ texts, targetLanguage }: { texts: readonly string[]; targetLanguage: string }) =>
    texts.map(text => `${targetLanguage}:${text}`)
  )
);

vi.mock('@/lib/tool-summary-translation/tool-summary-translation-client', () => ({
  requestToolSummaryTranslations: requestToolSummaryTranslationsMock,
}));

// Hoisted so the account-switch tests can gate the runtime reset while
// exercising the real cleanup barrier, hydration, and persistence runtime.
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
  getItems: kvMock.getItems,
  setItems: kvMock.setItems,
  removeItems: kvMock.removeItems,
  listEntries: kvMock.listEntries,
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
  resetToolSummaryTranslationRuntimeForTests();
  identityMock.value = { userId: undefined, isLoading: true, isError: false };
  authMock.value = { authEpoch: 0, isSigningOut: false };
  kvMock.getItem.mockResolvedValue(null);
  kvMock.setItem.mockResolvedValue(undefined);
  kvMock.removeItem.mockResolvedValue(undefined);
  kvMock.getItems.mockResolvedValue(new Map());
  kvMock.setItems.mockResolvedValue(undefined);
  kvMock.removeItems.mockResolvedValue(undefined);
  kvMock.listEntries.mockResolvedValue([]);
  kvMock.clearScope.mockResolvedValue(undefined);
  kvMock.clearScopePrefix.mockResolvedValue(undefined);
  secureStoreMock.getItemAsync.mockResolvedValue(null);
  secureStoreMock.setItemAsync.mockResolvedValue(undefined);
  secureStoreMock.deleteItemAsync.mockResolvedValue(undefined);
  toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockResolvedValue(
    undefined
  );
  toolSummaryTranslationCacheMock.readToolSummaryTranslations.mockResolvedValue([]);
  toolSummaryTranslationCacheMock.writeToolSummaryTranslations.mockResolvedValue(undefined);
  toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockResolvedValue(
    undefined
  );
  requestToolSummaryTranslationsMock.mockImplementation(
    async ({ texts, targetLanguage }: { texts: readonly string[]; targetLanguage: string }) =>
      texts.map(text => `${targetLanguage}:${text}`)
  );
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

    gate.resolve(undefined);
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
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

  it('regression: waits for queued direct-switch cleanup and drops a cancelled account', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    secureStoreMock.setItemAsync.mockClear();
    persistQueryClientSubscribeMock.mockClear();

    const firstMemoryGate = Promise.withResolvers<undefined>();
    const firstDiskClearGate = Promise.withResolvers<undefined>();
    const secondDiskClearGate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      firstMemoryGate.promise
    );
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
      .mockReturnValueOnce(firstDiskClearGate.promise)
      .mockReturnValueOnce(secondDiskClearGate.promise);

    // First direct switch: cleanup for u1 is held open on its memory drain, so
    // u2 must not write its identity hint or subscribe its persister yet.
    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    // Switch again before cleanup settles: u2 is cancelled and must never
    // publish its hint or persister, while the active u1 waits for both queued
    // cleanups. The second switch resets translation memory synchronously even
    // though its disk cleanup queues behind the held first cleanup.
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(2);

    // Releasing the first memory drain starts the first disk clear; publication
    // must remain blocked while the first disk clear is still in flight.
    firstMemoryGate.resolve(undefined);
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    // Releasing the first disk clear starts the second queued disk clear;
    // publication must stay blocked until the second queued disk clear settles.
    firstDiskClearGate.resolve(undefined);
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(2);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    secondDiskClearGate.resolve(undefined);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: blocks publication and defers new translations through the mount barrier while disk cleanup is in flight', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();
    secureStoreMock.setItemAsync.mockClear();
    persistQueryClientSubscribeMock.mockClear();

    const memoryGate = Promise.withResolvers<undefined>();
    const diskClearGate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockImplementationOnce(
      async () => {
        clearToolSummaryTranslationMemory();
        await memoryGate.promise;
      }
    );
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockReturnValueOnce(
      diskClearGate.promise
    );

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    // Release the memory drain, keeping the disk clear gated independently.
    memoryGate.resolve(undefined);
    await flushMicrotasks();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    // A translation remembered for u2 while the disk clear is still open must
    // serve immediately from memory yet defer persisting until the mount-owned
    // barrier releases after the disk clear settles.
    ensureTranslation({
      itemId: 'part-u2',
      text: 'Ran unit tests',
      language: 'de',
      model: TRANSLATION_MODEL,
    });
    await vi.waitFor(() => {
      expect(getTranslation('part-u2', 'Ran unit tests', 'de', TRANSLATION_MODEL.id)).toBe(
        'de:Ran unit tests'
      );
    });
    expect(toolSummaryTranslationCacheMock.writeToolSummaryTranslations).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    diskClearGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(toolSummaryTranslationCacheMock.writeToolSummaryTranslations).toHaveBeenCalledTimes(1);
    });
    await flushMicrotasks();

    expect(toolSummaryTranslationCacheMock.writeToolSummaryTranslations).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          itemId: 'part-u2',
          text: 'Ran unit tests',
          translation: 'de:Ran unit tests',
        }),
      ],
      expect.any(Number)
    );
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: a held metadata write does not block persister subscription on mount or after cleanup', async () => {
    const firstWriteGate = Promise.withResolvers<undefined>();
    const cleanupGate = Promise.withResolvers<undefined>();
    const secondWriteGate = Promise.withResolvers<undefined>();
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      secureStoreMock.setItemAsync.mockReturnValueOnce(firstWriteGate.promise);

      // Ordinary mount: a slow or hung SecureStore hint write must not delay
      // subscribing the read-cache persister.
      identityMock.value = { userId: 'u1', isLoading: false, isError: false };
      renderer = mount();
      await flushMicrotasks();

      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u1');
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

      // Release the first write so the per-key metadata save chain is ready for
      // the next account's write.
      firstWriteGate.resolve(undefined);
      await flushMicrotasks();

      // Direct switch: subscription still waits for cleanup, then subscribes
      // immediately once cleanup settles even when the new hint write is held
      // open.
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockReturnValueOnce(
        cleanupGate.promise
      );
      secureStoreMock.setItemAsync.mockReturnValueOnce(secondWriteGate.promise);

      identityMock.value = { userId: 'u2', isLoading: false, isError: false };
      act(() => {
        renderer?.update(createElement(CachePersistenceMount));
      });
      await flushMicrotasks();
      expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

      cleanupGate.resolve(undefined);
      await flushMicrotasks();
      await flushMicrotasks();

      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'u2');
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    } finally {
      firstWriteGate.resolve(undefined);
      cleanupGate.resolve(undefined);
      secondWriteGate.resolve(undefined);
      await flushMicrotasks();
      if (renderer) {
        const mounted = renderer;
        act(() => {
          mounted.unmount();
        });
      }
    }
  });

  it('regression: remounting as another user clears the previous account scope and translations', async () => {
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

  it('regression: sign-out cleanup prevents a redundant late clear for the next account', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    authMock.value = { authEpoch: 1, isSigningOut: true };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();
    await clearCacheScopeForSignOut('u1');

    kvMock.clearScopePrefix.mockClear();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockClear();
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockClear();

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    authMock.value = { authEpoch: 2, isSigningOut: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: sign-out cleanup drops a completed cold-start restore so the next account is not re-cleared', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    await restorePersistedCacheOnColdStart(queryClient);

    await clearCacheScopeForSignOut('user-a');
    secureStoreMock.setItemAsync.mockClear();
    persistQueryClientSubscribeMock.mockClear();
    kvMock.clearScopePrefix.mockClear();
    kvMock.clearScope.mockClear();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockClear();
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockClear();

    const clearSpy = vi.spyOn(queryClient, 'clear');
    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    authMock.value = { authEpoch: 2, isSigningOut: false };
    const renderer = mount();
    await flushMicrotasks();

    // The departing account's completed restore was already cleaned up by
    // sign-out: mounting the incoming account must not treat that stale scope
    // as a mismatch, clear its live query cache, or wipe its fresh translations.
    expect(takeOverColdStartRestore()).toBeNull();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(kvMock.clearScope).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'user-b');
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    clearSpy.mockRestore();
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: revisiting an account does not lose its tracking to a stale cleanup', async () => {
    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    const clearGate = Promise.withResolvers<undefined>();
    kvMock.clearScopePrefix.mockImplementationOnce(async () => {
      await clearGate.promise;
    });

    identityMock.value = { userId: 'u2', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    identityMock.value = { userId: 'u1', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    clearGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(2);
    });

    kvMock.clearScopePrefix.mockClear();
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockClear();

    identityMock.value = { userId: 'u3', isLoading: false, isError: false };
    act(() => {
      renderer.update(createElement(CachePersistenceMount));
    });
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:u1:');
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: cold-start mismatch clears translations before publishing the authoritative account', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    await restorePersistedCacheOnColdStart(queryClient);
    secureStoreMock.setItemAsync.mockClear();
    persistQueryClientSubscribeMock.mockClear();

    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );

    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:user-a:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'user-b');
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'user-b');
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
    queryClient.clear();
  });

  it('regression: cold-start restore taken over mid-read still clears the hint account', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    // Drive the restore into its persisted-blob read, then hold that read open
    // while the authoritative identity takes over the mount.
    persistQueryClientRestoreMock.mockImplementationOnce(async ({ persister }) => {
      await persister.restoreClient();
    });
    const kvRead = Promise.withResolvers<string | null>();
    kvMock.getItem.mockImplementationOnce(() => kvRead.promise);
    const restore = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(kvMock.getItem).toHaveBeenCalled();
    });

    const gate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockReturnValueOnce(
      gate.promise
    );

    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:user-a:');
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    gate.resolve(undefined);
    kvRead.resolve(null);
    await restore;
    await flushMicrotasks();
    await flushMicrotasks();

    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: cold-start takeover while getItemAsync is pending resolves ownership before hydration or publication', async () => {
    const accountA = '00000000-0000-4000-8000-000000000001';
    const accountB = '00000000-0000-4000-8000-000000000002';
    toolSummaryTranslationCacheMock.readToolSummaryTranslations.mockResolvedValue([
      {
        itemId: 'part-a',
        language: 'de',
        modelId: TRANSLATION_MODEL.id,
        text: 'Account A summary',
        translation: 'Konto A',
        storedAt: Date.now(),
      },
    ]);

    const hintReadGate = Promise.withResolvers<string | null>();
    secureStoreMock.getItemAsync.mockReturnValueOnce(hintReadGate.promise);
    const restore = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(secureStoreMock.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    });
    expect(kvMock.getItem).not.toHaveBeenCalled();

    const diskClearGate = Promise.withResolvers<undefined>();
    toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut.mockImplementationOnce(
      async () => {
        clearToolSummaryTranslationMemory();
      }
    );
    toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut.mockReturnValueOnce(
      diskClearGate.promise
    );

    identityMock.value = { userId: accountB, isLoading: false, isError: false };
    const renderer = mount();
    // Attempt to hydrate the shared translation cache while getItemAsync is
    // still pending: ownership is unresolved, so hydration and publication must
    // both stay blocked.
    setConfig({ enabled: true, model: TRANSLATION_MODEL });
    await flushMicrotasks();

    expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).not.toHaveBeenCalled();
    expect(
      getTranslation('part-a', 'Account A summary', 'de', TRANSLATION_MODEL.id)
    ).toBeUndefined();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    // Resolving getItemAsync to Account A discovers the mismatch and starts
    // cleanup while still holding hydration and publication behind the clear.
    hintReadGate.resolve(accountA);
    await restore;
    await flushMicrotasks();

    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(kvMock.clearScopePrefix).toHaveBeenCalledWith(`cache:${accountA}:`);
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).toHaveBeenCalledTimes(1);
    expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    diskClearGate.resolve(undefined);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).not.toHaveBeenCalled();
    expect(
      getTranslation('part-a', 'Account A summary', 'de', TRANSLATION_MODEL.id)
    ).toBeUndefined();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, accountB);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('allows hydration and publication once a pending getItemAsync hint matches the active account', async () => {
    const accountB = '00000000-0000-4000-8000-000000000002';
    toolSummaryTranslationCacheMock.readToolSummaryTranslations.mockResolvedValue([
      {
        itemId: 'part-b',
        language: 'de',
        modelId: TRANSLATION_MODEL.id,
        text: 'Account B summary',
        translation: 'Konto B',
        storedAt: Date.now(),
      },
    ]);

    const hintReadGate = Promise.withResolvers<string | null>();
    secureStoreMock.getItemAsync.mockReturnValueOnce(hintReadGate.promise);
    const restore = restorePersistedCacheOnColdStart(queryClient);
    await vi.waitFor(() => {
      expect(secureStoreMock.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    });

    identityMock.value = { userId: accountB, isLoading: false, isError: false };
    const renderer = mount();
    setConfig({ enabled: true, model: TRANSLATION_MODEL });
    await flushMicrotasks();

    expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();

    hintReadGate.resolve(accountB);
    await restore;
    await vi.waitFor(() => {
      expect(getTranslation('part-b', 'Account B summary', 'de', TRANSLATION_MODEL.id)).toBe(
        'Konto B'
      );
    });
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, accountB);
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('regression: a hung cold-start hint read clears shared and per-account caches before releasing the cleanup barrier', async () => {
    vi.useFakeTimers();
    const hintRead = Promise.withResolvers<string | null>();
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      secureStoreMock.getItemAsync.mockReturnValueOnce(hintRead.promise);
      const restore = restorePersistedCacheOnColdStart(queryClient);
      expect(secureStoreMock.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);

      identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
      renderer = mount();
      setConfig({ enabled: true, model: TRANSLATION_MODEL });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Ownership is still unresolved: the cleanup chain holds publication and
      // the barrier holds translation hydration.
      expect(persistQueryClientSubscribeMock).not.toHaveBeenCalled();
      expect(secureStoreMock.setItemAsync).not.toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'user-b');
      expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(COLD_START_HINT_TIMEOUT_MS + 1);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Unresolved ownership clears every cache scope and the shared
      // translation cache before hydration or publication resumes.
      expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:');
      expect(
        toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
      ).toHaveBeenCalledTimes(1);
      expect(
        toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
      ).toHaveBeenCalledTimes(1);
      expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).toHaveBeenCalledTimes(1);
      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY, 'user-b');
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
      await restore;

      hintRead.resolve('user-a');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    } finally {
      hintRead.resolve(null);
      if (renderer) {
        const mounted = renderer;
        act(() => {
          mounted.unmount();
        });
      }
      vi.useRealTimers();
    }
  });

  it('regression: a hint lookup that times out before takeover clears shared and per-account caches on mount', async () => {
    vi.useFakeTimers();
    const hintRead = Promise.withResolvers<string | null>();
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      secureStoreMock.getItemAsync.mockReturnValueOnce(hintRead.promise);
      const restore = restorePersistedCacheOnColdStart(queryClient);
      expect(secureStoreMock.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(COLD_START_HINT_TIMEOUT_MS + 1);
      });
      await restore;

      identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
      renderer = mount();
      setConfig({ enabled: true, model: TRANSLATION_MODEL });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(takeOverColdStartHint()).toEqual({ kind: 'none' });
      expect(kvMock.clearScopePrefix).toHaveBeenCalledWith('cache:');
      expect(
        toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
      ).toHaveBeenCalledTimes(1);
      expect(
        toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
      ).toHaveBeenCalledTimes(1);
      expect(toolSummaryTranslationCacheMock.readToolSummaryTranslations).toHaveBeenCalledTimes(1);
      expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    } finally {
      hintRead.resolve(null);
      if (renderer) {
        const mounted = renderer;
        act(() => {
          mounted.unmount();
        });
      }
      vi.useRealTimers();
    }
  });

  it('regression: an abandoned cold-start restore does not leave a resolved hint for the next mount', async () => {
    secureStoreMock.getItemAsync.mockResolvedValue('user-a');
    persistQueryClientRestoreMock.mockRejectedValueOnce(new Error('restore failed'));
    await restorePersistedCacheOnColdStart(queryClient);
    expect(takeOverColdStartHint()).toEqual({ kind: 'none' });

    identityMock.value = { userId: 'user-b', isLoading: false, isError: false };
    const renderer = mount();
    await flushMicrotasks();

    expect(kvMock.clearScopePrefix).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationRuntimeMock.clearToolSummaryTranslationMemoryForSignOut
    ).not.toHaveBeenCalled();
    expect(
      toolSummaryTranslationCacheMock.clearToolSummaryTranslationsForSignOut
    ).not.toHaveBeenCalled();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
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
    authMock.value = { authEpoch: 1, isSigningOut: false };
    const renderer = mount();
    await flushMicrotasks();
    expect(persistQueryClientSubscribeMock).toHaveBeenCalledTimes(1);

    // The epoch bumps (sign-out or newer sign-in) while the authoritative user
    // id stays equal: the mount must tear down the old persister and
    // resubscribe so the new subscription is fenced on the current epoch.
    authMock.value = { authEpoch: 2, isSigningOut: false };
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
    authMock.value = { authEpoch: 0, isSigningOut: false };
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
    authMock.value = { authEpoch: 1, isSigningOut: true };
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
    expect(kvMock.setItems).not.toHaveBeenCalled();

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
    expect(kvMock.setItems).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
    queryClient.removeQueries({ queryKey: GET_ME_QUERY_KEY });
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
    expect(kvMock.setItems).not.toHaveBeenCalled();

    // Clearing the one flag opens both consumers again.
    act(() => {
      setSignOutActive(false);
    });
    expect(observed.at(-1)).toBe(false);
    await persister.persistClient(makePersistedClient({ id: 'u1' }));
    expect(kvMock.setItems).toHaveBeenCalledTimes(1);

    act(() => {
      rendererRef.current?.unmount();
    });
    queryClient.removeQueries({ queryKey: GET_ME_QUERY_KEY });
  });
});
