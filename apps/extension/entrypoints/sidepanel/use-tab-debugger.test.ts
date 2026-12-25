/* eslint-disable id-length, jest/no-hooks, jest/no-untyped-mock-factory, max-lines, vitest/max-expects, vitest/prefer-called-once, vitest/prefer-import-in-mock -- module-state mocks mirror the extension browser event surfaces; hooks install fake timers per case; prefer-called-once conflicts with prefer-called-times */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const makeEventSource = () => {
    const listeners = new Set<(...args: unknown[]) => void>();
    const api = {
      addListener: (listener: (...args: unknown[]) => void) => {
        listeners.add(listener);
      },
      removeListener: (listener: (...args: unknown[]) => void) => {
        listeners.delete(listener);
      },
    };

    return {
      api,
      emit: (...args: unknown[]) => {
        for (const listener of listeners) {
          listener(...args);
        }
      },
      listeners,
    };
  };

  return {
    events: {
      onActivated: makeEventSource(),
      onAttached: makeEventSource(),
      onCreated: makeEventSource(),
      onDetached: makeEventSource(),
      onRemoved: makeEventSource(),
      onReplaced: makeEventSource(),
      onUpdated: makeEventSource(),
    },
    query:
      vi.fn<
        (queryInfo: {
          readonly active: true;
          readonly currentWindow: true;
        }) => Promise<readonly { readonly id?: number | undefined }[]>
      >(),
    sendMessage: vi.fn<(request: unknown) => Promise<unknown>>(),
    sendTabDebuggerMessage: vi.fn(),
  };
});

vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: (request: unknown) => fixture.sendMessage(request) },
    tabs: {
      onActivated: fixture.events.onActivated.api,
      onAttached: fixture.events.onAttached.api,
      onCreated: fixture.events.onCreated.api,
      onDetached: fixture.events.onDetached.api,
      onRemoved: fixture.events.onRemoved.api,
      onReplaced: fixture.events.onReplaced.api,
      onUpdated: fixture.events.onUpdated.api,
      query: (queryInfo: { active: true; currentWindow: true }) => fixture.query(queryInfo),
    },
  },
  storage: { getItem: vi.fn(), setItem: vi.fn() },
}));

vi.mock(import('./tab-debugger-transport'), async importOriginal => {
  const actual = await importOriginal();
  fixture.sendTabDebuggerMessage.mockImplementation(actual.sendTabDebuggerMessage);
  return { ...actual, sendTabDebuggerMessage: fixture.sendTabDebuggerMessage };
});

// eslint-disable-next-line import/first
import { LIST_INSPECTABLE_TABS_MESSAGE } from '@/src/shared/tab-debugger';
// eslint-disable-next-line import/first
import { getActiveTabId, useTabDebugger } from './use-tab-debugger';

const okResponse = {
  ok: true,
  tabs: [{ id: 1, title: 'One', url: 'https://one.test' }],
  type: LIST_INSPECTABLE_TABS_MESSAGE,
} as const;

const createTestQueryClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

const createWrapper = (queryClient = createTestQueryClient()) =>
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };

describe('active tab id lookup', () => {
  it('returns the active tab id when the query yields a numeric id', async () => {
    const tabsApi = {
      query: vi.fn().mockResolvedValue([{ id: 42 }]),
    };

    await expect(getActiveTabId(tabsApi)).resolves.toBe(42);
    expect(tabsApi.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  it('returns undefined when the query yields no active tab', async () => {
    const tabsApi = {
      query: vi.fn().mockResolvedValue([]),
    };

    await expect(getActiveTabId(tabsApi)).resolves.toBeUndefined();
  });

  it('returns undefined when the active tab id is not a number', async () => {
    const tabsApi = {
      query: vi.fn().mockResolvedValue([{ id: 'not-a-number' }]),
    };

    await expect(getActiveTabId(tabsApi)).resolves.toBeUndefined();
  });

  it('returns undefined when the query rejects', async () => {
    const tabsApi = {
      query: vi.fn().mockRejectedValue(new Error('tabs.query failed')),
    };

    await expect(getActiveTabId(tabsApi)).resolves.toBeUndefined();
  });
});

describe('useTabDebugger hook', () => {
  beforeEach(() => {
    for (const event of Object.values(fixture.events)) {
      event.listeners.clear();
    }

    fixture.sendMessage.mockReset().mockResolvedValue(okResponse);
    fixture.query.mockReset().mockResolvedValue([{ id: 1 }]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not poll after the initial load while no tab events fire', async () => {
    vi.useFakeTimers();
    fixture.sendTabDebuggerMessage.mockClear();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);
    expect(fixture.sendTabDebuggerMessage).toHaveBeenCalledWith(
      { type: LIST_INSPECTABLE_TABS_MESSAGE },
      'Failed to load tabs.'
    );
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('fetches the tab list and active tab concurrently', async () => {
    const resolvers: ((value: unknown) => void)[] = [];
    // eslint-disable-next-line promise/avoid-new -- deferred promise keeps the pending IPC call observable
    const pendingMessage = new Promise(resolve => {
      resolvers.push(resolve);
    });
    fixture.sendMessage.mockReturnValue(pendingMessage);

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });

    await act(async () => {
      await Promise.resolve();
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    resolvers[0]?.(okResponse);
    await act(async () => {
      await pendingMessage;
    });
    unmount();
  });

  it('debounces burst tab events into a single invalidation', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onCreated.emit(2);
    fixture.events.onUpdated.emit(2, { title: 'Two' });
    fixture.events.onUpdated.emit(2, { url: 'https://two.test' });
    fixture.events.onUpdated.emit(2, { status: 'complete' });
    fixture.events.onRemoved.emit(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(99);
    });
    expect(fixture.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('ignores cosmetic tab updates', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onUpdated.emit(1, {
      audible: true,
      favIconUrl: 'https://one.test/favicon.ico',
      mutedInfo: { muted: true },
      pinned: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fixture.sendMessage).not.toHaveBeenCalled();
    expect(fixture.query).not.toHaveBeenCalled();
    unmount();
  });

  it('removes listeners and cancels pending debounce timers on unmount', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onCreated.emit(2);
    unmount();

    for (const event of Object.values(fixture.events)) {
      expect(event.listeners.size).toBe(0);
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fixture.sendMessage).not.toHaveBeenCalled();
    expect(fixture.query).not.toHaveBeenCalled();
  });

  it('ignores status-only tab updates', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onUpdated.emit(1, { status: 'loading' });
    fixture.events.onUpdated.emit(1, { status: 'complete' });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fixture.sendMessage).not.toHaveBeenCalled();
    expect(fixture.query).not.toHaveBeenCalled();
    unmount();
  });

  it('refreshes tabs and activeTabId through the debounced query invalidation on activation', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.activeTabId).toBe(1);
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    const freshTabs = [{ id: 2, title: 'Two', url: 'https://two.test' }];
    fixture.sendMessage.mockResolvedValue({
      ok: true,
      tabs: freshTabs,
      type: LIST_INSPECTABLE_TABS_MESSAGE,
    });
    fixture.query.mockResolvedValue([{ id: 2 }]);
    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onActivated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    expect(result.current.activeTabId).toBe(2);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    unmount();
  });

  it('coalesces activation with structural tab events into one invalidation', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    fixture.events.onActivated.emit(2);
    fixture.events.onCreated.emit(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('detaches listeners and performs no work while disabled', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger({ enabled: false }), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    for (const event of Object.values(fixture.events)) {
      expect(event.listeners.size).toBe(0);
    }

    expect(fixture.sendMessage).not.toHaveBeenCalled();
    expect(fixture.query).not.toHaveBeenCalled();
    expect(result.current.inspectableTabs).toStrictEqual([]);
    unmount();
  });

  it('cancels pending debounce timers and refreshes once when re-enabled', async () => {
    vi.useFakeTimers();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    const { rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }),
      { initialProps: { enabled: true }, wrapper: createWrapper(queryClient) }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);

    fixture.events.onCreated.emit(2);
    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    for (const event of Object.values(fixture.events)) {
      expect(event.listeners.size).toBe(0);
    }

    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(fixture.events.onCreated.listeners.size).toBe(1);
    unmount();
  });

  it('clears stale tabs and reports the error when a refetch fails', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);
    expect(result.current.tabDebuggerError).toBeUndefined();

    fixture.sendMessage.mockRejectedValueOnce(new Error('tab lookup failed'));
    fixture.events.onCreated.emit(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(result.current.inspectableTabs).toStrictEqual([]);
    expect(result.current.tabDebuggerError).toBe('tab lookup failed');
    unmount();
  });

  it('hides cached tabs until the re-enable refetch resolves even when data is unchanged and timers are frozen', async () => {
    vi.useFakeTimers();

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }),
      { initialProps: { enabled: true }, wrapper: createWrapper() }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual([]);

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(1);
    expect(queryResolvers).toHaveLength(1);
    expect(result.current.inspectableTabs).toStrictEqual([]);
    expect(result.current.isLoadingTabs).toBe(true);

    await act(async () => {
      messageResolvers[0]?.(okResponse);
      queryResolvers[0]?.([{ id: 1 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);
    expect(result.current.activeTabId).toBe(1);
    expect(result.current.isLoadingTabs).toBe(false);
    unmount();
  });

  it('refreshes a pre-disable fetch instead of committing its stale snapshot after re-enable', async () => {
    vi.useFakeTimers();

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }),
      { initialProps: { enabled: true }, wrapper: createWrapper() }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    fixture.events.onCreated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(messageResolvers).toHaveLength(1);
    expect(queryResolvers).toHaveLength(1);

    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const staleTabs = [{ id: 99, title: 'Closed', url: 'https://closed.test' }];
    await act(async () => {
      messageResolvers[0]?.({
        ok: true,
        tabs: staleTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[0]?.([{ id: 99 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(2);
    expect(queryResolvers).toHaveLength(2);

    const freshTabs = [{ id: 2, title: 'Fresh', url: 'https://fresh.test' }];
    await act(async () => {
      messageResolvers[1]?.({
        ok: true,
        tabs: freshTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[1]?.([{ id: 2 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(result.current.activeTabId).toBe(2);
    unmount();
  });

  it('exposes fresh tabs when a remount reuses a populated query cache', async () => {
    vi.useFakeTimers();

    const queryClient = createTestQueryClient();
    const wrapper = createWrapper(queryClient);

    const first = renderHook(() => useTabDebugger(), { wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(first.result.current.inspectableTabs).toStrictEqual(okResponse.tabs);
    first.unmount();

    const freshTabs = [{ id: 2, title: 'Fresh', url: 'https://fresh.test' }];
    fixture.sendMessage.mockReset().mockResolvedValue({
      ok: true,
      tabs: freshTabs,
      type: LIST_INSPECTABLE_TABS_MESSAGE,
    });
    fixture.query.mockReset().mockResolvedValue([{ id: 2 }]);

    const second = renderHook(({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }), {
      initialProps: { enabled: false },
      wrapper,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    second.rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(second.result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(second.result.current.activeTabId).toBe(2);
    expect(second.result.current.isLoadingTabs).toBe(false);
    second.unmount();
  });

  it('retries with the current generation when a pre-disable fetch rejects after re-enable', async () => {
    vi.useFakeTimers();

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }),
      { initialProps: { enabled: true }, wrapper: createWrapper() }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageRejecters: ((reason: unknown) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps the pending IPC call observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps the pending IPC call observable
        new Promise((_resolve, reject) => {
          messageRejecters.push(reject);
        })
    );

    fixture.events.onCreated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(messageRejecters).toHaveLength(1);

    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const freshTabs = [{ id: 2, title: 'Fresh', url: 'https://fresh.test' }];
    fixture.sendMessage.mockResolvedValue({
      ok: true,
      tabs: freshTabs,
      type: LIST_INSPECTABLE_TABS_MESSAGE,
    });
    fixture.query.mockResolvedValue([{ id: 2 }]);

    await act(async () => {
      messageRejecters[0]?.(new Error('stale failure'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(result.current.activeTabId).toBe(2);
    expect(result.current.tabDebuggerError).toBeUndefined();
    expect(result.current.isLoadingTabs).toBe(false);
    unmount();
  });

  it('invalidates instead of resurrecting stale tabs when onActivated fires after a failed refetch', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockRejectedValueOnce(new Error('tab lookup failed'));
    fixture.events.onCreated.emit(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(result.current.inspectableTabs).toStrictEqual([]);
    expect(result.current.tabDebuggerError).toBe('tab lookup failed');

    fixture.sendMessage.mockClear();
    fixture.query.mockResolvedValue([{ id: 2 }]);
    fixture.sendMessage.mockRejectedValueOnce(new Error('still failing'));

    fixture.events.onActivated.emit(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.current.inspectableTabs).toStrictEqual([]);
    expect(result.current.tabDebuggerError).toBe('still failing');
    unmount();
  });

  it('does not retry a pre-unmount in-flight fetch after unmount', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    fixture.events.onCreated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(messageResolvers).toHaveLength(1);

    unmount();

    await act(async () => {
      messageResolvers[0]?.(okResponse);
      queryResolvers[0]?.([{ id: 1 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(1);
    expect(queryResolvers).toHaveLength(1);
  });

  it('refreshes when activation fires during an in-flight initial snapshot fetch', async () => {
    vi.useFakeTimers();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(1);
    expect(queryResolvers).toHaveLength(1);

    fixture.events.onActivated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(messageResolvers).toHaveLength(1);

    const staleTabs = [{ id: 1, title: 'Stale', url: 'https://stale.test' }];
    await act(async () => {
      messageResolvers[0]?.({
        ok: true,
        tabs: staleTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[0]?.([{ id: 1 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(2);
    expect(queryResolvers).toHaveLength(2);
    expect(result.current.inspectableTabs).toStrictEqual([]);
    expect(result.current.isLoadingTabs).toBe(true);

    const freshTabs = [{ id: 2, title: 'Fresh', url: 'https://fresh.test' }];
    await act(async () => {
      messageResolvers[1]?.({
        ok: true,
        tabs: freshTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[1]?.([{ id: 2 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(result.current.activeTabId).toBe(2);
    expect(result.current.isLoadingTabs).toBe(false);
    unmount();
  });

  it('keeps the latest activation when an older in-flight snapshot resolves late', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.activeTabId).toBe(1);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    fixture.events.onActivated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(messageResolvers).toHaveLength(1);

    fixture.events.onActivated.emit(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(messageResolvers).toHaveLength(1);
    expect(queryResolvers).toHaveLength(1);

    const staleTabs = [{ id: 2, title: 'Two', url: 'https://two.test' }];
    await act(async () => {
      messageResolvers[0]?.({
        ok: true,
        tabs: staleTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[0]?.([{ id: 2 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageResolvers).toHaveLength(2);
    expect(queryResolvers).toHaveLength(2);
    expect(result.current.activeTabId).toBe(1);
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    const freshTabs = [{ id: 3, title: 'Three', url: 'https://three.test' }];
    await act(async () => {
      messageResolvers[1]?.({
        ok: true,
        tabs: freshTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[1]?.([{ id: 3 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(fixture.query).toHaveBeenCalledTimes(2);
    expect(result.current.activeTabId).toBe(3);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    unmount();
  });

  it('keeps a single snapshot refresh in flight across repeated tab invalidations', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          messageResolvers.push(resolve);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    fixture.events.onActivated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    fixture.events.onCreated.emit(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fixture.events.onUpdated.emit(3, { title: 'Three' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fixture.events.onRemoved.emit(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    const staleTabs = [{ id: 2, title: 'Two', url: 'https://two.test' }];
    await act(async () => {
      messageResolvers[0]?.({
        ok: true,
        tabs: staleTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[0]?.([{ id: 2 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(fixture.query).toHaveBeenCalledTimes(2);

    const freshTabs = [{ id: 3, title: 'Three', url: 'https://three.test' }];
    await act(async () => {
      messageResolvers[1]?.({
        ok: true,
        tabs: freshTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[1]?.([{ id: 3 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(fixture.query).toHaveBeenCalledTimes(2);
    expect(result.current.activeTabId).toBe(3);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    unmount();
  });

  it('coalesces repeated tab invalidations when an in-flight refresh rejects', async () => {
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const messageResolvers: ((value: unknown) => void)[] = [];
    const messageRejecters: ((reason: unknown) => void)[] = [];
    const queryResolvers: ((value: readonly { readonly id?: number }[]) => void)[] = [];
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.sendMessage.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise((resolve, reject) => {
          messageResolvers.push(resolve);
          messageRejecters.push(reject);
        })
    );
    // eslint-disable-next-line vitest/prefer-mock-return-shorthand -- deferred promise keeps pending lookups observable
    fixture.query.mockImplementation(
      () =>
        // eslint-disable-next-line promise/avoid-new -- deferred promise keeps pending lookups observable
        new Promise(resolve => {
          queryResolvers.push(resolve);
        })
    );

    fixture.events.onActivated.emit(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    fixture.events.onCreated.emit(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(fixture.query).toHaveBeenCalledTimes(1);

    await act(async () => {
      messageRejecters[0]?.(new Error('stale tab lookup failed'));
      queryResolvers[0]?.([{ id: 2 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(messageRejecters).toHaveLength(2);
    expect(queryResolvers).toHaveLength(2);

    const freshTabs = [{ id: 3, title: 'Three', url: 'https://three.test' }];
    await act(async () => {
      messageResolvers[1]?.({
        ok: true,
        tabs: freshTabs,
        type: LIST_INSPECTABLE_TABS_MESSAGE,
      });
      queryResolvers[1]?.([{ id: 3 }]);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(2);
    expect(fixture.query).toHaveBeenCalledTimes(2);
    expect(result.current.activeTabId).toBe(3);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(result.current.tabDebuggerError).toBeUndefined();
    unmount();
  });

  it('does not stay hidden when the tab query resets after a re-enable refresh', async () => {
    vi.useFakeTimers();

    const queryClient = createTestQueryClient();
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useTabDebugger({ enabled }),
      { initialProps: { enabled: true }, wrapper: createWrapper(queryClient) }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);

    fixture.sendMessage.mockClear();
    fixture.query.mockClear();

    const freshTabs = [{ id: 3, title: 'Reset', url: 'https://reset.test' }];
    fixture.sendMessage.mockResolvedValue({
      ok: true,
      tabs: freshTabs,
      type: LIST_INSPECTABLE_TABS_MESSAGE,
    });
    fixture.query.mockResolvedValue([{ id: 3 }]);

    await act(async () => {
      await queryClient.resetQueries();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.current.inspectableTabs).toStrictEqual(freshTabs);
    expect(result.current.activeTabId).toBe(3);
    expect(result.current.isLoadingTabs).toBe(false);
    unmount();
  });
});
