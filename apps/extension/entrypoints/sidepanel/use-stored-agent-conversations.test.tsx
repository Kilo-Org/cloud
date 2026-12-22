/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-lines, no-non-null-assertion, promise/avoid-new, react/globals, require-await, unicorn/no-useless-undefined, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-called-with, vitest/prefer-import-in-mock -- test fixture constraints */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storageMocks = vi.hoisted(() => ({
  getItem: vi.fn(),
  removeItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('#imports', () => ({ storage: storageMocks }));

import { setAccountScope } from '@/src/shared/account-scope';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import {
  updateStoredConversationEvents,
  useStoredAgentConversations,
} from './agent-conversation-storage';

const mockGetItem = storageMocks.getItem;
const mockRemoveItem = storageMocks.removeItem;
const mockSetItem = storageMocks.setItem;

const conversationKey = 'local:kiloAgentConversations';
const legacyKey = 'local:kiloAgentConversation';

let hook: ReturnType<typeof useStoredAgentConversations> | undefined;
let beforeFlush: ((isUnmounting: boolean) => StoredAgentConversationStore | undefined) | undefined;

const Harness = (): null => {
  hook = useStoredAgentConversations(() => [], beforeFlush);
  return null;
};

const renderHook = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  );
};

describe('useStoredAgentConversations persistence', () => {
  beforeEach(() => {
    setAccountScope(null);
    beforeFlush = undefined;
    hook = undefined;
    mockGetItem.mockReset();
    mockRemoveItem.mockReset();
    mockSetItem.mockReset();
  });

  it('catches storage write rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockRejectedValue(new Error('write failed'));
    mockRemoveItem.mockResolvedValue(undefined);

    try {
      renderHook();
      await waitFor(() => {
        expect(mockSetItem).toHaveBeenCalled();
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandled).toStrictEqual([]);
      expect(mockRemoveItem).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('catches storage remove rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockGetItem.mockImplementation(key =>
      Promise.resolve(
        key === legacyKey
          ? [{ id: 'legacy', role: 'user', text: 'hi', type: 'message' }]
          : undefined
      )
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockRejectedValue(new Error('remove failed'));

    try {
      renderHook();
      await waitFor(() => {
        expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandled).toStrictEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('removes the legacy key once after a migrated store persists', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === legacyKey ? [] : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledWith(conversationKey, expect.anything());
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
    });
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);
  });

  it('never removes a legacy key that did not exist', async () => {
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalled();
    });
    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('skips legacy cleanup when the account scope changes during a write', async () => {
    let resolveSet: (() => void) | undefined;
    const accountAKey = `${conversationKey}:account-a`;
    const accountALegacyKey = `${legacyKey}:account-a`;
    setAccountScope('account-a');
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === accountALegacyKey ? [] : undefined)
    );
    mockSetItem.mockReturnValue(
      new Promise<void>(resolve => {
        resolveSet = resolve;
      })
    );
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledWith(accountAKey, expect.anything());
    });
    setAccountScope('account-b');
    resolveSet?.();
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mockSetItem).toHaveBeenCalledTimes(1);
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('retries legacy cleanup on the next store update after removeItem rejects', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === legacyKey ? [] : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockRejectedValueOnce(new Error('remove failed')).mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledTimes(2);
    });
  });

  it('serializes writes so a newer snapshot persists after an in-flight write', async () => {
    let resolveFirstWrite: (() => void) | undefined;
    let setCalls = 0;
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockImplementation(() => {
      setCalls += 1;
      if (setCalls === 1) {
        return new Promise<void>(resolve => {
          resolveFirstWrite = resolve;
        });
      }
      return Promise.resolve();
    });
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'newer' }));
    });
    expect(mockSetItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstWrite?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'newer' })
    );
  });

  it('coalesces intermediate streaming updates while a write is in flight', async () => {
    let resolveFirstWrite: (() => void) | undefined;
    let setCalls = 0;
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockImplementation(() => {
      setCalls += 1;
      if (setCalls === 1) {
        return new Promise<void>(resolve => {
          resolveFirstWrite = resolve;
        });
      }
      return Promise.resolve();
    });
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'intermediate-1' }));
    });
    expect(mockSetItem).toHaveBeenCalledTimes(1);
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'intermediate-2' }));
    });
    expect(mockSetItem).toHaveBeenCalledTimes(1);
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'latest' }));
    });
    expect(mockSetItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstWrite?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'latest' })
    );
  });

  it('coalesces a rapid burst of store updates into one trailing write', async () => {
    let resolveFirstWrite: (() => void) | undefined;
    let setCalls = 0;
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockImplementation(() => {
      setCalls += 1;
      if (setCalls === 1) {
        return new Promise<void>(resolve => {
          resolveFirstWrite = resolve;
        });
      }
      return Promise.resolve();
    });
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      resolveFirstWrite?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      await act(async () => {
        hook![1](previous => ({ ...previous, activeConversationId: 'burst-1' }));
        await vi.advanceTimersByTimeAsync(10);
      });
      await act(async () => {
        hook![1](previous => ({ ...previous, activeConversationId: 'burst-2' }));
        await vi.advanceTimersByTimeAsync(10);
      });
      await act(async () => {
        hook![1](previous => ({ ...previous, activeConversationId: 'burst-3' }));
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(mockSetItem).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(mockSetItem).toHaveBeenCalledTimes(2);
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'burst-3' })
    );
  });

  it('flushes prepared streaming text on pagehide, visibility hidden, and unmount', async () => {
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);
    let preparedStore: StoredAgentConversationStore | undefined;
    const unmountReasons: boolean[] = [];
    beforeFlush = isUnmounting => {
      unmountReasons.push(isUnmounting);
      return preparedStore;
    };

    const rendered = renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();
    preparedStore = { ...hook![0], activeConversationId: 'streamed' };

    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'streamed' })
    );

    mockSetItem.mockClear();
    preparedStore = { ...hook![0], activeConversationId: 'hidden' };
    const visibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(mockSetItem).toHaveBeenCalledTimes(1);
      });
    } finally {
      if (visibilityState === undefined) {
        Reflect.deleteProperty(document, 'visibilityState');
      } else {
        Object.defineProperty(document, 'visibilityState', visibilityState);
      }
    }
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'hidden' })
    );

    mockSetItem.mockClear();
    preparedStore = { ...hook![0], activeConversationId: 'unmounted' };
    await act(async () => {
      rendered.unmount();
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'unmounted' })
    );
    expect(unmountReasons).toStrictEqual([false, false, true]);
  });

  it('flushes pending writes on unload even without user conversation content', async () => {
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    const rendered = renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();

    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const visibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      try {
        await act(async () => {
          hook![1](previous => ({ ...previous, activeConversationId: 'hidden' }));
        });
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mockSetItem.mock.calls).toStrictEqual([
          [conversationKey, expect.objectContaining({ activeConversationId: 'hidden' })],
        ]);

        mockSetItem.mockClear();
        await act(async () => {
          hook![1](previous => ({ ...previous, activeConversationId: 'pagehide' }));
        });
        await act(async () => {
          globalThis.dispatchEvent(new Event('pagehide'));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mockSetItem.mock.calls).toStrictEqual([
          [conversationKey, expect.objectContaining({ activeConversationId: 'pagehide' })],
        ]);

        mockSetItem.mockClear();
        await act(async () => {
          hook![1](current => ({ ...current, conversations: [] }));
        });
        await act(async () => {
          globalThis.dispatchEvent(new Event('pagehide'));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mockSetItem.mock.calls).toStrictEqual([
          [conversationKey, expect.objectContaining({ conversations: [] })],
        ]);
      } finally {
        if (visibilityState === undefined) {
          Reflect.deleteProperty(document, 'visibilityState');
        } else {
          Object.defineProperty(document, 'visibilityState', visibilityState);
        }
      }
    } finally {
      vi.useRealTimers();
    }
    await act(async () => {
      rendered.unmount();
    });
  });

  it('flushes a pending write queued inside the cooldown when unmounting', async () => {
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    const rendered = renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();

    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      await act(async () => {
        hook![1](previous => ({ ...previous, activeConversationId: 'unmount-pending' }));
      });
      expect(mockSetItem).not.toHaveBeenCalled();

      await act(async () => {
        rendered.unmount();
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem).toHaveBeenLastCalledWith(
      conversationKey,
      expect.objectContaining({ activeConversationId: 'unmount-pending' })
    );
  });

  it('refuses to flush a loaded store after the account scope changes', async () => {
    const accountAKey = `${conversationKey}:account-a`;
    setAccountScope('account-a');
    mockGetItem.mockResolvedValue(undefined);
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);
    beforeFlush = () => hook![0];

    const rendered = renderHook();
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledWith(accountAKey, expect.anything());
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();
    mockRemoveItem.mockClear();

    await act(async () => {
      hook![1](current =>
        updateStoredConversationEvents(current, current.activeConversationId, events => [
          ...events,
          { id: 'later', role: 'assistant', text: 'late reply', type: 'message' },
        ])
      );
    });
    setAccountScope(null);
    await act(async () => {
      rendered.unmount();
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mockSetItem).not.toHaveBeenCalled();
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });
});
