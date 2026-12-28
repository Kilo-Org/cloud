/* eslint-disable jest/no-hooks, jest/no-untyped-mock-factory, max-lines, no-unsafe-type-assertion, promise/avoid-new, vitest/prefer-called-times, vitest/prefer-import-in-mock -- controlled deferred fixtures for out-of-order resolutions and timer-driven retry coverage */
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
    const load = vi.fn(() => Promise.resolve('loaded'));
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { readonly enabled: boolean }) =>
        useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
      { initialProps: { enabled: false } }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect({
      loadCalls: load.mock.calls.length,
      value: result.current.value,
      watchCalls: storageMock.watch.mock.calls.length,
    }).toStrictEqual({ loadCalls: 0, value: 'initial', watchCalls: 0 });

    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.value).toBe('loaded');
    });
    expect(storageMock.watch).toHaveBeenCalledTimes(WATCH_KEYS.length);

    rerender({ enabled: false });
    await waitFor(() => {
      expect(storageMock.unwatchCount()).toBe(WATCH_KEYS.length);
    });
    expect({
      loadCalls: load.mock.calls.length,
      value: result.current.value,
    }).toStrictEqual({ loadCalls: 1, value: 'loaded' });

    rerender({ enabled: true });
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(2);
    });
    expect(storageMock.watch).toHaveBeenCalledTimes(WATCH_KEYS.length * 2);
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
      const load = vi.fn(() => Promise.reject(new Error('load failed')));
      const { result, rerender, unmount } = renderHook(
        ({ enabled }: { readonly enabled: boolean }) =>
          useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
        { initialProps: { enabled: true } }
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load).toHaveBeenCalledOnce();

      rerender({ enabled: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(load).toHaveBeenCalledOnce();
      expect(result.current.isLoaded).toBe(false);
      expect(result.current.loadError).toBe(false);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending initial retry when a newer refresh succeeds first', async () => {
    vi.useFakeTimers();
    try {
      const load = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('first failure'))
        .mockResolvedValueOnce('fresh');
      const { result, unmount } = renderHook(() =>
        useWatchedStorage({ getWatchKeys, initialValue: 'initial', load })
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      act(() => {
        storageMock.watchListeners[0]?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load).toHaveBeenCalledTimes(2);
      expect(result.current.value).toBe('fresh');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect({
        calls: load.mock.calls.length,
        isLoaded: result.current.isLoaded,
        loadError: result.current.loadError,
        value: result.current.value,
      }).toStrictEqual({
        calls: 2,
        isLoaded: true,
        loadError: false,
        value: 'fresh',
      });
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports unloaded on re-enable until the fresh refresh settles while keeping the last value', async () => {
    const secondLoad = Promise.withResolvers<string>();
    const load = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('first')
      .mockReturnValueOnce(secondLoad.promise);
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { readonly enabled: boolean }) =>
        useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
      { initialProps: { enabled: true } }
    );
    await waitFor(() => {
      expect(result.current.value).toBe('first');
    });
    expect(result.current.isLoaded).toBe(true);

    rerender({ enabled: false });
    expect({
      isLoaded: result.current.isLoaded,
      value: result.current.value,
    }).toStrictEqual({ isLoaded: true, value: 'first' });

    rerender({ enabled: true });
    expect({
      isLoaded: result.current.isLoaded,
      loadError: result.current.loadError,
      value: result.current.value,
    }).toStrictEqual({ isLoaded: false, loadError: false, value: 'first' });

    await act(async () => {
      secondLoad.resolve('fresh');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.value).toBe('fresh');
    });
    expect(result.current.isLoaded).toBe(true);
    unmount();
  });

  it('cancels a pending initial retry across hide/show and gives the next enable its own retry', async () => {
    vi.useFakeTimers();
    try {
      const load = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('first failure'))
        .mockRejectedValueOnce(new Error('second failure'))
        .mockResolvedValueOnce('recovered');
      const { result, rerender, unmount } = renderHook(
        ({ enabled }: { readonly enabled: boolean }) =>
          useWatchedStorage({ enabled, getWatchKeys, initialValue: 'initial', load }),
        { initialProps: { enabled: true } }
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      rerender({ enabled: false });
      await act(async () => {
        await Promise.resolve();
      });
      rerender({ enabled: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(load).toHaveBeenCalledTimes(2);

      // The original retry timer fires at t=1000 and must not start another load.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect({
        calls: load.mock.calls.length,
        loadError: result.current.loadError,
      }).toStrictEqual({ calls: 2, loadError: false });

      // The re-enabled attempt scheduled its own retry at t=1500.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect({
        calls: load.mock.calls.length,
        isLoaded: result.current.isLoaded,
        value: result.current.value,
      }).toStrictEqual({ calls: 3, isLoaded: true, value: 'recovered' });
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
