/* eslint-disable max-lines */
import { atom } from 'jotai';
import type { AgentConversationEvent, AgentMode } from './agent-conversation';

export interface StoredAgentConversation {
  readonly events: AgentConversationEvent[];
  /** False while a closed conversation's event list awaits on-demand hydration. */
  readonly eventsLoaded?: boolean;
  /** Cached history title for an unhydrated conversation. */
  readonly displayTitle?: string;
  /** Cached user-message presence for an unhydrated conversation. */
  readonly hasUserMessage?: boolean;
  readonly id: string;
  readonly mode?: AgentMode;
  readonly model?: string;
  readonly selectedTabId?: number;
  readonly thinkingEffort?: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface StoredAgentConversationStore {
  readonly activeConversationId: string;
  readonly conversations: StoredAgentConversation[];
  readonly openConversationIds: string[];
  /** IDs retained for unreadable persisted items; never reused for a new conversation. */
  readonly reservedConversationIds?: readonly string[];
}

/*
 * The in-memory conversation store owned by `useStoredAgentConversations`.
 * This is the single source of truth for the active conversation and its mode;
 * readers (like WorkflowSettings) derive from it instead of mirroring copies.
 */
export const conversationStoreAtom = atom<StoredAgentConversationStore | undefined>();
type StoredConversationSettings = Partial<
  Pick<StoredAgentConversation, 'mode' | 'model' | 'thinkingEffort'>
> & {
  readonly selectedTabId?: number | undefined;
};
interface CreateStoredConversationOptions {
  readonly number: number;
  readonly settings?: StoredConversationSettings;
  readonly titleNumber?: number;
}

const conversationIdPrefix = 'conversation-';
const defaultConversationTitlePrefix = 'Conversation';
const maxTitleLength = 36;

/** Legacy seeded assistant greeting; stripped on load. */
export const LEGACY_CONVERSATION_GREETING = 'Pick a tab and ask Kilo to inspect it.';

export const getConversationEmptyHint = ({
  targetTabTitle,
}: {
  readonly targetTabTitle: string | undefined;
}): string =>
  targetTabTitle === undefined
    ? 'Pick a tab, then ask Kilo about it.'
    : `Ask Kilo about ${targetTabTitle}.`;

export const stripLegacyLeadingGreeting = (
  events: AgentConversationEvent[]
): AgentConversationEvent[] => {
  const [first] = events;

  if (
    first !== undefined &&
    first.type === 'message' &&
    first.role === 'assistant' &&
    first.text === LEGACY_CONVERSATION_GREETING
  ) {
    return events.slice(1);
  }

  return events;
};

const withStrippedLegacyGreeting = (
  conversation: StoredAgentConversation
): StoredAgentConversation => ({
  ...conversation,
  events: stripLegacyLeadingGreeting(conversation.events),
});

const getConversationNumber = (id: string): number => {
  if (!id.startsWith(conversationIdPrefix)) {
    return 0;
  }

  const value = Number(id.slice(conversationIdPrefix.length));

  return Number.isInteger(value) && value > 0 ? value : 0;
};

const getNextConversationNumber = ({
  conversations,
  reservedConversationIds = [],
}: StoredAgentConversationStore): number => {
  let maxNumber = 0;
  for (const conversation of conversations) {
    maxNumber = Math.max(maxNumber, getConversationNumber(conversation.id));
  }
  for (const conversationId of reservedConversationIds) {
    maxNumber = Math.max(maxNumber, getConversationNumber(conversationId));
  }
  return maxNumber + 1;
};

const mergeReservedConversationIds = (
  ...lists: readonly (readonly string[] | undefined)[]
): readonly string[] | undefined => {
  const merged = new Set<string>();
  for (const list of lists) {
    if (list !== undefined) {
      for (const conversationId of list) {
        merged.add(conversationId);
      }
    }
  }
  return merged.size === 0 ? undefined : [...merged];
};

const createConversationId = (number: number): string => `${conversationIdPrefix}${number}`;
const createConversationTitle = (number: number): string =>
  `${defaultConversationTitlePrefix} ${number}`;
const nowIso = (): string => new Date().toISOString();

const removeSelectedTabId = (conversation: StoredAgentConversation): StoredAgentConversation => ({
  events: conversation.events,
  ...(conversation.eventsLoaded === undefined ? {} : { eventsLoaded: conversation.eventsLoaded }),
  ...(conversation.displayTitle === undefined ? {} : { displayTitle: conversation.displayTitle }),
  ...(conversation.hasUserMessage === undefined
    ? {}
    : { hasUserMessage: conversation.hasUserMessage }),
  id: conversation.id,
  ...(conversation.mode === undefined ? {} : { mode: conversation.mode }),
  ...(conversation.model === undefined ? {} : { model: conversation.model }),
  ...(conversation.thinkingEffort === undefined
    ? {}
    : { thinkingEffort: conversation.thinkingEffort }),
  title: conversation.title,
  updatedAt: conversation.updatedAt,
});

const applyStoredConversationSettings = (
  conversation: StoredAgentConversation,
  settings: StoredConversationSettings
): StoredAgentConversation => {
  const conversationWithSettings: StoredAgentConversation = {
    ...conversation,
    ...(settings.mode === undefined ? {} : { mode: settings.mode }),
    ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.thinkingEffort === undefined ? {} : { thinkingEffort: settings.thinkingEffort }),
  };

  if (!('selectedTabId' in settings)) {
    return conversationWithSettings;
  }

  return settings.selectedTabId === undefined
    ? removeSelectedTabId(conversationWithSettings)
    : { ...conversationWithSettings, selectedTabId: settings.selectedTabId };
};

const isUserMessage = (event: AgentConversationEvent): boolean =>
  event.type === 'message' && event.role === 'user';

const getOpenConversationIds = (store: StoredAgentConversationStore): string[] =>
  store.openConversationIds.filter(conversationId =>
    store.conversations.some(conversation => conversation.id === conversationId)
  );

export const createDefaultStoredConversations = (
  defaultEvents: AgentConversationEvent[] = [],
  reservedConversationIds?: readonly string[]
): StoredAgentConversationStore => {
  const number = getNextConversationNumber({
    activeConversationId: '',
    conversations: [],
    openConversationIds: [],
    ...(reservedConversationIds === undefined ? {} : { reservedConversationIds }),
  });
  const conversationId = createConversationId(number);

  return {
    activeConversationId: conversationId,
    conversations: [
      {
        events: defaultEvents,
        id: conversationId,
        title: createConversationTitle(1),
        updatedAt: nowIso(),
      },
    ],
    openConversationIds: [conversationId],
    ...(reservedConversationIds === undefined || reservedConversationIds.length === 0
      ? {}
      : { reservedConversationIds }),
  };
};

const createStoredConversation = ({
  number,
  settings = {},
  titleNumber = number,
}: CreateStoredConversationOptions): StoredAgentConversation =>
  applyStoredConversationSettings(
    {
      events: [],
      id: createConversationId(number),
      title: createConversationTitle(titleNumber),
      updatedAt: nowIso(),
    },
    settings
  );

const createFallbackOpenConversation = (
  store: StoredAgentConversationStore
): StoredAgentConversation => {
  const nextNumber = getNextConversationNumber(store);

  return createStoredConversation({ number: nextNumber, titleNumber: 1 });
};

export const getOpenStoredConversations = (
  store: StoredAgentConversationStore
): StoredAgentConversation[] =>
  getOpenConversationIds(store)
    .map(conversationId =>
      store.conversations.find(conversation => conversation.id === conversationId)
    )
    .filter((conversation): conversation is StoredAgentConversation => conversation !== undefined);

export const getSortedStoredConversationHistory = (
  store: StoredAgentConversationStore
): StoredAgentConversation[] =>
  store.conversations
    .filter(conversation => !isStoredConversationEmpty(conversation))
    .toSorted((first, second) => second.updatedAt.localeCompare(first.updatedAt));

export const isStoredConversationOpen = (
  store: StoredAgentConversationStore,
  conversationId: string
): boolean => getOpenConversationIds(store).includes(conversationId);

export const isStoredConversationHydrated = (conversation: StoredAgentConversation): boolean =>
  conversation.eventsLoaded !== false;

export const isStoredConversationEmpty = (conversation: StoredAgentConversation): boolean => {
  if (conversation.eventsLoaded === false) {
    return conversation.hasUserMessage === false;
  }
  return !conversation.events.some(isUserMessage);
};

const ensureOpenConversation = (
  store: StoredAgentConversationStore
): StoredAgentConversationStore => {
  const openConversationIds = getOpenConversationIds(store);

  if (openConversationIds.length > 0) {
    return openConversationIds.includes(store.activeConversationId)
      ? { ...store, openConversationIds }
      : { ...store, activeConversationId: openConversationIds[0] ?? '', openConversationIds };
  }

  const conversation = createFallbackOpenConversation(store);

  return {
    ...store,
    activeConversationId: conversation.id,
    conversations: [...store.conversations, conversation],
    openConversationIds: [conversation.id],
  };
};

export const createNextStoredConversation = (
  store: StoredAgentConversationStore,
  settings: StoredConversationSettings = {}
): StoredAgentConversationStore => {
  const nextNumber = getNextConversationNumber(store);
  const conversation = createStoredConversation({ number: nextNumber, settings });

  return {
    ...store,
    activeConversationId: conversation.id,
    conversations: [...store.conversations, conversation],
    openConversationIds: [...getOpenConversationIds(store), conversation.id],
  };
};

export const getActiveStoredConversation = (
  store: StoredAgentConversationStore
): StoredAgentConversation => {
  const activeConversation = store.conversations.find(
    conversation => conversation.id === store.activeConversationId
  );

  return (
    activeConversation ??
    getOpenStoredConversations(store)[0] ??
    createStoredConversation({ number: getNextConversationNumber(store), titleNumber: 1 })
  );
};

export const setActiveStoredConversation = (
  store: StoredAgentConversationStore,
  conversationId: string
): StoredAgentConversationStore =>
  isStoredConversationOpen(store, conversationId)
    ? { ...store, activeConversationId: conversationId }
    : store;

export const updateStoredConversationEvents = (
  store: StoredAgentConversationStore,
  conversationId: string,
  updateEvents: (events: AgentConversationEvent[]) => AgentConversationEvent[]
): StoredAgentConversationStore => ({
  ...store,
  conversations: store.conversations.map(conversation =>
    conversation.id === conversationId
      ? { ...conversation, events: updateEvents(conversation.events), updatedAt: nowIso() }
      : conversation
  ),
});

export const updateStoredConversationSettings = (
  store: StoredAgentConversationStore,
  conversationId: string,
  settings: StoredConversationSettings
): StoredAgentConversationStore => ({
  ...store,
  conversations: store.conversations.map(conversation =>
    conversation.id === conversationId
      ? applyStoredConversationSettings(conversation, settings)
      : conversation
  ),
});

export const updateActiveStoredConversationEvents = (
  store: StoredAgentConversationStore,
  events: AgentConversationEvent[]
): StoredAgentConversationStore =>
  updateStoredConversationEvents(store, store.activeConversationId, () => events);

export const closeStoredConversationTab = (
  store: StoredAgentConversationStore,
  conversationId: string
): StoredAgentConversationStore => {
  if (!isStoredConversationOpen(store, conversationId)) {
    return store;
  }

  const closedConversation = store.conversations.find(
    conversation => conversation.id === conversationId
  );
  const openConversationIds = getOpenConversationIds(store).filter(
    currentId => currentId !== conversationId
  );
  const conversations =
    closedConversation !== undefined && isStoredConversationEmpty(closedConversation)
      ? store.conversations.filter(conversation => conversation.id !== conversationId)
      : store.conversations;
  const nextStore = {
    ...store,
    activeConversationId:
      store.activeConversationId === conversationId
        ? (openConversationIds[0] ?? '')
        : store.activeConversationId,
    conversations,
    openConversationIds,
  };

  return ensureOpenConversation(nextStore);
};

export const deleteStoredConversation = (
  store: StoredAgentConversationStore,
  conversationId: string
): StoredAgentConversationStore => {
  if (!store.conversations.some(conversation => conversation.id === conversationId)) {
    return store;
  }

  const conversations = store.conversations.filter(
    conversation => conversation.id !== conversationId
  );
  const openConversationIds = getOpenConversationIds(store).filter(
    currentId => currentId !== conversationId
  );

  if (conversations.length === 0) {
    const conversation = createFallbackOpenConversation(store);

    return {
      ...store,
      activeConversationId: conversation.id,
      conversations: [conversation],
      openConversationIds: [conversation.id],
    };
  }

  const nextStore = {
    ...store,
    activeConversationId:
      store.activeConversationId === conversationId
        ? (openConversationIds[0] ?? '')
        : store.activeConversationId,
    conversations,
    openConversationIds,
  };

  return ensureOpenConversation(nextStore);
};

export const openStoredConversation = ({
  conversationId,
  isActiveConversationEmpty,
  store,
}: {
  readonly conversationId: string;
  readonly isActiveConversationEmpty: boolean;
  readonly store: StoredAgentConversationStore;
}): StoredAgentConversationStore => {
  if (!store.conversations.some(conversation => conversation.id === conversationId)) {
    return store;
  }

  if (isStoredConversationOpen(store, conversationId)) {
    return { ...store, activeConversationId: conversationId };
  }

  const { activeConversationId } = store;
  const openConversationIds = getOpenConversationIds(store);

  if (isActiveConversationEmpty && activeConversationId !== conversationId) {
    return {
      ...store,
      activeConversationId: conversationId,
      conversations: store.conversations.filter(
        conversation => conversation.id !== activeConversationId
      ),
      openConversationIds: [
        ...openConversationIds.filter(currentId => currentId !== activeConversationId),
        conversationId,
      ],
    };
  }

  return {
    ...store,
    activeConversationId: conversationId,
    openConversationIds: [...openConversationIds, conversationId],
  };
};

export const closeStoredConversation = (
  store: StoredAgentConversationStore,
  conversationId: string
): StoredAgentConversationStore => deleteStoredConversation(store, conversationId);

export const normalizeStoredConversations = ({
  legacyEvents,
  reservedConversationIds,
  store,
}: {
  readonly legacyEvents?: AgentConversationEvent[] | undefined;
  readonly reservedConversationIds?: readonly string[] | undefined;
  readonly store?: StoredAgentConversationStore | undefined;
} = {}): StoredAgentConversationStore => {
  const mergedReservedConversationIds = mergeReservedConversationIds(
    store?.reservedConversationIds,
    reservedConversationIds
  );
  if (store !== undefined && store.conversations.length > 0) {
    const strippedConversations = store.conversations.map(conversation =>
      withStrippedLegacyGreeting({
        ...conversation,
        updatedAt: conversation.updatedAt ?? nowIso(),
      })
    );
    const conversationIds = new Set(strippedConversations.map(conversation => conversation.id));
    const openConversationIds =
      store.openConversationIds.length === 0
        ? strippedConversations.map(conversation => conversation.id)
        : store.openConversationIds.filter(conversationId => conversationIds.has(conversationId));
    const openIdSet = new Set(openConversationIds);
    // Drop empty conversations that are not open (legacy greeting-only rows, closed empties).
    const conversations = strippedConversations.filter(
      conversation => openIdSet.has(conversation.id) || !isStoredConversationEmpty(conversation)
    );

    return ensureOpenConversation({
      activeConversationId: store.activeConversationId,
      conversations,
      openConversationIds,
      ...(mergedReservedConversationIds === undefined
        ? {}
        : { reservedConversationIds: mergedReservedConversationIds }),
    });
  }

  return createDefaultStoredConversations(
    stripLegacyLeadingGreeting(legacyEvents ?? []),
    mergedReservedConversationIds
  );
};

export const getStoredConversationDisplayTitle = (
  events: readonly AgentConversationEvent[]
): string | undefined => {
  for (const event of events) {
    if (event.type === 'message' && event.role === 'user' && event.text.trim() !== '') {
      const text = event.text.trim().replaceAll(/\s+/gu, ' ');

      return text.length <= maxTitleLength ? text : `${text.slice(0, maxTitleLength - 1)}...`;
    }
  }

  return undefined;
};

export const getStoredConversationTitle = (conversation: StoredAgentConversation): string => {
  if (conversation.eventsLoaded === false) {
    return conversation.displayTitle ?? conversation.title;
  }

  return getStoredConversationDisplayTitle(conversation.events) ?? conversation.title;
};
