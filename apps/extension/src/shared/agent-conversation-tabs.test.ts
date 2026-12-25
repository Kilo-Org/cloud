/* eslint-disable max-lines */
import { describe, expect, it } from 'vitest';
import { createAssistantMessage, createUserMessage } from './agent-conversation';
import {
  closeStoredConversationTab,
  closeStoredConversation,
  createDefaultStoredConversations,
  createNextStoredConversation,
  deleteStoredConversation,
  getSortedStoredConversationHistory,
  getStoredConversationTitle,
  LEGACY_CONVERSATION_GREETING,
  openStoredConversation,
  normalizeStoredConversations,
  updateActiveStoredConversationEvents,
} from './agent-conversation-tabs';

describe('agent conversation tabs', () => {
  it('migrates the previous single conversation into one active tab', () => {
    const legacyEvents = [createAssistantMessage('Existing reply')];

    expect(normalizeStoredConversations({ legacyEvents })).toMatchObject({
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: legacyEvents,
          id: 'conversation-1',
          title: 'Conversation 1',
        },
      ],
    });
  });

  it('keeps separate persisted histories for each tab', () => {
    const firstEvents = [createAssistantMessage('First tab')];
    const secondEvents = [createAssistantMessage('Second tab')];
    const store = createNextStoredConversation(
      updateActiveStoredConversationEvents(createDefaultStoredConversations(), firstEvents)
    );

    const updatedStore = updateActiveStoredConversationEvents(store, secondEvents);

    expect(updatedStore.conversations).toMatchObject([
      { events: firstEvents, title: 'Conversation 1' },
      { events: secondEvents, title: 'Conversation 2' },
    ]);
  });

  it('keeps one default tab after closing the last conversation', () => {
    const defaultStore = createDefaultStoredConversations();

    expect(closeStoredConversation(defaultStore, defaultStore.activeConversationId)).toMatchObject({
      activeConversationId: 'conversation-2',
      conversations: [
        {
          title: 'Conversation 1',
        },
      ],
    });
  });

  it('labels a tab from the first user message when available', () => {
    expect(
      getStoredConversationTitle({
        events: [createAssistantMessage('Hello'), createUserMessage('Summarize this article')],
        id: 'conversation-1',
        title: 'Conversation 1',
        updatedAt: '2026-06-24T10:00:00.000Z',
      })
    ).toBe('Summarize this article');
  });

  describe('closeStoredConversationTab empty deletion', () => {
    it('removes an empty conversation from storage when its tab is closed', () => {
      const store = createNextStoredConversation(createDefaultStoredConversations());

      const updatedStore = closeStoredConversationTab(store, 'conversation-2');

      expect(updatedStore.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
      ]);
      expect(updatedStore.openConversationIds).toStrictEqual(['conversation-1']);
    });

    it('keeps a non-empty conversation in history when its tab is closed', () => {
      const withUserMessage = updateActiveStoredConversationEvents(
        createDefaultStoredConversations(),
        [createUserMessage('Keep me in history')]
      );
      const store = createNextStoredConversation(withUserMessage);
      // Conversation-1 has a user message; close it while conversation-2 (empty) stays open.
      const updatedStore = closeStoredConversationTab(store, 'conversation-1');

      expect(updatedStore.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
        'conversation-2',
      ]);
      expect(updatedStore.openConversationIds).toStrictEqual(['conversation-2']);
      expect(
        getSortedStoredConversationHistory(updatedStore).map(conversation => conversation.id)
      ).toStrictEqual(['conversation-1']);
    });
  });

  it('deletes a conversation from history', () => {
    const store = createNextStoredConversation(createDefaultStoredConversations());

    const updatedStore = deleteStoredConversation(store, 'conversation-2');

    expect(updatedStore.conversations.map(conversation => conversation.id)).toStrictEqual([
      'conversation-1',
    ]);
    expect(updatedStore.openConversationIds).toStrictEqual(['conversation-1']);
  });

  describe('sorted stored conversation history', () => {
    it('returns only conversations with a user message, sorted by updated time', () => {
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [createUserMessage('Older user message')],
              id: 'conversation-1',
              title: 'Older',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [createUserMessage('Newer user message')],
              id: 'conversation-2',
              title: 'Newer',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
            {
              events: [],
              id: 'conversation-3',
              title: 'Empty open',
              updatedAt: '2026-06-24T12:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1', 'conversation-3'],
        },
      });

      expect(
        getSortedStoredConversationHistory(store).map(conversation => conversation.id)
      ).toStrictEqual(['conversation-2', 'conversation-1']);
    });
  });

  it('reuses an empty active tab when opening a closed history conversation', () => {
    const store = normalizeStoredConversations({
      store: {
        activeConversationId: 'conversation-1',
        conversations: [
          {
            events: [],
            id: 'conversation-1',
            title: 'Conversation 1',
            updatedAt: '2026-06-24T10:00:00.000Z',
          },
          {
            events: [createUserMessage('Restore this')],
            id: 'conversation-2',
            title: 'Conversation 2',
            updatedAt: '2026-06-24T11:00:00.000Z',
          },
        ],
        openConversationIds: ['conversation-1'],
      },
    });

    const updatedStore = openStoredConversation({
      conversationId: 'conversation-2',
      isActiveConversationEmpty: true,
      store,
    });

    expect(updatedStore.activeConversationId).toBe('conversation-2');
    expect(updatedStore.openConversationIds).toStrictEqual(['conversation-2']);
    expect(updatedStore.conversations.map(conversation => conversation.id)).toStrictEqual([
      'conversation-2',
    ]);
  });

  describe('legacy greeting strip (A2.4)', () => {
    it('strips a leading legacy greeting from a modern stored conversation', () => {
      const laterUser = createUserMessage('After greeting');
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [createAssistantMessage(LEGACY_CONVERSATION_GREETING), laterUser],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1'],
        },
      });

      expect(store.conversations[0]?.events).toStrictEqual([laterUser]);
    });

    it('strips a leading legacy greeting from legacyEvents-only input', () => {
      const laterAssistant = createAssistantMessage('Real reply');
      const store = normalizeStoredConversations({
        legacyEvents: [createAssistantMessage(LEGACY_CONVERSATION_GREETING), laterAssistant],
      });

      expect(store.conversations[0]?.events).toStrictEqual([laterAssistant]);
    });

    it('never strips a user message with the same greeting text', () => {
      const userGreeting = createUserMessage(LEGACY_CONVERSATION_GREETING);
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [userGreeting],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1'],
        },
      });

      expect(store.conversations[0]?.events).toStrictEqual([userGreeting]);
    });
  });

  describe('empty non-open conversation cleanup (A4.6)', () => {
    it('drops empty conversations that are not open during normalize', () => {
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [createUserMessage('Keep open')],
              id: 'conversation-1',
              title: 'Open',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [],
              id: 'conversation-2',
              title: 'Empty closed',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
            {
              events: [createAssistantMessage(LEGACY_CONVERSATION_GREETING)],
              id: 'conversation-3',
              title: 'Greeting-only closed',
              updatedAt: '2026-06-24T12:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1'],
        },
      });

      expect(store.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
      ]);
    });

    it('keeps empty conversations that are still open', () => {
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [],
              id: 'conversation-1',
              title: 'Empty open',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1'],
        },
      });

      expect(store.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
      ]);
      expect(store.conversations[0]?.events).toStrictEqual([]);
    });
  });

  describe('normalizeStoredConversations fallback initialization', () => {
    it('treats all stored conversations as open when openConversationIds is empty', () => {
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-2',
          conversations: [
            {
              events: [],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [createUserMessage('Second')],
              id: 'conversation-2',
              title: 'Conversation 2',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
          ],
          openConversationIds: [],
        },
      });

      expect(store.activeConversationId).toBe('conversation-2');
      expect(store.openConversationIds).toStrictEqual(['conversation-1', 'conversation-2']);
      expect(store.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
        'conversation-2',
      ]);
    });

    it('selects the first open conversation when activeConversationId is not open', () => {
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-2',
          conversations: [
            {
              events: [createUserMessage('First')],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [],
              id: 'conversation-3',
              title: 'Conversation 3',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1', 'conversation-3'],
        },
      });

      expect(store.activeConversationId).toBe('conversation-1');
      expect(store.openConversationIds).toStrictEqual(['conversation-1', 'conversation-3']);
    });

    it('creates a fallback open conversation when all open ids are dangling', () => {
      const userMessage = createUserMessage('Kept history');
      const store = normalizeStoredConversations({
        store: {
          activeConversationId: 'conversation-9',
          conversations: [
            {
              events: [userMessage],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [],
              id: 'conversation-2',
              title: 'Conversation 2',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-9'],
        },
      });

      expect(store.conversations.map(conversation => conversation.id)).toStrictEqual([
        'conversation-1',
        'conversation-2',
      ]);
      expect(store.conversations[0]?.events).toStrictEqual([userMessage]);
      expect(store.openConversationIds).toStrictEqual(['conversation-2']);
      expect(store.activeConversationId).toBe('conversation-2');
    });

    it('reserves skipped conversation ids when allocating fallback and new conversations', () => {
      const store = normalizeStoredConversations({
        reservedConversationIds: ['conversation-2'],
        store: {
          activeConversationId: 'conversation-2',
          conversations: [
            {
              events: [createUserMessage('Kept history')],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-2'],
        },
      });

      expect(store.activeConversationId).toBe('conversation-3');
      expect(store.reservedConversationIds).toStrictEqual(['conversation-2']);
      expect(createNextStoredConversation(store).activeConversationId).toBe('conversation-4');
    });

    it('allocates the default conversation past reserved ids when no conversations load', () => {
      const store = normalizeStoredConversations({
        reservedConversationIds: ['conversation-1'],
        store: {
          activeConversationId: 'conversation-1',
          conversations: [],
          openConversationIds: ['conversation-1'],
        },
      });

      expect(store.activeConversationId).toBe('conversation-2');
      expect(createNextStoredConversation(store).activeConversationId).toBe('conversation-3');
    });

    it('preserves reserved ids when deleting a conversation opens a fallback', () => {
      const store = normalizeStoredConversations({
        reservedConversationIds: ['conversation-3'],
        store: {
          activeConversationId: 'conversation-1',
          conversations: [
            {
              events: [createUserMessage('Kept history')],
              id: 'conversation-1',
              title: 'Conversation 1',
              updatedAt: '2026-06-24T10:00:00.000Z',
            },
            {
              events: [createUserMessage('Closed history')],
              id: 'conversation-2',
              title: 'Conversation 2',
              updatedAt: '2026-06-24T11:00:00.000Z',
            },
          ],
          openConversationIds: ['conversation-1'],
        },
      });

      const deleted = deleteStoredConversation(store, 'conversation-1');

      expect(deleted.reservedConversationIds).toStrictEqual(['conversation-3']);
      expect(deleted.activeConversationId).toBe('conversation-4');
      expect(createNextStoredConversation(deleted).activeConversationId).toBe('conversation-5');
    });
  });

  it('creates new conversations with zero events', () => {
    const store = createDefaultStoredConversations();

    expect(store.conversations[0]?.events).toStrictEqual([]);

    const next = createNextStoredConversation(store);

    expect(next.conversations[1]?.events).toStrictEqual([]);
  });

  it('keeps unhydrated closed history conversations with cached metadata', () => {
    const closedConversation = {
      displayTitle: 'Cached title',
      events: [],
      eventsLoaded: false,
      hasUserMessage: true,
      id: 'conversation-2',
      title: 'Conversation 2',
      updatedAt: '2026-06-29T00:00:00.000Z',
    };
    const store = normalizeStoredConversations({
      store: {
        activeConversationId: 'conversation-1',
        conversations: [
          {
            events: [createUserMessage('Open prompt')],
            id: 'conversation-1',
            title: 'Conversation 1',
            updatedAt: '2026-06-30T00:00:00.000Z',
          },
          closedConversation,
        ],
        openConversationIds: ['conversation-1'],
      },
    });

    const [, normalizedConversation] = store.conversations;
    expect(normalizedConversation).toMatchObject({
      displayTitle: 'Cached title',
      events: [],
      eventsLoaded: false,
      hasUserMessage: true,
      id: 'conversation-2',
    });
    expect(getStoredConversationTitle(normalizedConversation!)).toBe('Cached title');
    expect(
      getSortedStoredConversationHistory(store).map(conversation => conversation.id)
    ).toStrictEqual(['conversation-1', 'conversation-2']);
  });
});
