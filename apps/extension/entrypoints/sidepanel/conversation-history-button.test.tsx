/* eslint-disable capitalized-comments, id-length, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, jest/no-conditional-expect, jest/no-conditional-in-test, max-lines, no-unused-expressions, sort-keys, vitest/prefer-import-in-mock, vitest/prefer-called-times -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { getDefaultStore } from 'jotai';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
  events: [{ id: `user-${id}`, role: 'user', text: title, type: 'message' }],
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

const renderHistorySlot = ({
  conversationStore,
  onDeleteConversation = vi.fn(),
  onOpenConversation = vi.fn(),
}: {
  readonly conversationStore: StoredAgentConversationStore;
  readonly onDeleteConversation?: (conversationId: string) => void;
  readonly onOpenConversation?: (conversationId: string) => void;
}) => {
  const jotaiStore = getDefaultStore();
  jotaiStore.set(conversationStoreAtom, conversationStore);
  jotaiStore.set(conversationHistoryActionsAtom, {
    onDeleteConversation,
    onOpenConversation,
  });

  return render(createElement(ConversationHistoryHeaderSlot));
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
    const jotaiStore = getDefaultStore();
    jotaiStore.set(conversationHistoryActionsAtom, undefined);
    jotaiStore.set(conversationStoreAtom, undefined);
    vi.restoreAllMocks();
  });

  it('does no virtualizer or timestamp work while closed across streaming store updates', () => {
    const formatSpy = vi.spyOn(
      Intl.DateTimeFormat.prototype as { readonly format: unknown },
      'format',
      'get'
    );
    const conversations = [
      makeConversation('conversation-1', '2025-01-02T15:04:00.000Z'),
      makeConversation('conversation-2', 'not-a-date'),
    ];
    const store = makeStore(conversations, ['conversation-1']);
    const { container } = renderHistorySlot({ conversationStore: store });

    expect({
      dialog: screen.queryByRole('dialog') !== null,
      formatCalls: formatSpy.mock.calls.length,
      virtualizerCalls: useVirtualizerMock.mock.calls.length,
    }).toStrictEqual({ dialog: false, formatCalls: 0, virtualizerCalls: 0 });

    const streamingStore = makeStore(
      [makeConversation('conversation-1', '2025-01-02T15:05:00.000Z'), ...conversations.slice(1)],
      ['conversation-1']
    );

    act(() => {
      getDefaultStore().set(conversationStoreAtom, streamingStore);
    });

    act(() => {
      getDefaultStore().set(
        conversationStoreAtom,
        makeStore(
          [
            makeConversation('conversation-1', '2025-01-02T15:06:00.000Z'),
            ...conversations.slice(1),
          ],
          ['conversation-1']
        )
      );
    });

    expect({
      dialog: container.querySelector('[role="dialog"]') !== null,
      formatCalls: formatSpy.mock.calls.length,
      virtualizerCalls: useVirtualizerMock.mock.calls.length,
    }).toStrictEqual({ dialog: false, formatCalls: 0, virtualizerCalls: 0 });
  });

  it('renders open badges, formatted timestamps, and invalid-date output when open', () => {
    const validUpdatedAt = '2025-01-02T15:04:00.000Z';
    const invalidUpdatedAt = '2025-01-01T99:99:99.000Z';
    const olderUpdatedAt = '2025-01-01T15:04:00.000Z';
    const formattedUpdatedAt = historyFormatter.format(new Date(validUpdatedAt));
    const formattedOlderUpdatedAt = historyFormatter.format(new Date(olderUpdatedAt));
    const formatSpy = vi.spyOn(
      Intl.DateTimeFormat.prototype as { readonly format: unknown },
      'format',
      'get'
    );
    const conversations = [
      makeConversation('conversation-1', validUpdatedAt, 'First'),
      makeConversation('conversation-2', invalidUpdatedAt, 'Second'),
      makeConversation('conversation-3', olderUpdatedAt, 'Third'),
    ];
    const store: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations,
      openConversationIds: ['conversation-1', 'stale-conversation'],
    };
    const { container } = renderHistorySlot({ conversationStore: store });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));

    const firstRow = getRow(container, 0);
    const secondRow = getRow(container, 1);
    const thirdRow = getRow(container, 2);

    expect({
      dialog: screen.getByRole('dialog') !== null,
      firstHasBadge: rowShowsOpenBadge(firstRow),
      firstTimestamp: firstRow.textContent?.includes(formattedUpdatedAt) ?? false,
      formatCalls: formatSpy.mock.calls.length,
      secondHasBadge: rowShowsOpenBadge(secondRow),
      secondTimestamp: secondRow.querySelector('p.font-mono')?.textContent ?? null,
      thirdHasBadge: rowShowsOpenBadge(thirdRow),
      thirdTimestamp: thirdRow.textContent?.includes(formattedOlderUpdatedAt) ?? false,
      virtualizerCalls: useVirtualizerMock.mock.calls.length > 0,
    }).toStrictEqual({
      dialog: true,
      firstHasBadge: true,
      firstTimestamp: true,
      formatCalls: 2,
      secondHasBadge: false,
      secondTimestamp: '',
      thirdHasBadge: false,
      thirdTimestamp: true,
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
    const { container } = renderHistorySlot({ conversationStore: store });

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
    const { container } = renderHistorySlot({ conversationStore: store });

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
    renderHistorySlot({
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
      {
        events: [{ id: 'user-1', role: 'user', text: 'hi', type: 'message' }],
        id: 'conversation-1',
        title: 'First',
        updatedAt: '2025-01-02T15:04:00.000Z',
      },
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
    const jotaiStore = getDefaultStore();
    const onDeleteConversation = vi.fn();
    const onOpenConversation = vi.fn();
    jotaiStore.set(conversationStoreAtom, store);
    jotaiStore.set(conversationHistoryActionsAtom, {
      onDeleteConversation,
      onOpenConversation,
    });
    const getSpy = vi.spyOn(jotaiStore, 'get');
    const conversationStoreReads = (): number =>
      getSpy.mock.calls.filter(([atom]) => atom === conversationStoreAtom).length;

    render(createElement(ConversationHistoryHeaderSlot));

    expect({
      atomReads: conversationStoreReads(),
      conversations: reads.conversations,
    }).toStrictEqual({ atomReads: 0, conversations: 0 });

    fireEvent.click(screen.getByRole('button', { name: 'History' }));

    expect({
      atomReads: conversationStoreReads() > 0,
      conversations: reads.conversations > 0,
    }).toStrictEqual({ atomReads: true, conversations: true });

    fireEvent.click(screen.getByRole('button', { name: 'Open hi' }));

    expect(onOpenConversation).toHaveBeenCalledWith('conversation-1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
