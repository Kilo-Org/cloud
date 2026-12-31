/* eslint-disable max-lines -- the persisted-event migration table is one cohesive unit; splitting it would scatter the union's cases. */
import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useSetAtom } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  LEGACY_PAGE_TOOL_NAMES,
  conversationEventsSchema,
  storedConversationEventsSchema,
  storedConversationIndexSchema,
  storedConversationsSchema,
} from './agent-conversation-schemas';
import type {
  LegacyPageToolName,
  ParsedConversationEvent,
  StoredConversationIndex,
} from './agent-conversation-schemas';
import {
  ACCOUNT_STORE_KEYS,
  accountScope,
  accountScopeGeneration,
  conversationItemStoreKey,
  scopedStoreKey,
} from '@/src/shared/account-scope';
import { toPersistedConversationEvents } from '@/src/shared/agent-conversation-persistence';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import {
  conversationStoreAtom,
  getStoredConversationDisplayTitle,
  isStoredConversationHydrated,
  normalizeStoredConversations,
  stripLegacyLeadingGreeting,
} from '@/src/shared/agent-conversation-tabs';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import type {
  StoredAgentConversation,
  StoredAgentConversationStore,
} from '@/src/shared/agent-conversation-tabs';
export {
  closeStoredConversation,
  closeStoredConversationTab,
  createNextStoredConversation,
  deleteStoredConversation,
  getActiveStoredConversation,
  getOpenStoredConversations,
  getSortedStoredConversationHistory,
  getStoredConversationTitle,
  isStoredConversationEmpty,
  isStoredConversationHydrated,
  isStoredConversationOpen,
  openStoredConversation,
  setActiveStoredConversation,
  updateStoredConversationEvents,
  updateStoredConversationSettings,
} from '@/src/shared/agent-conversation-tabs';
export type { StoredAgentConversation } from '@/src/shared/agent-conversation-tabs';

export const MAX_STORED_CONVERSATIONS = 50;
export const MAX_STORED_EVENTS_PER_CONVERSATION = 500;
/* Both keys follow the panel's account, so a stale document writes only its own store. */
const conversationStoreKey = (): `local:${string}` =>
  scopedStoreKey(ACCOUNT_STORE_KEYS.agentConversations);
const legacyConversationStoreKey = (): `local:${string}` =>
  scopedStoreKey(ACCOUNT_STORE_KEYS.agentConversation);
const conversationStoreQueryKey = ['side-panel', 'agent-conversations'] as const;

// The retired page tools table is shared with the persisted schema so migration and validation stay in lockstep.
const isLegacyPageToolName = (name: string): name is LegacyPageToolName =>
  Object.hasOwn(LEGACY_PAGE_TOOL_NAMES, name);

// The retired call's fields are renamed to the replacement tool's arguments, so the migrated call carries names the replacement accepts.
const toMigratedBrowserArguments = (
  legacyName: LegacyPageToolName,
  event: {
    readonly elementId?: string | undefined;
    readonly query?: string | undefined;
  }
) => {
  switch (legacyName) {
    case 'find_in_page': {
      return event.query === undefined ? {} : { text: event.query };
    }
    case 'get_element_details': {
      return event.elementId === undefined ? {} : { target: event.elementId };
    }
    case 'get_page_snapshot': {
      return {};
    }
    case 'get_viewport_screenshot': {
      // `scale` is required by the vendored browser_take_screenshot contract; the retired viewport screenshot was CSS-scaled.
      return { scale: 'css' };
    }
  }
};

const normalizeParsedConversationEvents = (
  parsedEvents: readonly ParsedConversationEvent[]
): AgentConversationEvent[] => {
  const events: AgentConversationEvent[] = [];
  for (const event of parsedEvents) {
    switch (event.type) {
      case 'message': {
        events.push({
          id: event.id,
          role: event.role,
          ...(event.systemEnvironment === undefined
            ? {}
            : { systemEnvironment: event.systemEnvironment }),
          text: event.text,
          type: event.type,
        });
        break;
      }
      case 'compaction-summary': {
        events.push(event);
        break;
      }
      case 'thinking': {
        events.push(event);
        break;
      }
      case 'tool-result': {
        events.push({
          ...(event.error === undefined ? {} : { error: event.error }),
          id: event.id,
          ok: event.ok,
          toolCallId: event.toolCallId,
          type: event.type,
          ...(event.value === undefined ? {} : { value: event.value }),
        });
        break;
      }
      case 'tool-call': {
        // WebMCP events carry a webMcpOrigin field; must precede the call-shape branches.
        if ('webMcpOrigin' in event) {
          events.push({
            arguments: event.arguments,
            definitionSignature: event.definitionSignature,
            documentId: event.documentId,
            id: event.id,
            name: event.name,
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
            webMcpOrigin: event.webMcpOrigin,
          });
          break;
        }
        // A persisted eval call predates the Playwright tools; load it as the evaluate tool.
        if ('code' in event) {
          events.push({
            arguments: { function: event.code },
            id: event.id,
            name: 'kilo_browser_evaluate',
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
          });
          break;
        }
        // Remote MCP events carry a remoteToolName field.
        if ('remoteToolName' in event) {
          events.push({
            arguments: event.arguments,
            id: event.id,
            name: event.name,
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            remoteToolName: event.remoteToolName,
            serverId: event.serverId,
            serverName: event.serverName,
            type: event.type,
          });
          break;
        }
        // Browser and workflow calls share one shape, so the parsed event is already the event to keep; the optional fields are normalized for the union's exact optional type.
        if ('arguments' in event) {
          const { providerToolCallId, reasoningDetails, ...call } = event;
          events.push({
            ...call,
            ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
            ...(reasoningDetails === undefined ? {} : { reasoningDetails }),
          });
          break;
        }
        // A persisted retired page tool predates the Playwright tools; load it as its replacement.
        if (isLegacyPageToolName(event.name)) {
          events.push({
            arguments: toMigratedBrowserArguments(event.name, event),
            id: event.id,
            name: LEGACY_PAGE_TOOL_NAMES[event.name],
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
          });
          break;
        }
        events.push({
          id: event.id,
          ...(event.memoryId === undefined ? {} : { memoryId: event.memoryId }),
          name: event.name,
          ...(event.providerToolCallId === undefined
            ? {}
            : { providerToolCallId: event.providerToolCallId }),
          ...(event.query === undefined ? {} : { query: event.query }),
          ...(event.reasoningDetails === undefined
            ? {}
            : { reasoningDetails: event.reasoningDetails }),
          tabId: event.tabId,
          type: event.type,
        });
        break;
      }
      case 'error': {
        events.push({
          ...(event.action === undefined ? {} : { action: event.action }),
          ...(event.detail === undefined ? {} : { detail: event.detail }),
          id: event.id,
          ...(event.retry === undefined ? {} : { retry: event.retry }),
          title: event.title,
          type: event.type,
        });
        break;
      }
    }
  }

  const [first] = events;

  if (
    first !== undefined &&
    first.type === 'message' &&
    first.role === 'assistant' &&
    first.text.startsWith(SUMMARY_PREFIX)
  ) {
    events[0] = {
      id: first.id,
      text: first.text,
      type: 'compaction-summary',
    };
  }

  return events;
};

const normalizeConversationEvents = (value: unknown): AgentConversationEvent[] | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = conversationEventsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalizeParsedConversationEvents(parsed.data);
};

const isUserMessageEvent = (event: AgentConversationEvent): boolean =>
  event.type === 'message' && event.role === 'user';

const findLastUserMessageBefore = (
  events: readonly AgentConversationEvent[],
  beforeIndex: number
): AgentConversationEvent | undefined => {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== undefined && isUserMessageEvent(event)) {
      return event;
    }
  }
  return undefined;
};

const trimConversationEvents = (events: AgentConversationEvent[]): AgentConversationEvent[] => {
  if (events.length <= MAX_STORED_EVENTS_PER_CONVERSATION) {
    return events;
  }
  const maxRetained = MAX_STORED_EVENTS_PER_CONVERSATION;
  const start = events.length - maxRetained;
  let retained = events.slice(start);
  if (!retained.some(event => isUserMessageEvent(event))) {
    const lastUserMessage = findLastUserMessageBefore(events, start);
    if (lastUserMessage !== undefined) {
      retained = [lastUserMessage, ...events.slice(events.length - (maxRetained - 1))];
    }
  }
  const retainedToolCallIds = new Set<string>();
  for (const event of retained) {
    if (event.type === 'tool-call') {
      retainedToolCallIds.add(event.id);
    }
  }
  const filtered = retained.filter(
    event => event.type !== 'tool-result' || retainedToolCallIds.has(event.toolCallId)
  );
  return filtered.length === retained.length ? retained : filtered;
};

export const applyConversationRetention = (
  store: StoredAgentConversationStore
): StoredAgentConversationStore => {
  let conversations: StoredAgentConversation[] | undefined = undefined;

  for (const [index, conversation] of store.conversations.entries()) {
    const events = trimConversationEvents(conversation.events);
    if (events !== conversation.events) {
      conversations ??= [...store.conversations];
      conversations[index] = { ...conversation, events };
    }
  }

  const retained = conversations ?? store.conversations;
  if (retained.length > MAX_STORED_CONVERSATIONS) {
    const protectedIds = new Set([...store.openConversationIds, store.activeConversationId]);
    const evictable = retained
      .filter(conversation => !protectedIds.has(conversation.id))
      .toSorted((first, second) => first.updatedAt.localeCompare(second.updatedAt))
      .slice(0, retained.length - MAX_STORED_CONVERSATIONS);
    if (evictable.length > 0) {
      const evictedIds = new Set(evictable.map(conversation => conversation.id));
      conversations = retained.filter(conversation => !evictedIds.has(conversation.id));
    }
  }

  return conversations === undefined ? store : { ...store, conversations };
};

export const normalizeStoredConversationStore = (
  value: unknown
): StoredAgentConversationStore | undefined => {
  const parsed = storedConversationsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalizeStoredConversations({
    store: {
      activeConversationId: parsed.data.activeConversationId,
      conversations: parsed.data.conversations.map(conversation => ({
        events: normalizeParsedConversationEvents(conversation.events),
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
        updatedAt: conversation.updatedAt ?? new Date().toISOString(),
      })),
      openConversationIds: parsed.data.openConversationIds ?? [],
    },
  });
};

export const toPersistedConversationStore = (
  store: StoredAgentConversationStore
): StoredAgentConversationStore => {
  const retained = applyConversationRetention(store);
  let conversations: StoredAgentConversationStore['conversations'] | undefined = undefined;

  for (const [index, conversation] of retained.conversations.entries()) {
    const events = toPersistedConversationEvents(conversation.events);
    if (events !== conversation.events) {
      conversations ??= [...retained.conversations];
      conversations[index] = { ...conversation, events };
    }
  }

  return conversations === undefined ? retained : { ...retained, conversations };
};

type StoredConversationMetadata = StoredConversationIndex['conversations'][number];

const getConversationDisplayTitle = (conversation: StoredAgentConversation): string | undefined =>
  conversation.eventsLoaded === false
    ? conversation.displayTitle
    : getStoredConversationDisplayTitle(conversation.events);

const getConversationHasUserMessage = (
  conversation: StoredAgentConversation
): boolean | undefined =>
  conversation.eventsLoaded === false
    ? conversation.hasUserMessage
    : conversation.events.some(isUserMessageEvent);

const toStoredConversationMetadata = (
  conversation: StoredAgentConversation
): StoredConversationMetadata => {
  const displayTitle = getConversationDisplayTitle(conversation);
  const hasUserMessage = getConversationHasUserMessage(conversation);

  return {
    ...(displayTitle === undefined ? {} : { displayTitle }),
    ...(hasUserMessage === undefined ? {} : { hasUserMessage }),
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
  };
};

const toSkippedConversationMetadata = (
  conversation: StoredAgentConversation
): StoredConversationMetadata => ({
  ...toStoredConversationMetadata(conversation),
  skipped: true,
});

const toPersistedConversationIndex = (
  store: StoredAgentConversationStore,
  skippedConversations: readonly StoredConversationMetadata[] = []
) => ({
  activeConversationId: store.activeConversationId,
  conversations: [
    ...store.conversations.map(toStoredConversationMetadata),
    ...skippedConversations.map(metadata => ({ ...metadata, skipped: true })),
  ],
  openConversationIds: [...store.openConversationIds],
  version: 2 as const,
});

export interface PersistedConversationSnapshot {
  readonly activeConversationId: string;
  readonly conversationOrder: readonly string[];
  readonly conversations: ReadonlyMap<string, StoredAgentConversation>;
  /** Forces one rewrite after loading an index that needs backfilled metadata or skip markers. */
  readonly indexDirty?: boolean;
  readonly knownConversationIds: ReadonlySet<string>;
  readonly openConversationIds: readonly string[];
  readonly skippedConversations?: readonly StoredConversationMetadata[];
  readonly sourceEvents: ReadonlyMap<string, AgentConversationEvent[]>;
}

export interface ConversationPersistencePlan {
  readonly removeKeys: readonly `local:${string}`[];
  readonly snapshot: PersistedConversationSnapshot;
  readonly writes: readonly { readonly key: `local:${string}`; readonly value: unknown }[];
}

const sameStringList = (first: readonly string[], second: readonly string[]): boolean =>
  first.length === second.length && first.every((value, index) => value === second[index]);

const sameConversationMetadata = (
  first: StoredAgentConversation,
  second: StoredAgentConversation
): boolean =>
  first.id === second.id &&
  getConversationDisplayTitle(first) === getConversationDisplayTitle(second) &&
  getConversationHasUserMessage(first) === getConversationHasUserMessage(second) &&
  first.mode === second.mode &&
  first.model === second.model &&
  first.selectedTabId === second.selectedTabId &&
  first.thinkingEffort === second.thinkingEffort &&
  first.title === second.title &&
  first.updatedAt === second.updatedAt;

const sameSkippedConversations = (
  previous: readonly StoredConversationMetadata[] | undefined,
  next: readonly StoredConversationMetadata[]
): boolean => {
  if (previous === undefined) {
    return next.length === 0;
  }
  return (
    previous.length === next.length && previous.every((metadata, index) => metadata === next[index])
  );
};

const sameIndexMetadata = (
  snapshot: PersistedConversationSnapshot,
  store: StoredAgentConversationStore,
  skippedConversations: readonly StoredConversationMetadata[]
): boolean =>
  snapshot.activeConversationId === store.activeConversationId &&
  sameStringList(snapshot.openConversationIds, store.openConversationIds) &&
  snapshot.conversationOrder.length === store.conversations.length &&
  store.conversations.every((conversation, index) => {
    const previousId = snapshot.conversationOrder[index];
    const previous = previousId === undefined ? undefined : snapshot.conversations.get(previousId);
    return previous !== undefined && sameConversationMetadata(previous, conversation);
  }) &&
  sameSkippedConversations(snapshot.skippedConversations, skippedConversations);

const sameEventList = (
  previous: readonly AgentConversationEvent[] | undefined,
  next: readonly AgentConversationEvent[]
): boolean => {
  if (previous === next) {
    return true;
  }
  if (previous === undefined || previous.length !== next.length) {
    return false;
  }
  return previous.every((event, index) => event === next[index]);
};

type MaybePromise<Value> = Promise<Value> | Value;

interface ConversationBatchStorage {
  getItems?(keys: readonly `local:${string}`[]): MaybePromise<unknown>;
  setItems?(
    items: readonly { readonly key: `local:${string}`; readonly value: unknown }[]
  ): MaybePromise<void>;
  removeItems?(keys: readonly `local:${string}`[]): MaybePromise<void>;
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- WXT's storage type omits the optional batch methods probed at runtime.
const batchStorage = storage as unknown as ConversationBatchStorage;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- batch storage returns are normalized across WXT's array and record shapes.
  typeof value === 'object' && value !== null && !Array.isArray(value);

const recordConversationItems = (
  values: Map<string, unknown>,
  keys: readonly `local:${string}`[],
  raw: unknown
): void => {
  if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- batch entry keys are validated structurally before reading.
      if (isRecord(entry) && typeof entry['key'] === 'string' && 'value' in entry) {
        values.set(entry['key'], entry['value']);
      } else {
        const key = keys[index];
        if (key !== undefined) {
          values.set(key, entry);
        }
      }
    }
    return;
  }
  if (!isRecord(raw)) {
    return;
  }
  for (const key of keys) {
    if (Object.hasOwn(raw, key)) {
      values.set(key, raw[key]);
    }
  }
};

const readConversationItems = async (
  keys: readonly `local:${string}`[]
): Promise<Map<string, unknown>> => {
  const values = new Map<string, unknown>();
  if (keys.length === 0) {
    return values;
  }
  if (batchStorage.getItems !== undefined) {
    recordConversationItems(values, keys, await batchStorage.getItems(keys));
    return values;
  }
  const entries = await Promise.all(
    keys.map(async key => [key, await storage.getItem(key)] as const)
  );
  for (const [key, value] of entries) {
    values.set(key, value);
  }
  return values;
};

interface HydrationReadResult {
  readonly failedItemKeys: ReadonlySet<string>;
  readonly items: Map<string, unknown>;
}

const readHydrationConversationItems = async (
  keys: readonly `local:${string}`[]
): Promise<HydrationReadResult> => {
  const items = new Map<string, unknown>();
  const failedItemKeys = new Set<string>();
  if (keys.length === 0) {
    return { failedItemKeys, items };
  }
  if (batchStorage.getItems !== undefined) {
    recordConversationItems(items, keys, await batchStorage.getItems(keys));
    return { failedItemKeys, items };
  }
  // Each key is an independent single-item read, so one rejection does not discard the others.
  const results = await Promise.allSettled(
    keys.map(async key => ({ key, value: await storage.getItem(key) }))
  );
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      items.set(result.value.key, result.value.value);
    } else {
      const key = keys[index];
      if (key !== undefined) {
        failedItemKeys.add(key);
      }
    }
  }
  return { failedItemKeys, items };
};

const writeConversationItems = async (
  items: readonly { readonly key: `local:${string}`; readonly value: unknown }[]
): Promise<void> => {
  if (items.length === 0) {
    return;
  }
  if (batchStorage.setItems !== undefined) {
    await batchStorage.setItems(items);
    return;
  }
  for (const item of items) {
    // eslint-disable-next-line no-await-in-loop -- the single-item fallback preserves write order when batching is unavailable.
    await storage.setItem(item.key, item.value);
  }
};

const removeConversationItems = async (keys: readonly `local:${string}`[]): Promise<void> => {
  if (keys.length === 0) {
    return;
  }
  if (batchStorage.removeItems !== undefined) {
    await batchStorage.removeItems(keys);
    return;
  }
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop -- the single-item fallback preserves removal order when batching is unavailable.
    await storage.removeItem(key);
  }
};

interface ConversationStoreScope {
  readonly account: string | null;
  readonly generation: number;
  readonly legacyKey: `local:${string}`;
  readonly storeKey: `local:${string}`;
}

interface LoadedConversationStore extends ConversationStoreScope {
  readonly needsLegacyCleanup: boolean;
  readonly persistedSnapshot: PersistedConversationSnapshot | undefined;
  readonly store: StoredAgentConversationStore;
}

const emptyLoadedConversationStore = (scope: ConversationStoreScope): LoadedConversationStore => ({
  ...scope,
  needsLegacyCleanup: false,
  persistedSnapshot: undefined,
  store: normalizeStoredConversations(),
});

const toUnhydratedConversation = (
  metadata: StoredConversationMetadata
): StoredAgentConversation => ({
  events: [],
  eventsLoaded: false,
  id: metadata.id,
  ...(metadata.displayTitle === undefined ? {} : { displayTitle: metadata.displayTitle }),
  ...(metadata.hasUserMessage === undefined ? {} : { hasUserMessage: metadata.hasUserMessage }),
  ...(metadata.mode === undefined ? {} : { mode: metadata.mode }),
  ...(metadata.model === undefined ? {} : { model: metadata.model }),
  ...(metadata.selectedTabId === undefined ? {} : { selectedTabId: metadata.selectedTabId }),
  ...(metadata.thinkingEffort === undefined ? {} : { thinkingEffort: metadata.thinkingEffort }),
  title: metadata.title,
  updatedAt: metadata.updatedAt ?? new Date().toISOString(),
});

const buildLoadedPartitionedConversationStore = ({
  index,
  indexDirty,
  loadedConversations,
  scope,
  skippedConversations,
}: {
  readonly index: StoredConversationIndex;
  readonly indexDirty: boolean;
  readonly loadedConversations: StoredAgentConversation[];
  readonly scope: ConversationStoreScope;
  readonly skippedConversations: StoredConversationMetadata[];
}): LoadedConversationStore => {
  const persistedSnapshot: PersistedConversationSnapshot = {
    activeConversationId: index.activeConversationId,
    conversationOrder: loadedConversations.map(conversation => conversation.id),
    conversations: new Map(
      loadedConversations.map(conversation => [conversation.id, conversation])
    ),
    indexDirty,
    knownConversationIds: new Set(index.conversations.map(conversation => conversation.id)),
    openConversationIds: [...index.openConversationIds],
    skippedConversations,
    sourceEvents: new Map(
      loadedConversations
        .filter(conversation => isStoredConversationHydrated(conversation))
        .map(conversation => [conversation.id, conversation.events])
    ),
  };
  const hydrated = normalizeStoredConversations({
    reservedConversationIds: skippedConversations.map(metadata => metadata.id),
    store: {
      activeConversationId: index.activeConversationId,
      conversations: loadedConversations,
      openConversationIds: index.openConversationIds,
    },
  });

  return {
    ...scope,
    needsLegacyCleanup: true,
    persistedSnapshot,
    store: hydrated,
  };
};

const loadPartitionedConversationStore = async (
  scope: ConversationStoreScope,
  index: StoredConversationIndex,
  { hydrateEvents }: { readonly hydrateEvents: boolean }
): Promise<LoadedConversationStore | undefined> => {
  if (!hydrateEvents) {
    const loadedConversations: StoredAgentConversation[] = [];
    const skippedConversations: StoredConversationMetadata[] = [];
    for (const metadata of index.conversations) {
      if (metadata.skipped === true) {
        skippedConversations.push({ ...metadata, skipped: true });
      } else {
        loadedConversations.push(toUnhydratedConversation(metadata));
      }
    }
    return buildLoadedPartitionedConversationStore({
      index,
      indexDirty: false,
      loadedConversations,
      scope,
      skippedConversations,
    });
  }

  const hydratedIds = new Set(
    index.openConversationIds.length === 0
      ? index.conversations.map(conversation => conversation.id)
      : index.openConversationIds
  );
  if (index.conversations.some(conversation => conversation.id === index.activeConversationId)) {
    hydratedIds.add(index.activeConversationId);
  }

  let indexDirty = false;
  const itemKeys = new Map<string, `local:${string}`>();
  for (const metadata of index.conversations) {
    if (metadata.skipped !== true) {
      /*
       * Indexes written before cached metadata existed cannot render closed history
       * titles until their item is read, so hydrate those rows once during upgrade.
       */
      if (!hydratedIds.has(metadata.id) && metadata.hasUserMessage === undefined) {
        hydratedIds.add(metadata.id);
        indexDirty = true;
      }
      if (hydratedIds.has(metadata.id)) {
        itemKeys.set(metadata.id, conversationItemStoreKey(scope.account, metadata.id));
      }
    }
  }
  const items = await readConversationItems([...itemKeys.values()]);
  if (accountScopeGeneration() !== scope.generation) {
    return undefined;
  }

  const loadedConversations: StoredAgentConversation[] = [];
  const skippedConversations: StoredConversationMetadata[] = [];
  for (const metadata of index.conversations) {
    if (metadata.skipped === true) {
      skippedConversations.push({ ...metadata, skipped: true });
    } else {
      const itemKey = itemKeys.get(metadata.id);
      if (itemKey === undefined) {
        loadedConversations.push(toUnhydratedConversation(metadata));
      } else {
        const parsedItem = storedConversationEventsSchema.safeParse(items.get(itemKey));
        if (parsedItem.success) {
          loadedConversations.push({
            events: normalizeParsedConversationEvents(parsedItem.data.events),
            eventsLoaded: true,
            id: metadata.id,
            ...(metadata.mode === undefined ? {} : { mode: metadata.mode }),
            ...(metadata.model === undefined ? {} : { model: metadata.model }),
            ...(metadata.selectedTabId === undefined
              ? {}
              : { selectedTabId: metadata.selectedTabId }),
            ...(metadata.thinkingEffort === undefined
              ? {}
              : { thinkingEffort: metadata.thinkingEffort }),
            title: metadata.title,
            updatedAt: metadata.updatedAt ?? new Date().toISOString(),
          });
        } else {
          skippedConversations.push({ ...metadata, skipped: true });
          indexDirty = true;
        }
      }
    }
  }

  return buildLoadedPartitionedConversationStore({
    index,
    indexDirty,
    loadedConversations,
    scope,
    skippedConversations,
  });
};

const loadStoredConversationStore = async ({
  hydrateEvents = true,
}: {
  readonly hydrateEvents?: boolean;
} = {}): Promise<LoadedConversationStore> => {
  const scope: ConversationStoreScope = {
    account: accountScope(),
    generation: accountScopeGeneration(),
    legacyKey: legacyConversationStoreKey(),
    storeKey: conversationStoreKey(),
  };
  const storedValue = await storage.getItem(scope.storeKey);
  if (accountScopeGeneration() !== scope.generation) {
    return emptyLoadedConversationStore(scope);
  }
  const parsedIndex = storedConversationIndexSchema.safeParse(storedValue);
  if (parsedIndex.success) {
    const partitioned = await loadPartitionedConversationStore(scope, parsedIndex.data, {
      hydrateEvents,
    });
    if (partitioned !== undefined) {
      return partitioned;
    }
    return emptyLoadedConversationStore(scope);
  }
  const storedConversations = normalizeStoredConversationStore(storedValue);
  if (storedConversations !== undefined) {
    // The store wins over any legacy value, but still attempt one cleanup in case
    // A previous migration wrote the store and failed to remove the legacy key.
    return {
      ...scope,
      needsLegacyCleanup: true,
      persistedSnapshot: undefined,
      store: storedConversations,
    };
  }
  const legacyValue = await storage.getItem(scope.legacyKey);
  if (accountScopeGeneration() !== scope.generation) {
    return emptyLoadedConversationStore(scope);
  }
  const legacyEvents = normalizeConversationEvents(legacyValue);

  return {
    ...scope,
    needsLegacyCleanup: legacyValue !== null && legacyValue !== undefined,
    persistedSnapshot: undefined,
    store: normalizeStoredConversations({
      legacyEvents,
      store: storedConversations,
    }),
  };
};

interface PendingConversationWrite extends ConversationStoreScope {
  readonly store: StoredAgentConversationStore;
}

interface ConversationWriteState {
  inFlight: boolean;
  pending: PendingConversationWrite | undefined;
}

export const planConversationPersistence = ({
  account,
  previous,
  store,
  storeKey,
}: {
  readonly account: string | null;
  readonly previous: PersistedConversationSnapshot | undefined;
  readonly store: StoredAgentConversationStore;
  readonly storeKey: `local:${string}`;
}): ConversationPersistencePlan => {
  const retained = applyConversationRetention(store);
  const persistedConversations: StoredAgentConversation[] = [];
  const itemWrites: { readonly key: `local:${string}`; readonly value: unknown }[] = [];

  for (const conversation of retained.conversations) {
    const previousEvents = previous?.sourceEvents.get(conversation.id);
    const dirty =
      conversation.eventsLoaded !== false &&
      (previousEvents === undefined || !sameEventList(previousEvents, conversation.events));
    let conversationToPersist = conversation;
    if (dirty) {
      const events = toPersistedConversationEvents(conversation.events);
      conversationToPersist =
        events === conversation.events ? conversation : { ...conversation, events };
      itemWrites.push({
        key: conversationItemStoreKey(account, conversation.id),
        value: { events },
      });
    }
    persistedConversations.push(conversationToPersist);
  }

  const currentIds = new Set(persistedConversations.map(conversation => conversation.id));
  const skippedConversations = (previous?.skippedConversations ?? []).filter(
    metadata => !currentIds.has(metadata.id)
  );
  const skippedIds = new Set(skippedConversations.map(metadata => metadata.id));
  const indexChanged =
    previous === undefined ||
    previous.indexDirty === true ||
    !sameIndexMetadata(previous, retained, skippedConversations);
  const writes = indexChanged
    ? [
        ...itemWrites,
        {
          key: storeKey,
          value: toPersistedConversationIndex(retained, skippedConversations),
        },
      ]
    : itemWrites;
  const removeKeys: `local:${string}`[] = [];
  if (previous !== undefined) {
    for (const conversationId of previous.knownConversationIds) {
      if (!currentIds.has(conversationId) && !skippedIds.has(conversationId)) {
        removeKeys.push(conversationItemStoreKey(account, conversationId));
      }
    }
  }
  const snapshot: PersistedConversationSnapshot = {
    activeConversationId: retained.activeConversationId,
    conversationOrder: persistedConversations.map(conversation => conversation.id),
    conversations: new Map(
      persistedConversations.map(conversation => [conversation.id, conversation])
    ),
    knownConversationIds: new Set([...currentIds, ...skippedIds]),
    openConversationIds: [...retained.openConversationIds],
    skippedConversations,
    sourceEvents: new Map(
      retained.conversations
        .filter(conversation => isStoredConversationHydrated(conversation))
        .map(conversation => [conversation.id, conversation.events])
    ),
  };
  return { removeKeys, snapshot, writes };
};

/*
 * A write computed before an on-demand hydration can complete after the
 * hydration updated the snapshot. Keep the newer hydration state while still
 * recording what this write actually persisted so the next write sees the
 * correct baseline.
 */
const mergePersistedSnapshot = (
  latest: PersistedConversationSnapshot | null,
  snapshot: PersistedConversationSnapshot
): PersistedConversationSnapshot => {
  if (latest === null) {
    return snapshot;
  }
  const skippedById = new Map<string, StoredConversationMetadata>();
  for (const metadata of snapshot.skippedConversations ?? []) {
    skippedById.set(metadata.id, metadata);
  }
  let mergedUnwrittenSkip = false;
  for (const metadata of latest.skippedConversations ?? []) {
    if (!skippedById.has(metadata.id)) {
      skippedById.set(metadata.id, metadata);
      mergedUnwrittenSkip = true;
    }
  }
  const reservedIds = new Set(skippedById.keys());
  const conversations = new Map(
    [...snapshot.conversations].filter(([conversationId]) => !reservedIds.has(conversationId))
  );
  const conversationOrder = snapshot.conversationOrder.filter(
    conversationId => !reservedIds.has(conversationId)
  );
  const knownConversationIds = new Set([...snapshot.knownConversationIds, ...reservedIds]);
  const sourceEvents = new Map<string, AgentConversationEvent[]>();
  for (const [conversationId, events] of latest.sourceEvents) {
    if (
      knownConversationIds.has(conversationId) &&
      !reservedIds.has(conversationId) &&
      !snapshot.sourceEvents.has(conversationId)
    ) {
      sourceEvents.set(conversationId, events);
    }
  }
  for (const [conversationId, events] of snapshot.sourceEvents) {
    if (!reservedIds.has(conversationId)) {
      sourceEvents.set(conversationId, events);
    }
  }
  const skippedConversations = [...skippedById.values()];
  const metadataChanged =
    mergedUnwrittenSkip ||
    conversations.size !== snapshot.conversations.size ||
    conversationOrder.length !== snapshot.conversationOrder.length ||
    skippedConversations.length !== (snapshot.skippedConversations?.length ?? 0);
  return {
    ...snapshot,
    conversationOrder,
    conversations,
    ...(metadataChanged || snapshot.indexDirty === true ? { indexDirty: true } : {}),
    knownConversationIds,
    skippedConversations,
    sourceEvents,
  };
};

const persistConversationWrite = async (
  write: PendingConversationWrite,
  needsLegacyCleanup: { current: boolean },
  persistedSnapshot: { current: PersistedConversationSnapshot | null }
): Promise<void> => {
  if (accountScopeGeneration() !== write.generation) {
    return;
  }
  const plan = planConversationPersistence({
    account: write.account,
    previous: persistedSnapshot.current ?? undefined,
    store: write.store,
    storeKey: write.storeKey,
  });

  try {
    await writeConversationItems(plan.writes);
    if (accountScopeGeneration() !== write.generation) {
      return;
    }
    await removeConversationItems(plan.removeKeys);
  } catch {
    // A rejected write must not escape; the next store update retries the latest snapshot.
    return;
  }
  if (accountScopeGeneration() !== write.generation) {
    return;
  }
  persistedSnapshot.current = mergePersistedSnapshot(persistedSnapshot.current, plan.snapshot);
  if (!needsLegacyCleanup.current) {
    return;
  }
  try {
    await storage.removeItem(write.legacyKey);
  } catch {
    // Keep the flag set so the next store update retries cleanup; the write itself already succeeded.
    return;
  }
  if (accountScopeGeneration() === write.generation) {
    needsLegacyCleanup.current = false;
  }
};

const flushConversationWrites = async (
  state: ConversationWriteState,
  needsLegacyCleanup: { current: boolean },
  persistedSnapshot: { current: PersistedConversationSnapshot | null }
): Promise<void> => {
  try {
    while (state.pending !== undefined) {
      const next = state.pending;
      state.pending = undefined;
      // eslint-disable-next-line no-await-in-loop -- one write at a time; the loop only re-runs when a newer snapshot arrived mid-write.
      await persistConversationWrite(next, needsLegacyCleanup, persistedSnapshot);
    }
  } finally {
    // Reset synchronously with the loop exit so an update queued right after it starts a fresh flush.
    state.inFlight = false;
  }
};

export type SetTransientConversationStore = (
  update: SetStateAction<StoredAgentConversationStore>
) => void;
const hydrationInFlightKey = (generation: number, conversationId: string): string =>
  `${generation}:${conversationId}`;
const MAX_HYDRATION_RETRY_DELAY_MS = 30_000;
const hydrationRetryDelayMs = (attempt: number): number =>
  Math.min(50 * 2 ** Math.min(attempt - 1, 10), MAX_HYDRATION_RETRY_DELAY_MS);

export const useStoredAgentConversations = ({
  enabled = true,
}: {
  readonly enabled?: boolean;
} = {}): readonly [
  StoredAgentConversationStore,
  Dispatch<SetStateAction<StoredAgentConversationStore>>,
  boolean,
  boolean,
  SetTransientConversationStore,
  () => void,
] => {
  const [storeState, setStoreState] = useState<StoredAgentConversationStore>(() =>
    normalizeStoredConversations()
  );
  const [isLoaded, setIsLoaded] = useState(false);
  // Updated during render so disabling immediately invalidates in-flight hydration reads.
  // A passive effect would leave a window where a hidden read still commits.
  const enabledRef = useRef(enabled);
  const hydrationGenerationRef = useRef(0);
  if (enabledRef.current !== enabled) {
    enabledRef.current = enabled;
    hydrationGenerationRef.current += 1;
  }
  const {
    data: loadedStore,
    isError,
    isSuccess,
  } = useQuery({
    enabled: !isLoaded,
    gcTime: 0,
    queryFn: () => loadStoredConversationStore({ hydrateEvents: enabledRef.current }),
    queryKey: conversationStoreQueryKey,
  });
  const needsLegacyCleanupRef = useRef(false);
  const writeStateRef = useRef<ConversationWriteState>({ inFlight: false, pending: undefined });
  const persistedSnapshotRef = useRef<PersistedConversationSnapshot | null>(null);
  const scopeRef = useRef<ConversationStoreScope | null>(null);
  const storeRef = useRef(storeState);
  const isLoadedRef = useRef(false);
  const pendingPersistRef = useRef(false);
  const pendingTransientRef = useRef(false);
  const isMountedRef = useRef(true);
  const hydrationInFlightRef = useRef(new Set<string>());
  const hydrationRetriesRef = useRef(new Map<string, number>());
  const hydrationTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [hydrationRetryTick, setHydrationRetryTick] = useState(0);
  const setConversationStoreAtom = useSetAtom(conversationStoreAtom);

  const enqueueWrite = useCallback((snapshot: StoredAgentConversationStore): void => {
    if (!isLoadedRef.current) {
      return;
    }
    const scope = scopeRef.current;
    // A snapshot belongs to the account it was loaded under: never re-key it after a switch.
    if (scope === null || accountScopeGeneration() !== scope.generation) {
      return;
    }
    const request: PendingConversationWrite = { ...scope, store: snapshot };
    const state = writeStateRef.current;
    state.pending = request;
    if (state.inFlight) {
      return;
    }
    state.inFlight = true;
    void flushConversationWrites(state, needsLegacyCleanupRef, persistedSnapshotRef);
  }, []);

  const applyUpdate = useCallback(
    (update: SetStateAction<StoredAgentConversationStore>, persist: boolean): void => {
      const previous = storeRef.current;
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- React's SetStateAction union is either a value or an updater function.
      const next = typeof update === 'function' ? update(previous) : update;
      if (next === previous) {
        return;
      }
      storeRef.current = next;
      if (persist) {
        pendingPersistRef.current = true;
      } else {
        pendingTransientRef.current = true;
      }
      setStoreState(next);
      setConversationStoreAtom(next);
    },
    [setConversationStoreAtom]
  );

  const setStore = useCallback<Dispatch<SetStateAction<StoredAgentConversationStore>>>(
    update => {
      applyUpdate(update, true);
    },
    [applyUpdate]
  );

  const setTransient = useCallback<SetTransientConversationStore>(
    update => {
      applyUpdate(update, false);
    },
    [applyUpdate]
  );

  const flush = useCallback((): void => {
    if (!pendingPersistRef.current && !pendingTransientRef.current) {
      return;
    }
    pendingPersistRef.current = false;
    pendingTransientRef.current = false;
    enqueueWrite(storeRef.current);
  }, [enqueueWrite]);

  useEffect(() => {
    if (isSuccess && loadedStore !== undefined) {
      if (accountScopeGeneration() !== loadedStore.generation) {
        return;
      }
      scopeRef.current = {
        account: loadedStore.account,
        generation: loadedStore.generation,
        legacyKey: loadedStore.legacyKey,
        storeKey: loadedStore.storeKey,
      };
      needsLegacyCleanupRef.current = loadedStore.needsLegacyCleanup;
      persistedSnapshotRef.current = loadedStore.persistedSnapshot ?? null;

      storeRef.current = loadedStore.store;
      pendingPersistRef.current = true;
      setStoreState(loadedStore.store);
      setConversationStoreAtom(loadedStore.store);
      isLoadedRef.current = true;
      setIsLoaded(true);
    }
  }, [isSuccess, loadedStore, setConversationStoreAtom]);

  useEffect(() => {
    if (!enabled || !isLoaded) {
      return;
    }
    const hydrationGeneration = hydrationGenerationRef.current;
    const scope = scopeRef.current;
    if (scope === null || accountScopeGeneration() !== scope.generation) {
      return;
    }
    const { current } = storeRef;
    const conversationsById = new Map(
      current.conversations.map(conversation => [conversation.id, conversation] as const)
    );
    const retryPrefix = `${scope.generation}:`;
    const openIds = new Set(current.openConversationIds);
    if (openIds.size === 0) {
      for (const conversation of current.conversations) {
        openIds.add(conversation.id);
      }
    }
    openIds.add(current.activeConversationId);
    const shouldHydrateConversation = (conversation: StoredAgentConversation): boolean =>
      conversation.eventsLoaded === false &&
      (openIds.has(conversation.id) || conversation.hasUserMessage === undefined);
    const shouldRetainHydrationRetry = (conversationId: string): boolean => {
      const conversation = conversationsById.get(conversationId);
      return conversation !== undefined && shouldHydrateConversation(conversation);
    };
    for (const retryKey of hydrationRetriesRef.current.keys()) {
      const conversationId = retryKey.slice(retryPrefix.length);
      if (!retryKey.startsWith(retryPrefix) || !shouldRetainHydrationRetry(conversationId)) {
        hydrationRetriesRef.current.delete(retryKey);
      }
    }
    for (const [timerKey, timer] of hydrationTimersRef.current) {
      const conversationId = timerKey.slice(retryPrefix.length);
      if (!timerKey.startsWith(retryPrefix) || !shouldRetainHydrationRetry(conversationId)) {
        clearTimeout(timer);
        hydrationTimersRef.current.delete(timerKey);
      }
    }
    const pendingEntries = current.conversations
      .filter(conversation => {
        if (!shouldHydrateConversation(conversation)) {
          return false;
        }
        const hydrationKey = hydrationInFlightKey(scope.generation, conversation.id);
        // A scheduled retry owns the next read; do not bypass its backoff on unrelated updates.
        return (
          !hydrationInFlightRef.current.has(hydrationKey) &&
          !hydrationTimersRef.current.has(hydrationKey)
        );
      })
      .map(conversation => ({
        conversationId: conversation.id,
        hydrationKey: hydrationInFlightKey(scope.generation, conversation.id),
        itemKey: conversationItemStoreKey(scope.account, conversation.id),
      }));
    if (pendingEntries.length === 0) {
      return;
    }
    for (const entry of pendingEntries) {
      hydrationInFlightRef.current.add(entry.hydrationKey);
    }
    const batchEntries: typeof pendingEntries = [];
    const isolatedEntries: typeof pendingEntries = [];
    for (const entry of pendingEntries) {
      // A retried id is read alone so one unreadable key cannot fail unrelated retries.
      if ((hydrationRetriesRef.current.get(entry.hydrationKey) ?? 0) > 0) {
        isolatedEntries.push(entry);
      } else {
        batchEntries.push(entry);
      }
    }
    const waves: (typeof pendingEntries)[] = [];
    if (batchEntries.length > 0) {
      waves.push(batchEntries);
    }
    for (const entry of isolatedEntries) {
      waves.push([entry]);
    }
    const isCurrentHydration = (): boolean =>
      accountScopeGeneration() === scope.generation &&
      isLoadedRef.current &&
      isMountedRef.current &&
      enabledRef.current &&
      hydrationGeneration === hydrationGenerationRef.current;
    const scheduleRetry = (hydrationKey: string): void => {
      const attempts = hydrationRetriesRef.current.get(hydrationKey) ?? 0;
      const nextAttempt = attempts + 1;
      hydrationRetriesRef.current.set(hydrationKey, nextAttempt);
      const timer = setTimeout(() => {
        hydrationTimersRef.current.delete(hydrationKey);
        if (
          isMountedRef.current &&
          enabledRef.current &&
          hydrationGeneration === hydrationGenerationRef.current
        ) {
          setHydrationRetryTick(value => value + 1);
        }
      }, hydrationRetryDelayMs(nextAttempt));
      hydrationTimersRef.current.set(hydrationKey, timer);
    };

    for (const entries of waves) {
      void (async (): Promise<void> => {
        try {
          const { failedItemKeys, items } = await readHydrationConversationItems(
            entries.map(entry => entry.itemKey)
          );
          if (!isCurrentHydration()) {
            return;
          }
          const latest = storeRef.current;
          const latestConversationsById = new Map(
            latest.conversations.map(conversation => [conversation.id, conversation] as const)
          );
          let changed = false;
          const malformedIds: string[] = [];
          const skippedAdditions: StoredConversationMetadata[] = [];
          const sourceEventsUpdates: (readonly [string, AgentConversationEvent[]])[] = [];
          for (const entry of entries) {
            const target = latestConversationsById.get(entry.conversationId);
            if (target === undefined || target.eventsLoaded !== false) {
              hydrationRetriesRef.current.delete(entry.hydrationKey);
            } else if (failedItemKeys.has(entry.itemKey)) {
              scheduleRetry(entry.hydrationKey);
            } else {
              hydrationRetriesRef.current.delete(entry.hydrationKey);
              const parsedItem = storedConversationEventsSchema.safeParse(items.get(entry.itemKey));
              if (parsedItem.success) {
                const hydratedEvents = normalizeParsedConversationEvents(parsedItem.data.events);
                const currentEventIds = new Set(target.events.map(event => event.id));
                const mergedEvents = stripLegacyLeadingGreeting([
                  ...hydratedEvents.filter(event => !currentEventIds.has(event.id)),
                  ...target.events,
                ]);
                const hydratedConversation: StoredAgentConversation = {
                  events: mergedEvents,
                  eventsLoaded: true,
                  id: target.id,
                  ...(target.mode === undefined ? {} : { mode: target.mode }),
                  ...(target.model === undefined ? {} : { model: target.model }),
                  ...(target.selectedTabId === undefined
                    ? {}
                    : { selectedTabId: target.selectedTabId }),
                  ...(target.thinkingEffort === undefined
                    ? {}
                    : { thinkingEffort: target.thinkingEffort }),
                  title: target.title,
                  updatedAt: target.updatedAt,
                };
                latestConversationsById.set(entry.conversationId, hydratedConversation);
                sourceEventsUpdates.push([entry.conversationId, hydratedEvents]);
              } else {
                skippedAdditions.push(toSkippedConversationMetadata(target));
                malformedIds.push(entry.conversationId);
                latestConversationsById.delete(entry.conversationId);
              }
              changed = true;
            }
          }
          if (!changed) {
            return;
          }
          const snapshot = persistedSnapshotRef.current;
          if (snapshot !== null) {
            let sourceEvents: ReadonlyMap<string, AgentConversationEvent[]> = snapshot.sourceEvents;
            if (sourceEventsUpdates.length > 0) {
              const updatedSourceEvents = new Map(snapshot.sourceEvents);
              for (const [conversationId, hydratedEvents] of sourceEventsUpdates) {
                updatedSourceEvents.set(conversationId, hydratedEvents);
              }
              sourceEvents = updatedSourceEvents;
            }
            const previousSkipped = snapshot.skippedConversations ?? [];
            const knownSkippedIds = new Set(previousSkipped.map(metadata => metadata.id));
            const newSkips = skippedAdditions.filter(metadata => !knownSkippedIds.has(metadata.id));
            const nextSkippedConversations =
              newSkips.length > 0
                ? [...previousSkipped, ...newSkips]
                : snapshot.skippedConversations;
            persistedSnapshotRef.current = {
              ...snapshot,
              ...(newSkips.length > 0 ? { indexDirty: true } : {}),
              ...(nextSkippedConversations === snapshot.skippedConversations
                ? {}
                : { skippedConversations: nextSkippedConversations }),
              ...(sourceEvents === snapshot.sourceEvents ? {} : { sourceEvents }),
            };
          }
          const conversations = [...latestConversationsById.values()];
          if (malformedIds.length > 0) {
            const reservedConversationIds = latest.reservedConversationIds ?? [];
            const additionalReservedIds = malformedIds.filter(
              conversationId => !reservedConversationIds.includes(conversationId)
            );
            applyUpdate(
              normalizeStoredConversations({
                reservedConversationIds:
                  additionalReservedIds.length === 0
                    ? reservedConversationIds
                    : [...reservedConversationIds, ...additionalReservedIds],
                store: {
                  ...latest,
                  conversations,
                  // Pass the unfiltered list so removing the only open id does not
                  // Trigger the legacy "empty means all open" sentinel.
                  openConversationIds: latest.openConversationIds,
                },
              }),
              true
            );
          } else {
            applyUpdate({ ...latest, conversations }, true);
          }
        } catch {
          if (!isCurrentHydration()) {
            return;
          }
          for (const entry of entries) {
            scheduleRetry(entry.hydrationKey);
          }
        } finally {
          for (const entry of entries) {
            hydrationInFlightRef.current.delete(entry.hydrationKey);
          }
          if (
            isMountedRef.current &&
            enabledRef.current &&
            hydrationGeneration !== hydrationGenerationRef.current
          ) {
            setHydrationRetryTick(value => value + 1);
          }
        }
      })();
    }
  }, [applyUpdate, enabled, hydrationRetryTick, isLoaded, storeState]);

  useEffect(() => {
    if (enabled) {
      return;
    }
    for (const timer of hydrationTimersRef.current.values()) {
      clearTimeout(timer);
    }
    hydrationTimersRef.current.clear();
  }, [enabled]);

  useEffect(() => {
    isMountedRef.current = true;
    const hydrationTimers = hydrationTimersRef.current;
    const hydrationRetries = hydrationRetriesRef.current;
    /*
     * Re-publish the loaded store after a StrictMode remount or provider swap so
     * derived readers never observe a cleared atom while the hook stays loaded.
     */
    if (isLoadedRef.current) {
      setConversationStoreAtom(storeRef.current);
    }
    return () => {
      isMountedRef.current = false;
      for (const timer of hydrationTimers.values()) {
        clearTimeout(timer);
      }
      hydrationTimers.clear();
      hydrationRetries.clear();
      // Reset the canonical store so derived readers see the unloaded state.
      setConversationStoreAtom(undefined);
    };
  }, [setConversationStoreAtom]);

  useEffect(() => {
    if (!enabled || !isLoaded) {
      return;
    }
    if (!pendingPersistRef.current) {
      // Transient streaming updates render from React state without scheduling a storage write.
      return;
    }
    pendingPersistRef.current = false;
    pendingTransientRef.current = false;
    enqueueWrite(storeRef.current);
  }, [enabled, enqueueWrite, isLoaded, storeState]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handlePageHide = (): void => {
      flush();
    };
    globalThis.addEventListener('pagehide', handlePageHide);
    return () => {
      globalThis.removeEventListener('pagehide', handlePageHide);
      flush();
    };
  }, [enabled, flush]);

  return [storeState, setStore, isLoaded, isError || isLoaded, setTransient, flush];
};
