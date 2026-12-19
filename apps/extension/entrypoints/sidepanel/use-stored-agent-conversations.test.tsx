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
const storedConversationStore = {
  activeConversationId: 'stored',
  conversations: [
    {
      events: [{ id: 'event-1', role: 'user', text: 'hi', type: 'message' }],
      id: 'stored',
      title: 'Stored',
    },
  ],
  openConversationIds: ['stored'],
};

const streamingConversationStore = {
  activeConversationId: 'stored',
  conversations: [
    {
      events: [{ id: 'assistant-1', role: 'assistant', text: '', type: 'message' }],
      id: 'stored',
      title: 'Stored',
    },
  ],
  openConversationIds: ['stored'],
};

const setAssistantText = (store: StoredAgentConversationStore, text: string) =>
  updateStoredConversationEvents(store, 'stored', events =>
    events.map(event =>
      event.id === 'assistant-1' && event.type === 'message' ? { ...event, text } : event
    )
  );

let hook: ReturnType<typeof useStoredAgentConversations> | undefined;

const Harness = (): null => {
  hook = useStoredAgentConversations(() => []);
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

  it('skips reading the legacy key when a persisted conversation store exists', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === conversationKey ? storedConversationStore : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledWith(legacyKey);
    });
    expect(mockGetItem).toHaveBeenCalledTimes(1);
    expect(mockGetItem).toHaveBeenCalledWith(conversationKey);
    expect(mockGetItem).not.toHaveBeenCalledWith(legacyKey);
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);
  });

  it('retries lingering legacy cleanup for a persisted store when removal fails', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === conversationKey ? storedConversationStore : undefined)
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
    expect(mockGetItem).not.toHaveBeenCalledWith(legacyKey);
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

  it('refuses to flush a loaded store under another scope after an account switch', async () => {
    const accountAKey = `${conversationKey}:account-a`;
    const accountALegacyKey = `${legacyKey}:account-a`;
    setAccountScope('account-a');
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === accountAKey ? streamingConversationStore : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    const rendered = renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledWith(accountALegacyKey);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();
    mockRemoveItem.mockClear();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'before sign-out'));
    });
    setAccountScope(null);
    rendered.unmount();
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mockSetItem).not.toHaveBeenCalled();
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

  it('keeps streaming deltas in memory until an explicit flush writes once', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === conversationKey ? streamingConversationStore : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(mockRemoveItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'partial'));
      hook![4](current => setAssistantText(current, 'partial final'));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItem).not.toHaveBeenCalled();
    expect(hook![0].conversations[0]!.events[0]).toStrictEqual({
      id: 'assistant-1',
      role: 'assistant',
      text: 'partial final',
      type: 'message',
    });

    await act(async () => {
      hook![5]();
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem.mock.calls[0]?.[1]).toStrictEqual(
      expect.objectContaining({
        conversations: [
          expect.objectContaining({
            events: [
              expect.objectContaining({
                id: 'assistant-1',
                role: 'assistant',
                text: 'partial final',
                type: 'message',
              }),
            ],
          }),
        ],
      })
    );
  });

  it('does not write on a clean flush and absorbs transient deltas into durable writes', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === conversationKey ? streamingConversationStore : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();

    await act(async () => {
      hook![5]();
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItem).not.toHaveBeenCalled();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'streamed'));
    });
    await act(async () => {
      hook![1](current => ({ ...current, activeConversationId: 'stored' }));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem.mock.calls[0]?.[1]).toStrictEqual(
      expect.objectContaining({
        conversations: [
          expect.objectContaining({
            events: [
              expect.objectContaining({ id: 'assistant-1', text: 'streamed', type: 'message' }),
            ],
          }),
        ],
      })
    );
  });

  it('flushes transient deltas on pagehide and unmount', async () => {
    mockGetItem.mockImplementation((key: string) =>
      Promise.resolve(key === conversationKey ? streamingConversationStore : undefined)
    );
    mockSetItem.mockResolvedValue(undefined);
    mockRemoveItem.mockResolvedValue(undefined);

    const rendered = renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    mockSetItem.mockClear();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'before pagehide'));
    });
    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(() => {
      expect(mockSetItem).toHaveBeenCalledTimes(1);
    });
    expect(mockSetItem.mock.calls[0]?.[1]).toStrictEqual(
      expect.objectContaining({
        conversations: [
          expect.objectContaining({
            events: [expect.objectContaining({ text: 'before pagehide' })],
          }),
        ],
      })
    );
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    mockSetItem.mockClear();
    await act(async () => {
      hook![4](current => setAssistantText(current, 'before unmount'));
    });
    rendered.unmount();
    expect(mockSetItem).toHaveBeenCalledTimes(1);
    expect(mockSetItem.mock.calls[0]?.[1]).toStrictEqual(
      expect.objectContaining({
        conversations: [
          expect.objectContaining({
            events: [expect.objectContaining({ text: 'before unmount' })],
          }),
        ],
      })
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
});
