/* eslint-disable capitalized-comments, id-length, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, jest/no-conditional-expect, jest/no-conditional-in-test, max-lines, no-unused-expressions, sort-keys, vitest/prefer-import-in-mock, vitest/prefer-called-times -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { getDefaultStore } from 'jotai';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConversationHistoryHeaderSlot } from './conversation-history-button';
import { conversationHistoryActionsAtom, conversationStoreAtom } from './agent-chat-atoms';
import type { StoredAgentConversation } from './agent-conversation-storage';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';

const { useVirtualizerMock } = vi.hoisted(() => ({
  useVirtualizerMock: vi.fn(),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: useVirtualizerMock,
}));

const jotaiStore = getDefaultStore();

const historyFormatter = new Intl.DateTimeFormat([], {
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  month: 'short',
});

const makeConversation = (
  id: string,
  updatedAt: string,
  title = `Conversation ${id}`
): StoredAgentConversation => ({
  events: [{ id: `${id}-user`, role: 'user', text: title, type: 'message' }],
  id,
  title,
  updatedAt,
});

const makeStore = (
  conversations: StoredAgentConversation[],
  openConversationIds: string[]
): StoredAgentConversationStore => ({
  activeConversationId: conversations[0]?.id ?? '',
  conversations,
  openConversationIds,
});

const renderHistoryHeaderSlot = ({
  conversationStore,
  onDeleteConversation = vi.fn(),
  onOpenConversation = vi.fn(),
}: {
  readonly conversationStore: StoredAgentConversationStore;
  readonly onDeleteConversation?: (conversationId: string) => void;
  readonly onOpenConversation?: (conversationId: string) => void;
}) => {
  jotaiStore.set(conversationStoreAtom, conversationStore);
  jotaiStore.set(conversationHistoryActionsAtom, {
    onDeleteConversation,
    onOpenConversation,
  });

  return {
    ...render(createElement(ConversationHistoryHeaderSlot)),
    onDeleteConversation,
    onOpenConversation,
  };
};

const getRow = (container: HTMLElement, index: number): HTMLElement => {
  const row = container.querySelector<HTMLElement>(`[data-history-index="${index}"]`);
  if (row === null) {
    throw new Error(`row ${index} not found`);
  }
  return row;
};

const rowShowsOpenBadge = (row: HTMLElement): boolean =>
  [...row.querySelectorAll('span')].some(span => span.textContent === 'Open');

describe('conversation history button', () => {
  beforeEach(() => {
    jotaiStore.set(conversationHistoryActionsAtom, undefined);
    jotaiStore.set(conversationStoreAtom, undefined);
    useVirtualizerMock.mockReset();
    useVirtualizerMock.mockImplementation((options: { readonly count: number }) => ({
      getTotalSize: () => options.count * 105,
      getVirtualItems: () =>
        Array.from({ length: options.count }, (_, index) => ({
          index,
          key: index,
          size: 105,
          start: index * 105,
        })),
      measureElement: () => null,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    jotaiStore.set(conversationHistoryActionsAtom, undefined);
    jotaiStore.set(conversationStoreAtom, undefined);
  });

  it('does no store, virtualizer, or timestamp work while closed across store updates', () => {
    const formatSpy = vi.spyOn(
      Intl.DateTimeFormat.prototype as { readonly format: unknown },
      'format',
      'get'
    );
    const storeReads = { conversations: 0, openConversationIds: 0 };
    const makeCountingStore = (
      conversations: StoredAgentConversation[]
    ): StoredAgentConversationStore => ({
      activeConversationId: 'conversation-1',
      get conversations() {
        storeReads.conversations += 1;
        return conversations;
      },
      get openConversationIds() {
        storeReads.openConversationIds += 1;
        return ['conversation-1'];
      },
    });
    const conversations = [
      makeConversation('conversation-1', '2025-01-02T15:04:00.000Z'),
      makeConversation('conversation-2', 'not-a-date'),
    ];
    const { container, rerender } = renderHistoryHeaderSlot({
      conversationStore: makeCountingStore(conversations),
    });

    expect({
      dialog: screen.queryByRole('dialog') !== null,
      formatCalls: formatSpy.mock.calls.length,
      storeReads: storeReads.conversations + storeReads.openConversationIds,
      virtualizerCalls: useVirtualizerMock.mock.calls.length,
    }).toStrictEqual({
      dialog: false,
      formatCalls: 0,
      storeReads: 0,
      virtualizerCalls: 0,
    });

    const streamingConversations = [
      makeConversation('conversation-1', '2025-01-02T15:05:00.000Z'),
      ...conversations.slice(1),
    ];
    jotaiStore.set(conversationStoreAtom, makeCountingStore(streamingConversations));

    rerender(createElement(ConversationHistoryHeaderSlot));
    rerender(createElement(ConversationHistoryHeaderSlot));

    expect({
      dialog: container.querySelector('[role="dialog"]') !== null,
      formatCalls: formatSpy.mock.calls.length,
      storeReads: storeReads.conversations + storeReads.openConversationIds,
      virtualizerCalls: useVirtualizerMock.mock.calls.length,
    }).toStrictEqual({
      dialog: false,
      formatCalls: 0,
      storeReads: 0,
      virtualizerCalls: 0,
    });
  });

  it('renders sorted history with badges, formatted and invalid timestamps when open', () => {
    const olderUpdatedAt = '2025-01-02T15:04:00.000Z';
    const newerUpdatedAt = '2025-01-03T15:04:00.000Z';
    const formattedOlderUpdatedAt = historyFormatter.format(new Date(olderUpdatedAt));
    const formattedNewerUpdatedAt = historyFormatter.format(new Date(newerUpdatedAt));
    const formatSpy = vi.spyOn(
      Intl.DateTimeFormat.prototype as { readonly format: unknown },
      'format',
      'get'
    );
    const conversations = [
      makeConversation('conversation-1', olderUpdatedAt, 'First'),
      makeConversation('conversation-2', 'not-a-date', 'Second'),
      makeConversation('conversation-3', newerUpdatedAt, 'Third'),
    ];
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations,
      openConversationIds: ['conversation-1', 'stale-conversation', 'conversation-3'],
    };
    const { container } = renderHistoryHeaderSlot({ conversationStore: store });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));

    const invalidRow = getRow(container, 0);
    const newerRow = getRow(container, 1);
    const olderRow = getRow(container, 2);

    expect({
      dialog: screen.getByRole('dialog') !== null,
      formatCalls: formatSpy.mock.calls.length,
      invalidBadge: rowShowsOpenBadge(invalidRow),
      invalidTimestamp: invalidRow.querySelector('p.font-mono')?.textContent ?? null,
      invalidTitle: invalidRow.querySelector('p.type-body')?.textContent ?? null,
      newerBadge: rowShowsOpenBadge(newerRow),
      newerTimestamp: newerRow.textContent?.includes(formattedNewerUpdatedAt) ?? false,
      newerTitle: newerRow.querySelector('p.type-body')?.textContent ?? null,
      olderBadge: rowShowsOpenBadge(olderRow),
      olderTimestamp: olderRow.textContent?.includes(formattedOlderUpdatedAt) ?? false,
      olderTitle: olderRow.querySelector('p.type-body')?.textContent ?? null,
      virtualizerCalls: useVirtualizerMock.mock.calls.length > 0,
    }).toStrictEqual({
      dialog: true,
      formatCalls: 2,
      invalidBadge: false,
      invalidTimestamp: '',
      invalidTitle: 'Second',
      newerBadge: true,
      newerTimestamp: true,
      newerTitle: 'Third',
      olderBadge: true,
      olderTimestamp: true,
      olderTitle: 'First',
      virtualizerCalls: true,
    });
  });

  it('reads the store arrays a bounded number of times for many rendered rows', () => {
    const conversations = Array.from({ length: 8 }, (_, index) =>
      makeConversation(`conversation-${index}`, '2025-01-02T15:04:00.000Z')
    );
    const storeReads = { conversations: 0, openConversationIds: 0 };
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-0',
      get conversations() {
        storeReads.conversations += 1;
        return conversations;
      },
      get openConversationIds() {
        storeReads.openConversationIds += 1;
        return conversations.map(conversation => conversation.id);
      },
    };
    const { container } = renderHistoryHeaderSlot({ conversationStore: store });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));

    expect(container.querySelectorAll('[data-history-index]')).toHaveLength(8);
    expect(storeReads.conversations).toBeLessThanOrEqual(2);
    expect(storeReads.openConversationIds).toBeLessThanOrEqual(2);
  });

  it('resets pagination on reopen and dismisses with Escape', () => {
    const conversations = Array.from({ length: 150 }, (_, index) =>
      makeConversation(`conversation-${index}`, '2025-01-02T15:04:00.000Z')
    );
    const store = makeStore(
      conversations,
      conversations.map(conversation => conversation.id)
    );
    const { container } = renderHistoryHeaderSlot({ conversationStore: store });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(container.querySelectorAll('[data-history-index]')).toHaveLength(100);

    fireEvent.click(screen.getByRole('button', { name: 'Show 100 more conversations' }));
    expect(container.querySelectorAll('[data-history-index]')).toHaveLength(150);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(container.querySelectorAll('[data-history-index]')).toHaveLength(100);
  });

  it('preserves Open and Delete callbacks', () => {
    const conversations = [makeConversation('conversation-1', '2025-01-02T15:04:00.000Z', 'Solo')];
    const store = makeStore(conversations, ['conversation-1']);
    const onOpenConversation = vi.fn();
    const onDeleteConversation = vi.fn();
    renderHistoryHeaderSlot({
      conversationStore: store,
      onDeleteConversation,
      onOpenConversation,
    });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Solo' }));

    expect(onOpenConversation).toHaveBeenCalledWith('conversation-1');
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Solo' }));

    expect(onDeleteConversation).toHaveBeenCalledWith('conversation-1');
    expect(screen.getByRole('dialog')).toBeDefined();
  });

  it('header slot defers reading the conversation store until History opens', () => {
    const conversations: StoredAgentConversation[] = [
      makeConversation('conversation-1', '2025-01-02T15:04:00.000Z', 'First'),
    ];
    const reads = { conversations: 0 };
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      get conversations() {
        reads.conversations += 1;
        return conversations;
      },
      openConversationIds: ['conversation-1'],
    };
    const onDeleteConversation = vi.fn();
    const onOpenConversation = vi.fn();
    renderHistoryHeaderSlot({
      conversationStore: store,
      onDeleteConversation,
      onOpenConversation,
    });

    expect(reads.conversations).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'History' }));

    expect(reads.conversations).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Open First' }));

    expect(onOpenConversation).toHaveBeenCalledWith('conversation-1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
