/* eslint-disable jest/no-untyped-mock-factory, no-unsafe-type-assertion, promise/avoid-new -- controlled deferred fixtures for out-of-order resolutions */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { storage } from '#imports';
import type { StorageItemKey } from '#imports';
import { useWatchedStorage } from './use-watched-storage';

vi.mock('#imports', () => ({
  storage: { watch: vi.fn() },
}));

const WATCH_KEYS = ['local:kiloWatchedA', 'local:kiloWatchedB'] as const;

const getWatchKeys = (): readonly StorageItemKey[] => WATCH_KEYS;

describe('useWatchedStorage', () => {
  it('discards an out-of-order older load result when the latest refresh wins', async () => {
    const resolvers: ((value: string) => void)[] = [];
    const load = (): Promise<string> =>
      new Promise(resolve => {
        resolvers.push(resolve);
      });
    const watchCallbacks: (() => void)[] = [];
    const mockWatch = vi.mocked(storage.watch);
    mockWatch.mockImplementation((_key, callback) => {
      watchCallbacks.push(() => {
        (callback as () => void)();
      });
      return vi.fn();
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
      expect(watchCallbacks).toHaveLength(WATCH_KEYS.length);
    });

    act(() => {
      watchCallbacks[0]?.();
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
