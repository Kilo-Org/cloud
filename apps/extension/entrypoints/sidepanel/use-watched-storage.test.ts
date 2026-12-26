/* eslint-disable jest/no-hooks, jest/no-untyped-mock-factory, no-unsafe-type-assertion, promise/avoid-new, vitest/prefer-import-in-mock -- controlled deferred fixtures for out-of-order resolutions */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageItemKey } from '#imports';
import { useWatchedStorage } from './use-watched-storage';

const storageMock = vi.hoisted(() => {
  const watchListeners: (() => void)[] = [];
  let unwatchCount = 0;
  const watch = vi.fn((_key: string, listener: () => void) => {
    watchListeners.push(listener);
    return () => {
      unwatchCount += 1;
    };
  });
  return {
    resetUnwatchCount: () => {
      unwatchCount = 0;
    },
    unwatchCount: () => unwatchCount,
    watch,
    watchListeners,
  };
});

vi.mock('#imports', () => ({
  storage: { watch: storageMock.watch },
}));

const WATCH_KEYS = ['local:kiloWatchedA', 'local:kiloWatchedB'] as const;

const getWatchKeys = (): readonly StorageItemKey[] => WATCH_KEYS;

describe('useWatchedStorage hook', () => {
  beforeEach(() => {
    storageMock.watch.mockClear();
    storageMock.watchListeners.length = 0;
    storageMock.resetUnwatchCount();
  });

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

  it('skips loading and watching while disabled and reloads on enable', async () => {
    const load = vi.fn(async () => 'loaded');
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { readonly enabled: boolean }) =>
        useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
      { initialProps: { enabled: false } }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(load).not.toHaveBeenCalled();
    expect(storageMock.watch).not.toHaveBeenCalled();
    expect(result.current.value).toBe('initial');

    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.value).toBe('loaded');
    });
    expect(storageMock.watch.mock.calls).toHaveLength(WATCH_KEYS.length);

    rerender({ enabled: false });
    await waitFor(() => {
      expect(storageMock.unwatchCount()).toBe(WATCH_KEYS.length);
    });
    expect(result.current.value).toBe('loaded');
    expect(load.mock.calls).toHaveLength(1);

    rerender({ enabled: true });
    await waitFor(() => {
      expect(load.mock.calls).toHaveLength(2);
    });
    expect(storageMock.watch.mock.calls).toHaveLength(WATCH_KEYS.length * 2);
    unmount();
  });

  it('ignores an in-flight load that resolves after being disabled', async () => {
    const resolvers: ((value: string) => void)[] = [];
    const load = (): Promise<string> =>
      new Promise(resolve => {
        resolvers.push(resolve);
      });
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { readonly enabled: boolean }) =>
        useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
      { initialProps: { enabled: true } }
    );

    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });
    rerender({ enabled: false });

    await act(async () => {
      resolvers[0]?.('stale');
      await Promise.resolve();
    });
    expect(result.current.value).toBe('initial');
    expect(result.current.isLoaded).toBe(false);

    rerender({ enabled: true });
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });
    await act(async () => {
      resolvers[1]?.('fresh');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.value).toBe('fresh');
    });
    unmount();
  });

  it('does not retry an initial load after being disabled during the retry delay', async () => {
    vi.useFakeTimers();
    try {
      const load = vi.fn(async () => {
        throw new Error('load failed');
      });
      const { result, rerender, unmount } = renderHook(
        ({ enabled }: { readonly enabled: boolean }) =>
          useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
        { initialProps: { enabled: true } }
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load.mock.calls).toHaveLength(1);

      rerender({ enabled: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(load.mock.calls).toHaveLength(1);
      expect(result.current.isLoaded).toBe(false);
      expect(result.current.loadError).toBe(false);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
