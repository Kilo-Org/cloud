// @vitest-environment jsdom
/* eslint-disable import/first, promise/avoid-new -- controlled fixture for out-of-order resolution */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#imports', () => ({
  storage: {
    watch: vi.fn(),
  },
}));

import { storage } from '#imports';
import { useWatchedStorage } from './use-watched-storage';

const watchMock = vi.mocked(storage.watch);

const KEYS = ['local:test-a', 'local:test-b'] as const;
const INITIAL_VALUE = { items: [] as string[] };

const deferred = <TValue>() => {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>(res => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('useWatchedStorage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watchMock.mockReset();
    watchMock.mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads initially and exposes the loaded value', async () => {
    const load = vi.fn().mockResolvedValue({ items: ['a'] });

    const { result } = renderHook(() =>
      useWatchedStorage({ initialValue: INITIAL_VALUE, keys: KEYS, load })
    );

    expect(result.current.isLoaded).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.value).toStrictEqual({ items: ['a'] });
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.loadError).toBe(false);
  });

  it('retries a failed initial load once after 1000ms', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('first'))
      .mockResolvedValueOnce({ items: ['recovered'] });

    const { result } = renderHook(() =>
      useWatchedStorage({ initialValue: INITIAL_VALUE, keys: KEYS, load })
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.loadError).toBe(false);
    expect(result.current.isLoaded).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.value).toStrictEqual({ items: ['recovered'] });
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.loadError).toBe(false);
  });

  it('reports an error and retries only once when both initial attempts fail', async () => {
    const load = vi.fn().mockRejectedValue(new Error('boom'));

    const { result } = renderHook(() =>
      useWatchedStorage({ initialValue: INITIAL_VALUE, keys: KEYS, load })
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.loadError).toBe(true);
    expect(result.current.isLoaded).toBe(true);
  });

  it('refreshes on watch changes and suppresses stale responses', async () => {
    const calls: ReturnType<typeof deferred<{ items: string[] }>>[] = [];
    const load = vi.fn(() => {
      const next = deferred<{ items: string[] }>();
      calls.push(next);
      return next.promise;
    });

    const { result } = renderHook(() =>
      useWatchedStorage({ initialValue: INITIAL_VALUE, keys: KEYS, load })
    );

    expect(watchMock).toHaveBeenCalledTimes(2);
    const watchCall = watchMock.mock.calls[0];
    expect(watchCall?.[0]).toBe(KEYS[0]);
    const firstListener = watchCall?.[1] as (() => void) | undefined;

    await act(async () => {
      calls[0]?.resolve({ items: ['initial'] });
      await Promise.resolve();
    });
    expect(result.current.value).toStrictEqual({ items: ['initial'] });

    act(() => {
      firstListener?.();
    });
    act(() => {
      firstListener?.();
    });

    // Newest generation wins; the earlier superseded response is discarded.
    await act(async () => {
      calls[2]?.resolve({ items: ['latest'] });
      await Promise.resolve();
    });
    await act(async () => {
      calls[1]?.resolve({ items: ['stale'] });
      await Promise.resolve();
    });
    expect(result.current.value).toStrictEqual({ items: ['latest'] });
  });

  it('resets loading state on reload and unsubscribes on unmount', async () => {
    const load = vi.fn().mockResolvedValue({ items: ['value'] });
    const unwatchers = [vi.fn<() => void>(), vi.fn<() => void>()] as const;
    watchMock.mockReturnValueOnce(unwatchers[0]).mockReturnValueOnce(unwatchers[1]);

    const { result, unmount } = renderHook(() =>
      useWatchedStorage({ initialValue: INITIAL_VALUE, keys: KEYS, load })
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.isLoaded).toBe(true);

    act(() => {
      result.current.reload();
    });
    expect(result.current.isLoaded).toBe(false);
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.isLoaded).toBe(true);

    unmount();
    expect(unwatchers[0]).toHaveBeenCalledOnce();
    expect(unwatchers[1]).toHaveBeenCalledOnce();
  });
});
