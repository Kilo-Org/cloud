/* eslint-disable id-length, jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-called-once, vitest/prefer-import-in-mock -- module-state mocks mirror the extension browser event surfaces; hooks install fake timers per case; prefer-called-once conflicts with prefer-called-times */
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

// eslint-disable-next-line import/first
import { EVAL_TAB_MESSAGE, LIST_INSPECTABLE_TABS_MESSAGE } from '@/src/shared/tab-debugger';
// eslint-disable-next-line import/first
import { getActiveTabId, useTabDebugger } from './use-tab-debugger';

const okResponse = {
  ok: true,
  tabs: [{ id: 1, title: 'One', url: 'https://one.test' }],
  type: LIST_INSPECTABLE_TABS_MESSAGE,
} as const;

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };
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

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(result.current.inspectableTabs).toStrictEqual(okResponse.tabs);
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

  it('reports a wrong-typed response as an error', async () => {
    fixture.sendMessage.mockResolvedValueOnce({
      ok: true,
      result: { ok: true, value: 1 },
      type: EVAL_TAB_MESSAGE,
    });

    const { result, unmount } = renderHook(() => useTabDebugger(), { wrapper: createWrapper() });

    await vi.waitFor(() => {
      expect(result.current.tabDebuggerError).toBe(
        'Extension background returned the wrong response.'
      );
    });
    expect(result.current.inspectableTabs).toStrictEqual([]);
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
});
