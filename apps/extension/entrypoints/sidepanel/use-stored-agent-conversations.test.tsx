/* eslint-disable import/first, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-lines, no-non-null-assertion, promise/avoid-new, react/globals, require-await, unicorn/no-useless-undefined, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-called-with, vitest/prefer-import-in-mock -- test fixture constraints */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface StoredItem {
  readonly key: string;
  readonly value: unknown;
}

const storageMocks = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<unknown>>(),
  getItems: vi.fn<(keys: readonly string[]) => Promise<unknown>>(),
  removeItem: vi.fn<(key: string) => Promise<void>>(),
  removeItems: vi.fn<(keys: readonly string[]) => Promise<void>>(),
  setItem: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  setItems: vi.fn<(items: readonly StoredItem[]) => Promise<void>>(),
}));

vi.mock('#imports', () => ({ storage: storageMocks }));

import { conversationStoreAtom } from './agent-chat-atoms';
import { activeConversationIdAtom, conversationModeAtom } from './settings-dialog-state';
import { setAccountScope } from '@/src/shared/account-scope';
import {
  LEGACY_CONVERSATION_GREETING,
  getSortedStoredConversationHistory,
  openStoredConversation,
} from '@/src/shared/agent-conversation-tabs';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import { storedConversationIndexSchema } from './agent-conversation-schemas';
import {
  MAX_STORED_EVENTS_PER_CONVERSATION,
  createNextStoredConversation,
  deleteStoredConversation,
  updateStoredConversationEvents,
  updateStoredConversationSettings,
  useStoredAgentConversations,
} from './agent-conversation-storage';

const mockGetItem = storageMocks.getItem;
const mockGetItems = storageMocks.getItems;
const mockRemoveItem = storageMocks.removeItem;
const mockRemoveItems = storageMocks.removeItems;
const mockSetItem = storageMocks.setItem;
const mockSetItems = storageMocks.setItems;

const conversationKey = 'local:kiloAgentConversations';
const legacyKey = 'local:kiloAgentConversation';
const itemKey = (id: string, account: string | null = null): string =>
  account === null
    ? `local:kiloAgentConversationItem::${encodeURIComponent(id)}`
    : `local:kiloAgentConversationItem:${encodeURIComponent(account)}::${encodeURIComponent(id)}`;

let storedValues = new Map<string, unknown>();

const storedConversationStore: StoredAgentConversationStore = {
  activeConversationId: 'stored',
  conversations: [
    {
      events: [{ id: 'event-1', role: 'user', text: 'hi', type: 'message' }],
      id: 'stored',
      title: 'Stored',
      updatedAt: '2026-01-01T00:00:00.000Z',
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

const seedPartitionedStore = (
  store: StoredAgentConversationStore,
  account: string | null = null
): void => {
  storedValues.set(account === null ? conversationKey : `${conversationKey}:${account}`, {
    activeConversationId: store.activeConversationId,
    conversations: store.conversations.map(conversation => ({
      id: conversation.id,
      ...(conversation.mode === undefined ? {} : { mode: conversation.mode }),
      ...(conversation.model === undefined ? {} : { model: conversation.model }),
      ...(conversation.selectedTabId === undefined
        ? {}
        : { selectedTabId: conversation.selectedTabId }),
      ...(conversation.thinkingEffort === undefined
        ? {}
        : { thinkingEffort: conversation.thinkingEffort }),
      title: conversation.title,
      updatedAt: conversation.updatedAt,
    })),
    openConversationIds: store.openConversationIds,
    version: 2,
  });
  for (const conversation of store.conversations) {
    storedValues.set(itemKey(conversation.id, account), { events: conversation.events });
  }
};

const setAssistantText = (store: StoredAgentConversationStore, text: string) =>
  updateStoredConversationEvents(store, 'stored', events =>
    events.map(event =>
      event.id === 'assistant-1' && event.type === 'message' ? { ...event, text } : event
    )
  );

const setConversationText = (
  store: StoredAgentConversationStore,
  conversationId: string,
  text: string
) =>
  updateStoredConversationEvents(store, conversationId, events =>
    events.map(event =>
      event.type === 'message' && event.role === 'user' ? { ...event, text } : event
    )
  );

const writtenItems = (callIndex = -1): readonly StoredItem[] =>
  mockSetItems.mock.calls.at(callIndex)?.[0] ?? [];

const writtenKeys = (callIndex = -1): string[] => writtenItems(callIndex).map(item => item.key);

const removedKeys = (callIndex = -1): readonly string[] =>
  mockRemoveItems.mock.calls.at(callIndex)?.[0] ?? [];

let hook: ReturnType<typeof useStoredAgentConversations> | undefined;
let observeHook: ((state: ReturnType<typeof useStoredAgentConversations>) => void) | undefined;

const Harness = ({ enabled = true }: { readonly enabled?: boolean }): null => {
  hook = useStoredAgentConversations({ enabled });
  observeHook?.(hook);
  return null;
};

const renderHook = (enabled = true) => {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Harness enabled={enabled} />
    </QueryClientProvider>
  );
};

const waitForInitialSync = async (legacyCleanupKey = legacyKey): Promise<void> => {
  await waitFor(() => {
    expect(hook?.[2]).toBe(true);
  });
  await waitFor(() => {
    expect(mockRemoveItem).toHaveBeenCalledWith(legacyCleanupKey);
  });
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
};

const clearWrites = (): void => {
  mockSetItem.mockClear();
  mockSetItems.mockClear();
  mockRemoveItem.mockClear();
  mockRemoveItems.mockClear();
};

describe('useStoredAgentConversations persistence', () => {
  beforeEach(() => {
    setAccountScope(null);
    hook = undefined;
    storedValues = new Map();
    mockGetItem.mockReset();
    mockGetItems.mockReset();
    mockRemoveItem.mockReset();
    mockRemoveItems.mockReset();
    mockSetItem.mockReset();
    mockSetItems.mockReset();

    mockGetItem.mockImplementation(async (key: string) => storedValues.get(key) ?? null);
    mockGetItems.mockImplementation(async (keys: readonly string[]) =>
      keys.map(key => ({ key, value: storedValues.get(key) ?? null }))
    );
    mockSetItem.mockImplementation(async (key: string, value: unknown) => {
      storedValues.set(key, value);
    });
    mockSetItems.mockImplementation(
      async (items: readonly { readonly key: string; readonly value: unknown }[]) => {
        for (const { key, value } of items) {
          storedValues.set(key, value);
        }
      }
    );
    mockRemoveItem.mockImplementation(async (key: string) => {
      storedValues.delete(key);
    });
    mockRemoveItems.mockImplementation(async (keys: readonly string[]) => {
      for (const key of keys) {
        storedValues.delete(key);
      }
    });
  });

  it('catches storage write rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    mockSetItems.mockRejectedValue(new Error('write failed'));

    try {
      renderHook();
      await waitFor(() => {
        expect(mockSetItems).toHaveBeenCalled();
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
    storedValues.set(legacyKey, [{ id: 'legacy', role: 'user', text: 'hi', type: 'message' }]);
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
    storedValues.set(legacyKey, []);

    renderHook();
    await waitForInitialSync();
    expect(writtenKeys()).toContain(conversationKey);
    expect(mockRemoveItem).toHaveBeenCalledTimes(1);

    clearWrites();
    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItems).not.toHaveBeenCalled();
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('skips reading the legacy key when a persisted conversation store exists', async () => {
    storedValues.set(conversationKey, storedConversationStore);

    renderHook();
    await waitForInitialSync();

    const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
    expect({
      getItemCalls: mockGetItem.mock.calls,
      item: storedValues.get(itemKey('stored')),
      removeItemCalls: mockRemoveItem.mock.calls,
      storedIndex: {
        conversations: storedIndex.conversations.map(({ id, title }) => ({ id, title })),
        version: storedIndex.version,
      },
      writtenKeys: writtenKeys(),
    }).toStrictEqual({
      getItemCalls: [[conversationKey]],
      item: {
        events: [{ id: 'event-1', role: 'user', text: 'hi', type: 'message' }],
      },
      removeItemCalls: [[legacyKey]],
      storedIndex: {
        conversations: [{ id: 'stored', title: 'Stored' }],
        version: 2,
      },
      writtenKeys: [itemKey('stored'), conversationKey],
    });
    expect(storedIndex.conversations[0]).not.toHaveProperty('events');

    clearWrites();
    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect([mockSetItems.mock.calls.length, mockRemoveItem.mock.calls.length]).toStrictEqual([
      0, 0,
    ]);
  });

  it('retries lingering legacy cleanup for a persisted store when removal fails', async () => {
    storedValues.set(conversationKey, storedConversationStore);
    mockRemoveItem.mockRejectedValueOnce(new Error('remove failed'));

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
    renderHook();
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('skips legacy cleanup when the account scope changes during a write', async () => {
    let resolveSet: (() => void) | undefined;
    const accountAKey = `${conversationKey}:account-a`;
    const accountALegacyKey = `${legacyKey}:account-a`;
    setAccountScope('account-a');
    storedValues.set(accountALegacyKey, []);
    mockSetItems.mockReturnValue(
      new Promise<void>(resolve => {
        resolveSet = resolve;
      })
    );

    renderHook();
    await waitFor(() => {
      expect(writtenKeys()).toContain(accountAKey);
    });
    setAccountScope('account-b');
    resolveSet?.();
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mockSetItems).toHaveBeenCalledTimes(1);
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('refuses to flush a loaded store under another scope after an account switch', async () => {
    const accountAKey = `${conversationKey}:account-a`;
    const accountALegacyKey = `${legacyKey}:account-a`;
    setAccountScope('account-a');
    storedValues.set(accountAKey, streamingConversationStore);

    const rendered = renderHook();
    await waitForInitialSync(accountALegacyKey);
    clearWrites();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'before sign-out'));
    });
    setAccountScope(null);
    rendered.unmount();
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mockSetItems).not.toHaveBeenCalled();
    expect(mockRemoveItems).not.toHaveBeenCalled();
    expect(mockRemoveItem).not.toHaveBeenCalled();
  });

  it('retries legacy cleanup on the next store update after removeItem rejects', async () => {
    storedValues.set(legacyKey, []);
    mockRemoveItem.mockRejectedValueOnce(new Error('remove failed'));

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
    mockSetItems.mockImplementation(
      async (items: readonly { readonly key: string; readonly value: unknown }[]) => {
        setCalls += 1;
        if (setCalls === 1) {
          await new Promise<void>(resolve => {
            resolveFirstWrite = resolve;
          });
        }
        for (const { key, value } of items) {
          storedValues.set(key, value);
        }
      }
    );

    renderHook();
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'newer' }));
    });
    expect(mockSetItems).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstWrite?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(2);
    });
    expect(writtenItems().find(item => item.key === conversationKey)?.value).toMatchObject({
      activeConversationId: 'newer',
    });
  });

  it('keeps streaming deltas in memory until an explicit flush writes once', async () => {
    storedValues.set(conversationKey, streamingConversationStore);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'partial'));
      hook![4](current => setAssistantText(current, 'partial final'));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItems).not.toHaveBeenCalled();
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
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    expect(storedValues.get(itemKey('stored'))).toStrictEqual({
      events: [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'partial final',
          type: 'message',
        },
      ],
    });
  });

  it('does not write on a clean flush and absorbs transient deltas into durable writes', async () => {
    storedValues.set(conversationKey, streamingConversationStore);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![5]();
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItems).not.toHaveBeenCalled();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'streamed'));
    });
    await act(async () => {
      hook![1](current => ({ ...current, activeConversationId: 'stored' }));
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    expect(storedValues.get(itemKey('stored'))).toStrictEqual({
      events: [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'streamed',
          type: 'message',
        },
      ],
    });
  });

  it('flushes transient deltas on pagehide and unmount', async () => {
    storedValues.set(conversationKey, streamingConversationStore);

    const rendered = renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![4](current => setAssistantText(current, 'before pagehide'));
    });
    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    expect(storedValues.get(itemKey('stored'))).toStrictEqual({
      events: [expect.objectContaining({ text: 'before pagehide' })],
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    clearWrites();
    await act(async () => {
      hook![4](current => setAssistantText(current, 'before unmount'));
    });
    rendered.unmount();
    expect(mockSetItems).toHaveBeenCalledTimes(1);
    expect(storedValues.get(itemKey('stored'))).toStrictEqual({
      events: [expect.objectContaining({ text: 'before unmount' })],
    });
  });

  it('coalesces intermediate streaming updates while a write is in flight', async () => {
    let resolveFirstWrite: (() => void) | undefined;
    let setCalls = 0;
    mockSetItems.mockImplementation(
      async (items: readonly { readonly key: string; readonly value: unknown }[]) => {
        setCalls += 1;
        if (setCalls === 1) {
          await new Promise<void>(resolve => {
            resolveFirstWrite = resolve;
          });
        }
        for (const { key, value } of items) {
          storedValues.set(key, value);
        }
      }
    );

    renderHook();
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'intermediate-1' }));
    });
    expect(mockSetItems).toHaveBeenCalledTimes(1);
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'intermediate-2' }));
    });
    expect(mockSetItems).toHaveBeenCalledTimes(1);
    await act(async () => {
      hook![1](previous => ({ ...previous, activeConversationId: 'latest' }));
    });
    expect(mockSetItems).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstWrite?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(2);
    });
    expect(writtenItems().find(item => item.key === conversationKey)?.value).toMatchObject({
      activeConversationId: 'latest',
    });
  });

  it('hydrates partitioned items in one batched read and skips the legacy key', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'a',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'a',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a', 'b'],
    };
    seedPartitionedStore(partitionedStore);

    renderHook();
    await waitForInitialSync();

    expect([
      mockGetItem.mock.calls,
      mockGetItems.mock.calls,
      hook?.[0].conversations.map(conversation => conversation.id),
      mockSetItems.mock.calls,
    ]).toStrictEqual([[[conversationKey]], [[[itemKey('a'), itemKey('b')]]], ['a', 'b'], []]);
  });

  it('hydrates only open conversation items on startup and closed ones on demand', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();

    expect({
      readCalls: mockGetItems.mock.calls,
      writeCalls: mockSetItems.mock.calls,
    }).toStrictEqual({ readCalls: [[[itemKey('a')]]], writeCalls: [] });
    expect({
      closed: hook?.[0].conversations.find(conversation => conversation.id === 'b'),
      history: getSortedStoredConversationHistory(hook![0]).map(conversation => conversation.id),
    }).toMatchObject({
      closed: {
        displayTitle: 'Second prompt',
        events: [],
        eventsLoaded: false,
        hasUserMessage: true,
      },
      history: ['a', 'b'],
    });

    clearWrites();
    await act(async () => {
      hook![1](current => setConversationText(current, 'a', 'updated first'));
    });
    await waitFor(() => {
      expect({ calls: mockSetItems.mock.calls.length, keys: writtenKeys() }).toStrictEqual({
        calls: 1,
        keys: [itemKey('a'), conversationKey],
      });
    });

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      const conversation = hook?.[0].conversations.find(candidate => candidate.id === 'b');
      expect({
        events: conversation?.events,
        eventsLoaded: conversation?.eventsLoaded,
        readCalls: mockGetItems.mock.calls,
      }).toStrictEqual({
        events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
        eventsLoaded: true,
        readCalls: [[[itemKey('a')]], [[itemKey('b')]]],
      });
    });
  });

  it('hydrates multiple opened conversations in one batched read and publication', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'C prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
        {
          displayTitle: 'D prompt',
          hasUserMessage: true,
          id: 'd',
          title: 'D',
          updatedAt: '2026-06-27T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), {
      events: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
    });
    storedValues.set(itemKey('d'), {
      events: [{ id: 'd-1', role: 'user', text: 'D prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    const publications: StoredAgentConversationStore[] = [];
    observeHook = state => {
      publications.push(state[0]);
    };
    const hydrationRead = Promise.withResolvers<readonly StoredItem[]>();
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      return hydrationRead.promise;
    });
    mockGetItems.mockClear();
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'd',
            isActiveConversationEmpty: false,
            store: openStoredConversation({
              conversationId: 'c',
              isActiveConversationEmpty: false,
              store: openStoredConversation({
                conversationId: 'b',
                isActiveConversationEmpty: false,
                store: current,
              }),
            }),
          })
        );
      });
      await waitFor(() => {
        expect(mockGetItems).toHaveBeenCalledTimes(1);
      });
      expect(mockGetItems).toHaveBeenCalledWith([itemKey('b'), itemKey('c'), itemKey('d')]);

      await act(async () => {
        hook![1](current =>
          updateStoredConversationEvents(current, 'b', events => [
            ...events,
            { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
          ])
        );
        hook![1](current => deleteStoredConversation(current, 'c'));
      });
      publications.length = 0;
      await act(async () => {
        hydrationRead.resolve(
          readKeys[0]?.map(key => ({ key, value: storedValues.get(key) ?? null })) ?? []
        );
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(hook?.[0].conversations.find(conversation => conversation.id === 'd')).toMatchObject(
          {
            events: [{ id: 'd-1', role: 'user', text: 'D prompt', type: 'message' }],
            eventsLoaded: true,
          }
        );
      });
      expect({
        bConversation: hook?.[0].conversations.find(conversation => conversation.id === 'b'),
        cPresent: hook?.[0].conversations.some(conversation => conversation.id === 'c'),
        dConversation: hook?.[0].conversations.find(conversation => conversation.id === 'd'),
        publications: publications.length,
        readCalls: mockGetItems.mock.calls,
      }).toMatchObject({
        bConversation: {
          events: [
            { id: 'b-1', role: 'user', text: 'B prompt', type: 'message' },
            { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
          ],
          eventsLoaded: true,
        },
        cPresent: false,
        dConversation: {
          events: [{ id: 'd-1', role: 'user', text: 'D prompt', type: 'message' }],
          eventsLoaded: true,
        },
        publications: 1,
        readCalls: [[[itemKey('b'), itemKey('c'), itemKey('d')]]],
      });
    } finally {
      observeHook = undefined;
    }
  });

  it('hydrates a record-shaped batched read once without per-key fallback reads', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'C prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), {
      events: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    const publications: StoredAgentConversationStore[] = [];
    observeHook = state => {
      publications.push(state[0]);
    };
    const hydrationRead = Promise.withResolvers<Record<string, unknown>>();
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      return hydrationRead.promise;
    });
    mockGetItem.mockClear();
    mockGetItems.mockClear();
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'c',
            isActiveConversationEmpty: false,
            store: openStoredConversation({
              conversationId: 'b',
              isActiveConversationEmpty: false,
              store: current,
            }),
          })
        );
      });
      await waitFor(() => {
        expect(mockGetItems).toHaveBeenCalledTimes(1);
      });
      publications.length = 0;
      await act(async () => {
        const result: Record<string, unknown> = {};
        for (const key of readKeys[0] ?? []) {
          result[key] = storedValues.get(key) ?? null;
        }
        hydrationRead.resolve(result);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect({
          bLoaded: hook?.[0].conversations.find(conversation => conversation.id === 'b')
            ?.eventsLoaded,
          cLoaded: hook?.[0].conversations.find(conversation => conversation.id === 'c')
            ?.eventsLoaded,
        }).toStrictEqual({ bLoaded: true, cLoaded: true });
      });
      expect({
        bEvents: hook?.[0].conversations.find(conversation => conversation.id === 'b')?.events,
        cEvents: hook?.[0].conversations.find(conversation => conversation.id === 'c')?.events,
        getItemCalls: mockGetItem.mock.calls,
        getItemsCalls: mockGetItems.mock.calls,
        publications: publications.length,
      }).toStrictEqual({
        bEvents: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
        cEvents: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
        getItemCalls: [],
        getItemsCalls: [[[itemKey('b'), itemKey('c')]]],
        publications: 1,
      });
    } finally {
      observeHook = undefined;
    }
  });

  it('hydrates valid and malformed conversations together in one update', async () => {
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'Broken prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), brokenItem);

    renderHook();
    await waitForInitialSync();
    clearWrites();
    const publications: StoredAgentConversationStore[] = [];
    observeHook = state => {
      publications.push(state[0]);
    };
    const hydrationRead = Promise.withResolvers<readonly StoredItem[]>();
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      return hydrationRead.promise;
    });
    mockGetItems.mockClear();
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'c',
            isActiveConversationEmpty: false,
            store: openStoredConversation({
              conversationId: 'b',
              isActiveConversationEmpty: false,
              store: current,
            }),
          })
        );
      });
      await waitFor(() => {
        expect(mockGetItems).toHaveBeenCalledTimes(1);
      });
      publications.length = 0;
      await act(async () => {
        hydrationRead.resolve(
          readKeys[0]?.map(key => ({ key, value: storedValues.get(key) ?? null })) ?? []
        );
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(hook?.[0].reservedConversationIds).toContain('c');
      });
      await waitFor(() => {
        const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
        expect(
          storedIndex.conversations.find(conversation => conversation.id === 'c')
        ).toMatchObject({ skipped: true });
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      const bConversation = hook?.[0].conversations.find(conversation => conversation.id === 'b');
      expect({
        bConversation: {
          events: bConversation?.events,
          eventsLoaded: bConversation?.eventsLoaded,
        },
        cPresent: hook?.[0].conversations.some(conversation => conversation.id === 'c'),
        publications: publications.length,
        readCalls: mockGetItems.mock.calls,
        removedKeys: removedKeys(),
        storedBrokenItem: storedValues.get(itemKey('c')),
      }).toStrictEqual({
        bConversation: {
          events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
          eventsLoaded: true,
        },
        cPresent: false,
        publications: 1,
        readCalls: [[[itemKey('b'), itemKey('c')]]],
        removedKeys: [],
        storedBrokenItem: brokenItem,
      });
    } finally {
      observeHook = undefined;
    }
  });

  it('does not rewrite a hydrated conversation when a later unrelated update persists', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'a',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
        events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
        eventsLoaded: true,
      });
      expect(
        storedConversationIndexSchema.parse(storedValues.get(conversationKey)).openConversationIds
      ).toContain('b');
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(writtenKeys()).toStrictEqual([conversationKey]);

    clearWrites();
    await act(async () => {
      hook![1](current =>
        updateStoredConversationEvents(current, 'a', events => [
          ...events,
          { id: 'a-2', role: 'assistant', text: 'reply', type: 'message' },
        ])
      );
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    expect(writtenKeys()).not.toContain(itemKey('b'));
  });

  it('records hydration baselines for valid conversations in a batch with malformed ones', async () => {
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'Broken prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), brokenItem);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'c',
          isActiveConversationEmpty: false,
          store: openStoredConversation({
            conversationId: 'b',
            isActiveConversationEmpty: false,
            store: current,
          }),
        })
      );
    });
    await waitFor(() => {
      expect(hook?.[0].reservedConversationIds).toContain('c');
      expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
        eventsLoaded: true,
      });
    });
    await waitFor(() => {
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(storedIndex.conversations.find(conversation => conversation.id === 'c')).toMatchObject(
        { skipped: true }
      );
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(writtenKeys()).toStrictEqual([conversationKey]);
    expect(storedValues.get(itemKey('c'))).toBe(brokenItem);
  });

  it('discards a stale batched hydration read across hide/show and retries it once', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'C prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), {
      events: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );

    const view = render(tree(true));
    await waitForInitialSync();
    const pendingReads = [
      Promise.withResolvers<readonly StoredItem[]>(),
      Promise.withResolvers<readonly StoredItem[]>(),
    ];
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      const pendingRead = pendingReads[readKeys.length - 1];
      return pendingRead === undefined
        ? Promise.resolve(keys.map(key => ({ key, value: storedValues.get(key) ?? null })))
        : pendingRead.promise;
    });
    mockGetItems.mockClear();
    const closedConversation = (id: string) =>
      hook?.[0].conversations.find(conversation => conversation.id === id);

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'c',
          isActiveConversationEmpty: false,
          store: openStoredConversation({
            conversationId: 'b',
            isActiveConversationEmpty: false,
            store: current,
          }),
        })
      );
    });
    await waitFor(() => {
      expect(readKeys).toStrictEqual([[itemKey('b'), itemKey('c')]]);
    });

    view.rerender(tree(false));
    view.rerender(tree(true));
    await act(async () => {
      pendingReads[0]?.resolve(
        (readKeys[0] ?? []).map(key => ({ key, value: storedValues.get(key) ?? null }))
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(readKeys).toHaveLength(2);
    });
    expect({
      bLoaded: closedConversation('b')?.eventsLoaded,
      cLoaded: closedConversation('c')?.eventsLoaded,
      secondRead: readKeys[1],
    }).toStrictEqual({
      bLoaded: false,
      cLoaded: false,
      secondRead: [itemKey('b'), itemKey('c')],
    });

    await act(async () => {
      pendingReads[1]?.resolve(
        (readKeys[1] ?? []).map(key => ({ key, value: storedValues.get(key) ?? null }))
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect({
        bLoaded: closedConversation('b')?.eventsLoaded,
        cLoaded: closedConversation('c')?.eventsLoaded,
      }).toStrictEqual({ bLoaded: true, cLoaded: true });
    });
    expect(readKeys).toStrictEqual([
      [itemKey('b'), itemKey('c')],
      [itemKey('b'), itemKey('c')],
    ]);
    view.unmount();
  });

  it('isolates failed retries after a rejected batch hydration read', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'C prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), {
      events: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    const keyB = itemKey('b');
    const keyC = itemKey('c');
    let failB = true;
    mockGetItems.mockImplementation(async keys => {
      if (keys.includes(keyB) && keys.includes(keyC)) {
        throw new Error('batch read failure');
      }
      if (keys.includes(keyB) && failB) {
        throw new Error('b read failure');
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });
    mockGetItems.mockClear();

    const conversationById = (id: string) =>
      hook?.[0].conversations.find(conversation => conversation.id === id);
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'c',
            isActiveConversationEmpty: false,
            store: openStoredConversation({
              conversationId: 'b',
              isActiveConversationEmpty: false,
              store: current,
            }),
          })
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockGetItems.mock.calls).toStrictEqual([[[keyB, keyC]]]);
      expect({
        bLoaded: conversationById('b')?.eventsLoaded,
        cLoaded: conversationById('c')?.eventsLoaded,
      }).toStrictEqual({ bLoaded: false, cLoaded: false });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const retryReads = mockGetItems.mock.calls.slice(1).map(([keys]) => keys);
      expect({
        bLoaded: conversationById('b')?.eventsLoaded,
        cEvents: conversationById('c')?.events,
        cLoaded: conversationById('c')?.eventsLoaded,
        retryReads: retryReads
          .map(keys => keys?.join(','))
          .toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      }).toStrictEqual({
        bLoaded: false,
        cEvents: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
        cLoaded: true,
        retryReads: [keyB, keyC].toSorted((left, right) => left.localeCompare(right)),
      });

      failB = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect({
        bEvents: conversationById('b')?.events,
        bLoaded: conversationById('b')?.eventsLoaded,
        lastReadKeys: mockGetItems.mock.calls.at(-1)?.[0],
      }).toStrictEqual({
        bEvents: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
        bLoaded: true,
        lastReadKeys: [keyB],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets successful single-key fallback reads progress past a rejected key', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'B prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'C prompt',
          hasUserMessage: true,
          id: 'c',
          title: 'C',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
    });
    storedValues.set(itemKey('c'), {
      events: [{ id: 'c-1', role: 'user', text: 'C prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    const keyB = itemKey('b');
    const keyC = itemKey('c');
    let failB = true;
    mockGetItem.mockImplementation(async key => {
      if (key === keyB && failB) {
        failB = false;
        throw new Error('single-key read failure');
      }
      return storedValues.get(key) ?? null;
    });
    mockGetItem.mockClear();
    mockGetItems.mockClear();
    const originalGetItems = storageMocks.getItems;

    const conversationById = (id: string) =>
      hook?.[0].conversations.find(conversation => conversation.id === id);
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    Reflect.deleteProperty(storageMocks, 'getItems');
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'c',
            isActiveConversationEmpty: false,
            store: openStoredConversation({
              conversationId: 'b',
              isActiveConversationEmpty: false,
              store: current,
            }),
          })
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockGetItems).not.toHaveBeenCalled();
      const readKeys = mockGetItem.mock.calls.map(([key]) => key);
      expect(readKeys.toSorted((left, right) => left.localeCompare(right))).toStrictEqual(
        [keyB, keyC].toSorted((left, right) => left.localeCompare(right))
      );
      expect({
        bLoaded: conversationById('b')?.eventsLoaded,
        cLoaded: conversationById('c')?.eventsLoaded,
      }).toStrictEqual({ bLoaded: false, cLoaded: true });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect({
        bEvents: conversationById('b')?.events,
        bLoaded: conversationById('b')?.eventsLoaded,
      }).toStrictEqual({
        bEvents: [{ id: 'b-1', role: 'user', text: 'B prompt', type: 'message' }],
        bLoaded: true,
      });
      expect(mockGetItems).not.toHaveBeenCalled();
    } finally {
      storageMocks.getItems = originalGetItems;
      vi.useRealTimers();
    }
  });

  it('keeps events appended while a closed conversation hydrates', async () => {
    let resolveHydrationRead: (() => void) | undefined;
    const hydrationRead = new Promise<void>(resolve => {
      resolveHydrationRead = resolve;
    });
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        await hydrationRead;
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });

    renderHook();
    await waitForInitialSync();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(mockGetItems).toHaveBeenCalledWith([itemKey('b')]);
    });
    await act(async () => {
      hook![1](current =>
        updateStoredConversationEvents(current, 'b', events => [
          ...events,
          { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
        ])
      );
    });
    await act(async () => {
      resolveHydrationRead?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(storedValues.get(itemKey('b'))).toStrictEqual({
        events: [
          { id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' },
          { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
        ],
      });
    });
    expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
      events: [
        { id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' },
        { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
      ],
      eventsLoaded: true,
    });
  });

  it('keeps an unreadable closed conversation item reserved when it is opened', async () => {
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(conversationKey, {
      activeConversationId: 'conversation-1',
      conversations: [
        { id: 'conversation-1', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'conversation-2',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
      version: 2,
    });
    storedValues.set(itemKey('conversation-1'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('conversation-2'), brokenItem);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'conversation-2',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(hook?.[0].reservedConversationIds).toContain('conversation-2');
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(
        storedIndex.conversations.find(conversation => conversation.id === 'conversation-2')
      ).toMatchObject({ skipped: true });
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(storedValues.get(itemKey('conversation-2'))).toBe(brokenItem);
    expect(removedKeys()).not.toContain(itemKey('conversation-2'));
    expect(hook?.[0].conversations.some(conversation => conversation.id === 'conversation-2')).toBe(
      false
    );
  });

  it('writes only dirty conversation items and changed index metadata', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'a',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'a',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a', 'b'],
    };
    seedPartitionedStore(partitionedStore);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current => setConversationText(current, 'a', 'updated first'));
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    const eventChangeKeys = writtenKeys();
    expect(eventChangeKeys).toStrictEqual([itemKey('a'), conversationKey]);
    expect(eventChangeKeys).not.toContain(itemKey('b'));

    clearWrites();
    await act(async () => {
      hook![1](current => updateStoredConversationSettings(current, 'a', { model: 'model-b' }));
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    expect(writtenKeys()).toStrictEqual([conversationKey]);
  });

  it('removes the per-conversation key when a conversation is deleted', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'a',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'a',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a', 'b'],
    };
    seedPartitionedStore(partitionedStore);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current => deleteStoredConversation(current, 'b'));
    });
    await waitFor(() => {
      expect(mockRemoveItems).toHaveBeenCalledTimes(1);
    });
    expect(removedKeys()).toStrictEqual([itemKey('b')]);
    expect(storedValues.has(itemKey('b'))).toBe(false);
  });

  it('does not rewrite a trimmed conversation when its events are unchanged', async () => {
    const events = Array.from(
      { length: MAX_STORED_EVENTS_PER_CONVERSATION + 10 },
      (_value, index) => ({
        id: index === 0 ? 'user-1' : `assistant-${index}`,
        role: index === 0 ? ('user' as const) : ('assistant' as const),
        text: 'message',
        type: 'message' as const,
      })
    );
    storedValues.set(conversationKey, {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events,
          id: 'conversation-1',
          title: 'Long conversation',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    });

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](previous => ({ ...previous }));
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    expect(mockSetItems).not.toHaveBeenCalled();
  });

  it('keeps unloaded conversation metadata and its item key when an item fails to load', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'a',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'a',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a', 'b'],
    };
    seedPartitionedStore(partitionedStore);
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(itemKey('b'), brokenItem);

    renderHook();
    await waitForInitialSync();

    expect(mockRemoveItems).not.toHaveBeenCalled();
    expect(storedValues.get(itemKey('b'))).toBe(brokenItem);
    const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
    expect(storedIndex.conversations.map(conversation => conversation.id)).toContain('b');
  });

  it('does not reuse a skipped conversation id for a fallback conversation', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'conversation-2',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'conversation-1',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'conversation-2',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-2'],
    };
    seedPartitionedStore(partitionedStore);
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(itemKey('conversation-2'), brokenItem);

    renderHook();
    await waitForInitialSync();

    expect(hook![0].activeConversationId).toBe('conversation-3');
    expect(hook![0].openConversationIds).toStrictEqual(['conversation-3']);
    expect(storedValues.get(itemKey('conversation-2'))).toBe(brokenItem);
    expect(writtenKeys()).not.toContain(itemKey('conversation-2'));
    const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
    expect(storedIndex.conversations.map(conversation => conversation.id).toSorted()).toStrictEqual(
      ['conversation-1', 'conversation-2', 'conversation-3']
    );
  });

  it('does not reuse a skipped conversation id for a new conversation', async () => {
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
          id: 'conversation-1',
          title: 'A',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
        {
          events: [{ id: 'b-1', role: 'user', text: 'second', type: 'message' }],
          id: 'conversation-2',
          title: 'B',
          updatedAt: '2026-06-30T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };
    seedPartitionedStore(partitionedStore);
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(itemKey('conversation-2'), brokenItem);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current => createNextStoredConversation(current));
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });

    expect(hook![0].activeConversationId).toBe('conversation-3');
    expect(storedValues.get(itemKey('conversation-2'))).toBe(brokenItem);
    expect(writtenKeys()).not.toContain(itemKey('conversation-2'));
  });

  it('removes the per-conversation key for an evicted conversation', async () => {
    const conversations = Array.from({ length: 50 }, (_value, index) => ({
      events: [
        {
          id: `event-${index + 1}`,
          role: 'user' as const,
          text: `message ${index + 1}`,
          type: 'message' as const,
        },
      ],
      id: `conversation-${index + 1}`,
      title: `Conversation ${index + 1}`,
      updatedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    }));
    const partitionedStore: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations,
      openConversationIds: ['conversation-1'],
    };
    seedPartitionedStore(partitionedStore);

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current => ({
        ...current,
        conversations: [
          ...current.conversations,
          {
            events: [{ id: 'event-new', role: 'user', text: 'newest', type: 'message' }],
            id: 'conversation-51',
            title: 'Conversation 51',
            updatedAt: new Date(Date.UTC(2026, 1, 1)).toISOString(),
          },
        ],
      }));
    });
    await waitFor(() => {
      expect(mockRemoveItems).toHaveBeenCalledTimes(1);
    });
    expect(removedKeys()).toContain(itemKey('conversation-2'));
    expect(storedValues.has(itemKey('conversation-2'))).toBe(false);
    expect(storedValues.has(itemKey('conversation-51'))).toBe(true);
  });

  it('keeps skipped unreadable conversations hidden and protected after restart', async () => {
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(conversationKey, {
      activeConversationId: 'conversation-1',
      conversations: [
        { id: 'conversation-1', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'conversation-2',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
      version: 2,
    });
    storedValues.set(itemKey('conversation-1'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('conversation-2'), brokenItem);

    const first = renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'conversation-2',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(hook?.[0].reservedConversationIds).toContain('conversation-2');
    });
    await waitFor(() => {
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(
        storedIndex.conversations.find(conversation => conversation.id === 'conversation-2')
      ).toMatchObject({ skipped: true });
    });

    first.unmount();
    clearWrites();
    renderHook();
    await waitForInitialSync();

    const [restarted] = hook!;
    expect({
      historyIds: getSortedStoredConversationHistory(restarted).map(
        conversation => conversation.id
      ),
      nextConversationId: createNextStoredConversation(restarted).activeConversationId,
      removedBrokenItem: removedKeys().includes(itemKey('conversation-2')),
      reservedConversationIds: restarted.reservedConversationIds,
      storedBrokenItem: storedValues.get(itemKey('conversation-2')),
      visible: restarted.conversations.some(conversation => conversation.id === 'conversation-2'),
    }).toStrictEqual({
      historyIds: ['conversation-1'],
      nextConversationId: 'conversation-3',
      removedBrokenItem: false,
      reservedConversationIds: ['conversation-2'],
      storedBrokenItem: brokenItem,
      visible: false,
    });
  });

  it('backfills cached history metadata for legacy v2 indexes once', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        { id: 'b', title: 'B', updatedAt: '2026-06-29T00:00:00.000Z' },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Legacy prompt', type: 'message' }],
    });

    const first = renderHook();
    await waitForInitialSync();

    expect(mockGetItems.mock.calls).toStrictEqual([[[itemKey('a'), itemKey('b')]]]);
    expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
      events: [{ id: 'b-1', role: 'user', text: 'Legacy prompt', type: 'message' }],
      eventsLoaded: true,
    });
    await waitFor(() => {
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(storedIndex.conversations.find(conversation => conversation.id === 'b')).toMatchObject(
        { displayTitle: 'Legacy prompt', hasUserMessage: true }
      );
    });

    first.unmount();
    clearWrites();
    mockGetItems.mockClear();
    hook = undefined;
    renderHook();
    await waitForInitialSync();

    expect(mockGetItems.mock.calls).toStrictEqual([[[itemKey('a')]]]);
  });

  it('rewrites a reused unhydrated conversation id instead of keeping its stale item', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'conversation-1',
      conversations: [
        { id: 'conversation-1', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Old prompt',
          hasUserMessage: true,
          id: 'conversation-2',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
      version: 2,
    });
    storedValues.set(itemKey('conversation-1'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('conversation-2'), {
      events: [{ id: 'old-1', role: 'user', text: 'Old prompt', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        createNextStoredConversation(deleteStoredConversation(current, 'conversation-2'))
      );
    });
    await waitFor(() => {
      expect(writtenKeys()).toContain(itemKey('conversation-2'));
    });

    expect(hook?.[0].activeConversationId).toBe('conversation-2');
    expect(storedValues.get(itemKey('conversation-2'))).toStrictEqual({ events: [] });
  });

  it('preserves hydration baselines when an in-flight write completes', async () => {
    let resolveHydrationRead: (() => void) | undefined;
    const hydrationRead = new Promise<void>(resolve => {
      resolveHydrationRead = resolve;
    });
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), { events: [] });
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        await hydrationRead;
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });

    renderHook();
    await waitForInitialSync();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(mockGetItems).toHaveBeenCalledWith([itemKey('b')]);
    });
    await waitFor(() => {
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(storedIndex.openConversationIds).toContain('b');
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    clearWrites();

    let releaseWrite: (() => void) | undefined;
    mockSetItems.mockImplementationOnce(
      async (items: readonly { readonly key: string; readonly value: unknown }[]) => {
        await new Promise<void>(resolve => {
          releaseWrite = resolve;
        });
        for (const { key, value } of items) {
          storedValues.set(key, value);
        }
      }
    );
    await act(async () => {
      hook![1](current =>
        updateStoredConversationEvents(current, 'b', events => [
          ...events,
          { id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' },
        ])
      );
    });
    await waitFor(() => {
      expect(mockSetItems).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      resolveHydrationRead?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
        events: [{ id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' }],
        eventsLoaded: true,
      });
    });
    await act(async () => {
      releaseWrite?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(storedValues.get(itemKey('b'))).toStrictEqual({
        events: [{ id: 'b-2', role: 'assistant', text: 'concurrent reply', type: 'message' }],
      });
    });
  });

  it('retries a transient on-demand hydration read failure', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });
    let bAttempts = 0;
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        bAttempts += 1;
        if (bAttempts === 1) {
          throw new Error('transient read failure');
        }
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });

    renderHook();
    await waitForInitialSync();
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });

    await waitFor(() => {
      expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
        events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
        eventsLoaded: true,
      });
    });
    expect(bAttempts).toBe(2);
  });

  it('keeps retrying a persistent on-demand hydration read failure with backoff', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });
    let bAttempts = 0;
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        bAttempts += 1;
        if (bAttempts <= 4) {
          throw new Error('persistent read failure');
        }
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });

    renderHook();
    await waitForInitialSync();
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });

    await waitFor(
      () => {
        expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject(
          {
            events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
            eventsLoaded: true,
          }
        );
      },
      { timeout: 3000 }
    );
    expect(bAttempts).toBe(5);
  });

  it('does not bypass a pending hydration retry on unrelated store updates', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });
    let bAttempts = 0;
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        bAttempts += 1;
        if (bAttempts === 1) {
          throw new Error('transient read failure');
        }
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });

    renderHook();
    await waitForInitialSync();
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    try {
      await act(async () => {
        hook![1](current =>
          openStoredConversation({
            conversationId: 'b',
            isActiveConversationEmpty: false,
            store: current,
          })
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(bAttempts).toBe(1);

      await act(async () => {
        hook![1](current => updateStoredConversationSettings(current, 'a', { model: 'model-b' }));
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(bAttempts).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(bAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a hydration read that resolves after unmount', async () => {
    let resolveRead: (() => void) | undefined;
    const readGate = new Promise<void>(resolve => {
      resolveRead = resolve;
    });
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Second prompt',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Second prompt', type: 'message' }],
    });
    mockGetItems.mockImplementation(async (keys: readonly string[]) => {
      if (keys.includes(itemKey('b'))) {
        await readGate;
      }
      return keys.map(key => ({ key, value: storedValues.get(key) ?? null }));
    });
    const atomStore = getDefaultStore();

    const rendered = renderHook();
    await waitForInitialSync();
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(mockGetItems).toHaveBeenCalledWith([itemKey('b')]);
    });

    rendered.unmount();
    await act(async () => {
      resolveRead?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(atomStore.get(conversationStoreAtom)).toBeUndefined();
  });

  it('keeps closed history conversations closed when the only open item is unreadable', async () => {
    const brokenItem = { events: 'not-an-array' };
    storedValues.set(conversationKey, {
      activeConversationId: 'conversation-1',
      conversations: [
        { id: 'conversation-1', title: 'Conversation 1', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Broken prompt',
          hasUserMessage: true,
          id: 'conversation-2',
          title: 'Conversation 2',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
        {
          displayTitle: 'Kept history',
          hasUserMessage: true,
          id: 'conversation-3',
          title: 'Conversation 3',
          updatedAt: '2026-06-28T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
      version: 2,
    });
    storedValues.set(itemKey('conversation-1'), { events: [] });
    storedValues.set(itemKey('conversation-2'), brokenItem);
    storedValues.set(itemKey('conversation-3'), {
      events: [{ id: 'c-1', role: 'user', text: 'Kept history', type: 'message' }],
    });

    renderHook();
    await waitForInitialSync();
    clearWrites();

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'conversation-2',
          isActiveConversationEmpty: true,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(hook?.[0].reservedConversationIds).toContain('conversation-2');
      const storedIndex = storedConversationIndexSchema.parse(storedValues.get(conversationKey));
      expect(
        storedIndex.conversations.find(conversation => conversation.id === 'conversation-2')
      ).toMatchObject({ skipped: true });
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect(hook?.[0].openConversationIds).toStrictEqual(['conversation-4']);
    expect(hook?.[0].conversations.map(conversation => conversation.id)).toStrictEqual([
      'conversation-3',
      'conversation-4',
    ]);
    expect(storedValues.get(itemKey('conversation-2'))).toBe(brokenItem);
    expect(removedKeys()).not.toContain(itemKey('conversation-2'));
  });

  it('strips the legacy greeting when hydrating a closed conversation on demand', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        {
          displayTitle: 'Hello again',
          hasUserMessage: true,
          id: 'b',
          title: 'B',
          updatedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'first', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [
        {
          id: 'b-greeting',
          role: 'assistant',
          text: LEGACY_CONVERSATION_GREETING,
          type: 'message',
        },
        { id: 'b-1', role: 'user', text: 'Hello again', type: 'message' },
      ],
    });

    renderHook();
    await waitForInitialSync();
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'b',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });

    await waitFor(() => {
      expect(hook?.[0].conversations.find(conversation => conversation.id === 'b')).toMatchObject({
        events: [{ id: 'b-1', role: 'user', text: 'Hello again', type: 'message' }],
        eventsLoaded: true,
      });
    });
    await waitFor(() => {
      expect(storedValues.get(itemKey('b'))).toStrictEqual({
        events: [{ id: 'b-1', role: 'user', text: 'Hello again', type: 'message' }],
      });
    });
  });

  it('publishes the canonical store atom and clears it on unmount', async () => {
    seedPartitionedStore(storedConversationStore);
    const atomStore = getDefaultStore();

    const view = renderHook();
    await waitForInitialSync();

    expect(atomStore.get(conversationStoreAtom)).toStrictEqual(hook![0]);
    view.unmount();
    expect(atomStore.get(conversationStoreAtom)).toBeUndefined();
  });

  it('updates the canonical and derived atoms synchronously on conversation and mode switches', async () => {
    seedPartitionedStore({
      activeConversationId: 'first',
      conversations: [
        {
          events: [],
          id: 'first',
          mode: 'dangerous',
          title: 'First',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          events: [],
          id: 'second',
          mode: 'safe',
          title: 'Second',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['first', 'second'],
    });
    const atomStore = getDefaultStore();

    renderHook();
    await waitForInitialSync();

    expect({
      id: atomStore.get(activeConversationIdAtom),
      mode: atomStore.get(conversationModeAtom),
    }).toStrictEqual({ id: 'first', mode: 'dangerous' });

    act(() => {
      hook![1](previous => ({ ...previous, activeConversationId: 'second' }));
    });

    expect(atomStore.get(conversationStoreAtom)?.activeConversationId).toBe('second');
    expect({
      id: atomStore.get(activeConversationIdAtom),
      mode: atomStore.get(conversationModeAtom),
    }).toStrictEqual({ id: 'second', mode: 'safe' });

    act(() => {
      hook![1](previous =>
        updateStoredConversationSettings(previous, 'second', { mode: 'dangerous' })
      );
    });

    expect(atomStore.get(conversationModeAtom)).toBe('dangerous');
  });

  it('hydrates and publishes the conversation store atom while disabled, pausing listeners and writes until shown', async () => {
    const streamingStore: StoredAgentConversationStore = {
      activeConversationId: 'stored',
      conversations: [
        {
          events: [{ id: 'assistant-1', role: 'assistant', text: '', type: 'message' }],
          id: 'stored',
          mode: 'dangerous',
          title: 'Stored',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['stored'],
    };
    seedPartitionedStore(streamingStore);
    const atomStore = getDefaultStore();
    const addEventListener = vi.spyOn(globalThis, 'addEventListener');
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );
    const pageHideAdds = () =>
      addEventListener.mock.calls.filter(([type]) => type === 'pagehide').length;

    try {
      const view = render(tree(false));
      await waitFor(() => {
        expect(hook?.[2]).toBe(true);
      });
      expect({
        activeConversationId: atomStore.get(activeConversationIdAtom),
        conversationMode: atomStore.get(conversationModeAtom),
        conversationStore: atomStore.get(conversationStoreAtom),
        getItemsCalls: mockGetItems.mock.calls.length,
        pageHideAdds: pageHideAdds(),
        removeItemCalls: mockRemoveItem.mock.calls.length,
        setItemsCalls: mockSetItems.mock.calls.length,
      }).toStrictEqual({
        activeConversationId: 'stored',
        conversationMode: 'dangerous',
        conversationStore: hook![0],
        getItemsCalls: 0,
        pageHideAdds: 0,
        removeItemCalls: 0,
        setItemsCalls: 0,
      });

      view.rerender(tree(true));
      await waitForInitialSync();
      await waitFor(() => {
        expect(
          hook?.[0].conversations.find(conversation => conversation.id === 'stored')?.eventsLoaded
        ).toBe(true);
      });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(pageHideAdds()).toBe(1);
      clearWrites();
      mockGetItem.mockClear();
      mockGetItems.mockClear();

      await act(async () => {
        hook![4](current => setAssistantText(current, 'dirty'));
      });
      view.rerender(tree(false));
      await waitFor(() => {
        expect(storedValues.get(itemKey('stored'))).toStrictEqual({
          events: [expect.objectContaining({ text: 'dirty' })],
        });
      });
      expect({
        getItemCalls: mockGetItem.mock.calls.length,
        getItemsCalls: mockGetItems.mock.calls.length,
        pageHideAdds: pageHideAdds(),
      }).toStrictEqual({ getItemCalls: 0, getItemsCalls: 0, pageHideAdds: 1 });

      view.rerender(tree(true));
      await act(async () => {
        await Promise.resolve();
      });
      expect({
        getItemCalls: mockGetItem.mock.calls.length,
        getItemsCalls: mockGetItems.mock.calls.length,
        pageHideAdds: pageHideAdds(),
      }).toStrictEqual({ getItemCalls: 0, getItemsCalls: 0, pageHideAdds: 2 });
      view.unmount();
    } finally {
      addEventListener.mockRestore();
    }
  });

  it('does not report the conversation store settled before a successful load publishes', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'stored',
      conversations: [
        {
          hasUserMessage: true,
          id: 'stored',
          title: 'Stored',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['stored'],
      version: 2,
    });
    storedValues.set(itemKey('stored'), {
      events: [{ id: 'stored-1', role: 'user', text: 'hello', type: 'message' }],
    });
    const observations: { readonly isLoaded: boolean; readonly isSettled: boolean }[] = [];
    observeHook = state => {
      observations.push({ isLoaded: state[2], isSettled: state[3] });
    };
    try {
      renderHook();
      await waitFor(() => {
        expect(observations.at(-1)).toStrictEqual({ isLoaded: true, isSettled: true });
      });

      expect(observations.some(({ isLoaded, isSettled }) => isSettled && !isLoaded)).toBe(false);
    } finally {
      observeHook = undefined;
    }
  });

  it('reports the conversation store settled when the initial read fails', async () => {
    mockGetItem.mockRejectedValue(new Error('read failed'));
    renderHook();

    await waitFor(() => {
      expect(hook?.[3]).toBe(true);
    });
    expect(hook?.[2]).toBe(false);
  });

  it('loads only index metadata while disabled and hydrates open plus legacy rows on enable', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', updatedAt: '2026-06-30T00:00:00.000Z' },
        { id: 'b', title: 'B', updatedAt: '2026-06-29T00:00:00.000Z' },
      ],
      openConversationIds: ['a'],
      version: 2,
    });
    storedValues.set(itemKey('a'), {
      events: [{ id: 'a-1', role: 'user', text: 'First prompt', type: 'message' }],
    });
    storedValues.set(itemKey('b'), {
      events: [{ id: 'b-1', role: 'user', text: 'Legacy prompt', type: 'message' }],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );

    const view = render(tree(false));
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect({
      events: hook?.[0].conversations.map(conversation => ({
        events: conversation.events,
        eventsLoaded: conversation.eventsLoaded,
        id: conversation.id,
      })),
      getItemsCalls: mockGetItems.mock.calls.length,
    }).toStrictEqual({
      events: [
        { events: [], eventsLoaded: false, id: 'a' },
        { events: [], eventsLoaded: false, id: 'b' },
      ],
      getItemsCalls: 0,
    });

    view.rerender(tree(true));
    await waitFor(() => {
      expect(
        hook?.[0].conversations.map(conversation => ({
          eventsLoaded: conversation.eventsLoaded,
          id: conversation.id,
        }))
      ).toStrictEqual([
        { eventsLoaded: true, id: 'a' },
        { eventsLoaded: true, id: 'b' },
      ]);
    });
    expect(
      hook?.[0].conversations.find(conversation => conversation.id === 'b')?.events
    ).toStrictEqual([{ id: 'b-1', role: 'user', text: 'Legacy prompt', type: 'message' }]);
    view.unmount();
  });

  it('pauses on-demand hydration while disabled and resumes on enable', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'stored',
      conversations: [
        {
          hasUserMessage: true,
          id: 'stored',
          mode: 'dangerous',
          title: 'Stored',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          hasUserMessage: true,
          id: 'closed',
          mode: 'safe',
          title: 'Closed',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      openConversationIds: ['stored'],
      version: 2,
    });
    storedValues.set(itemKey('stored'), {
      events: [{ id: 'stored-1', role: 'user', text: 'active', type: 'message' }],
    });
    storedValues.set(itemKey('closed'), {
      events: [{ id: 'closed-1', role: 'user', text: 'closed', type: 'message' }],
    });
    const closedKey = itemKey('closed');
    const closedItemRead = () => mockGetItems.mock.calls.some(([keys]) => keys.includes(closedKey));
    const atomStore = getDefaultStore();
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );

    const closedConversation = () =>
      hook![0].conversations.find(conversation => conversation.id === 'closed');
    const view = render(tree(false));
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect({
      closedEventsLoaded: closedConversation()?.eventsLoaded,
      closedRead: closedItemRead(),
      mode: atomStore.get(conversationModeAtom),
    }).toStrictEqual({ closedEventsLoaded: false, closedRead: false, mode: 'dangerous' });

    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'closed',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect({
      closedEventsLoaded: closedConversation()?.eventsLoaded,
      closedRead: closedItemRead(),
    }).toStrictEqual({ closedEventsLoaded: false, closedRead: false });

    view.rerender(tree(true));
    await waitFor(() => {
      expect(closedConversation()?.eventsLoaded).toBe(true);
    });
    expect({
      activeConversationId: atomStore.get(activeConversationIdAtom),
      closedRead: closedItemRead(),
    }).toStrictEqual({ activeConversationId: 'closed', closedRead: true });
    view.unmount();
  });

  it('discards an in-flight hydration read that settles while hidden', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'stored',
      conversations: [
        {
          hasUserMessage: true,
          id: 'stored',
          mode: 'dangerous',
          title: 'Stored',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          hasUserMessage: true,
          id: 'closed',
          mode: 'safe',
          title: 'Closed',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      openConversationIds: ['stored'],
      version: 2,
    });
    storedValues.set(itemKey('stored'), {
      events: [{ id: 'stored-1', role: 'user', text: 'active', type: 'message' }],
    });
    storedValues.set(itemKey('closed'), {
      events: [{ id: 'closed-1', role: 'user', text: 'closed', type: 'message' }],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );

    const view = render(tree(true));
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });

    const pendingRead = Promise.withResolvers<readonly StoredItem[]>();
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      if (readKeys.length === 1) {
        return pendingRead.promise;
      }
      return Promise.resolve(keys.map(key => ({ key, value: storedValues.get(key) ?? null })));
    });
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'closed',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(readKeys).toHaveLength(1);
    });

    view.rerender(tree(false));
    await act(async () => {
      const keys = readKeys[0] ?? [];
      pendingRead.resolve(keys.map(key => ({ key, value: storedValues.get(key) ?? null })));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect({
      closedEventsLoaded: hook?.[0].conversations.find(conversation => conversation.id === 'closed')
        ?.eventsLoaded,
      storedEventsLoaded: hook?.[0].conversations.find(conversation => conversation.id === 'stored')
        ?.eventsLoaded,
    }).toStrictEqual({ closedEventsLoaded: false, storedEventsLoaded: true });
    view.rerender(tree(true));
    await waitFor(() => {
      expect(
        hook![0].conversations.find(conversation => conversation.id === 'closed')?.eventsLoaded
      ).toBe(true);
    });
    view.unmount();
  });

  it('discards an in-flight hydration read across hide/show and resumes hydration', async () => {
    storedValues.set(conversationKey, {
      activeConversationId: 'stored',
      conversations: [
        {
          hasUserMessage: true,
          id: 'stored',
          mode: 'dangerous',
          title: 'Stored',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          hasUserMessage: true,
          id: 'closed',
          mode: 'safe',
          title: 'Closed',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      openConversationIds: ['stored'],
      version: 2,
    });
    storedValues.set(itemKey('stored'), {
      events: [{ id: 'stored-1', role: 'user', text: 'active', type: 'message' }],
    });
    storedValues.set(itemKey('closed'), {
      events: [{ id: 'closed-1', role: 'user', text: 'closed', type: 'message' }],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tree = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} />
      </QueryClientProvider>
    );

    const view = render(tree(true));
    await waitFor(() => {
      expect(hook?.[2]).toBe(true);
    });

    const pendingRead = Promise.withResolvers<readonly StoredItem[]>();
    const readKeys: (readonly string[])[] = [];
    mockGetItems.mockImplementation(keys => {
      readKeys.push(keys);
      if (readKeys.length === 1) {
        return pendingRead.promise;
      }
      return Promise.resolve(keys.map(key => ({ key, value: storedValues.get(key) ?? null })));
    });
    await act(async () => {
      hook![1](current =>
        openStoredConversation({
          conversationId: 'closed',
          isActiveConversationEmpty: false,
          store: current,
        })
      );
    });
    await waitFor(() => {
      expect(readKeys).toHaveLength(1);
    });

    view.rerender(tree(false));
    view.rerender(tree(true));
    await act(async () => {
      const keys = readKeys[0] ?? [];
      pendingRead.resolve(keys.map(key => ({ key, value: storedValues.get(key) ?? null })));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        hook![0].conversations.find(conversation => conversation.id === 'closed')?.eventsLoaded
      ).toBe(true);
    });
    expect(readKeys).toHaveLength(2);
    view.unmount();
  });
});
