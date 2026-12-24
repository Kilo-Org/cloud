/* eslint-disable jest/no-untyped-mock-factory, no-unsafe-type-assertion, promise/avoid-new, vitest/prefer-import-in-mock -- controlled deferred fixtures for out-of-order resolutions */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { StorageItemKey } from '#imports';
import { useWatchedStorage } from './use-watched-storage';

const storageMock = vi.hoisted(() => {
  const watchListeners: (() => void)[] = [];
  const watch = vi.fn((_key: string, listener: () => void) => {
    watchListeners.push(listener);
    return vi.fn();
  });
  return { watch, watchListeners };
});

vi.mock('#imports', () => ({
  storage: { watch: storageMock.watch },
}));

const WATCH_KEYS = ['local:kiloWatchedA', 'local:kiloWatchedB'] as const;

const getWatchKeys = (): readonly StorageItemKey[] => WATCH_KEYS;

describe('useWatchedStorage hook', () => {
  it('discards an out-of-order older load result when the latest refresh wins', async () => {
    const resolvers: ((value: string) => void)[] = [];
    const load = (): Promise<string> =>
      new Promise(resolve => {
        resolvers.push(resolve);
      });

    const { result, unmount } = renderHook(() =>
      useWatchedStorage({
        getWatchKeys,
        initialValue: 'initial',
        load,
      })
    );

    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
      expect(storageMock.watchListeners).toHaveLength(WATCH_KEYS.length);
    });

    act(() => {
      storageMock.watchListeners[0]?.();
    });
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    await act(async () => {
      resolvers[1]?.('newer');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.value).toBe('newer');
    });

    await act(async () => {
      resolvers[0]?.('older');
      await Promise.resolve();
    });
    expect(result.current.value).toBe('newer');
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.loadError).toBe(false);

    unmount();
  });
});
