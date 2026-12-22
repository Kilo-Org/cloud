/* eslint-disable max-lines -- the persisted-event migration table is one cohesive unit; splitting it would scatter the union's cases. */
import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { conversationEventsSchema, storedConversationsSchema } from './agent-conversation-schemas';
import type { ParsedConversationEvent } from './agent-conversation-schemas';
import { accountScopeGeneration, scopedStoreKey } from '@/src/shared/account-scope';
import { toPersistedConversationEvents } from '@/src/shared/agent-conversation-persistence';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import { normalizeStoredConversations } from '@/src/shared/agent-conversation-tabs';
import { SUMMARY_PREFIX } from '@/src/shared/agent-context-compaction';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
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
  isStoredConversationOpen,
  openStoredConversation,
  setActiveStoredConversation,
  updateStoredConversationEvents,
  updateStoredConversationSettings,
} from '@/src/shared/agent-conversation-tabs';
export type { StoredAgentConversation } from '@/src/shared/agent-conversation-tabs';

const legacyConversationStorageKey = 'local:kiloAgentConversation';
const conversationStorageKey = 'local:kiloAgentConversations';
/* Both keys follow the panel's account, so a stale document writes only its own store. */
const conversationStoreKey = (): `local:${string}` => scopedStoreKey(conversationStorageKey);
const legacyConversationStoreKey = (): `local:${string}` =>
  scopedStoreKey(legacyConversationStorageKey);
const conversationStoreQueryKey = ['side-panel', 'agent-conversations'] as const;

// The retired page tools, mapped to the Playwright MCP tool that replaced each.
const LEGACY_PAGE_TOOL_NAMES = {
  find_in_page: 'kilo_browser_find',
  get_element_details: 'kilo_browser_snapshot',
  get_page_snapshot: 'kilo_browser_snapshot',
  get_viewport_screenshot: 'kilo_browser_take_screenshot',
} as const;
type LegacyPageToolName = keyof typeof LEGACY_PAGE_TOOL_NAMES;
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
          ...(event.elementId === undefined ? {} : { elementId: event.elementId }),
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
          ...(event.snapshotId === undefined ? {} : { snapshotId: event.snapshotId }),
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
  const parsed = conversationEventsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalizeParsedConversationEvents(parsed.data);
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
  let conversations: StoredAgentConversationStore['conversations'] | undefined = undefined;

  for (const [index, conversation] of store.conversations.entries()) {
    const events = toPersistedConversationEvents(conversation.events);
    if (events !== conversation.events) {
      conversations ??= [...store.conversations];
      conversations[index] = { ...conversation, events };
    }
  }

  return conversations === undefined ? store : { ...store, conversations };
};

interface ConversationStoreScope {
  readonly generation: number;
  readonly legacyKey: `local:${string}`;
  readonly storeKey: `local:${string}`;
}

interface LoadedConversationStore extends ConversationStoreScope {
  readonly store: StoredAgentConversationStore;
  readonly hasLegacyStore: boolean;
}

const emptyLoadedConversationStore = (
  createDefaultEvents: () => AgentConversationEvent[],
  scope: ConversationStoreScope
): LoadedConversationStore => ({
  ...scope,
  hasLegacyStore: false,
  store: normalizeStoredConversations({ defaultEvents: createDefaultEvents() }),
});

const loadStoredConversationStore = async (
  createDefaultEvents: () => AgentConversationEvent[]
): Promise<LoadedConversationStore> => {
  const scope: ConversationStoreScope = {
    generation: accountScopeGeneration(),
    legacyKey: legacyConversationStoreKey(),
    storeKey: conversationStoreKey(),
  };
  const storedConversations = normalizeStoredConversationStore(
    await storage.getItem(scope.storeKey)
  );
  if (accountScopeGeneration() !== scope.generation) {
    return emptyLoadedConversationStore(createDefaultEvents, scope);
  }
  const legacyValue = await storage.getItem(scope.legacyKey);
  if (accountScopeGeneration() !== scope.generation) {
    return emptyLoadedConversationStore(createDefaultEvents, scope);
  }
  const legacyEvents = normalizeConversationEvents(legacyValue);

  return {
    ...scope,
    hasLegacyStore: legacyValue !== null && legacyValue !== undefined,
    store: normalizeStoredConversations({
      defaultEvents: createDefaultEvents(),
      legacyEvents,
      store: storedConversations,
    }),
  };
};

interface PendingConversationWrite extends ConversationStoreScope {
  readonly store: StoredAgentConversationStore;
}

const makePendingConversationWrite = (
  scope: ConversationStoreScope | null,
  targetStore: StoredAgentConversationStore
): PendingConversationWrite | undefined => {
  // A snapshot belongs to the account it was loaded under: never re-key it after a switch.
  if (scope === null || accountScopeGeneration() !== scope.generation) {
    return undefined;
  }
  return { ...scope, store: targetStore };
};

interface ConversationWriteState {
  forceImmediate: boolean;
  inFlight: boolean;
  lastWriteEndedAt: number;
  pending: PendingConversationWrite | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const CONVERSATION_WRITE_COOLDOWN_MS = 200;

const persistConversationWrite = async (
  write: PendingConversationWrite,
  hasLegacyStore: { current: boolean }
): Promise<void> => {
  if (accountScopeGeneration() !== write.generation) {
    return;
  }
  try {
    await storage.setItem(write.storeKey, toPersistedConversationStore(write.store));
  } catch {
    // A rejected write must not escape; the next store update retries the latest snapshot.
    return;
  }
  if (accountScopeGeneration() !== write.generation || !hasLegacyStore.current) {
    return;
  }
  try {
    await storage.removeItem(write.legacyKey);
  } catch {
    // Keep the flag set so the next store update retries cleanup; the write itself already succeeded.
    return;
  }
  if (accountScopeGeneration() === write.generation) {
    hasLegacyStore.current = false;
  }
};

const scheduleConversationWriteFlush = (
  state: ConversationWriteState,
  onElapsed: () => void
): void => {
  if (state.timer !== undefined) {
    return;
  }
  const remaining = Math.max(
    0,
    state.lastWriteEndedAt + CONVERSATION_WRITE_COOLDOWN_MS - Date.now()
  );
  state.timer = setTimeout(() => {
    state.timer = undefined;
    onElapsed();
  }, remaining);
};

const flushConversationWrites = async (
  state: ConversationWriteState,
  hasLegacyStore: { current: boolean }
): Promise<void> => {
  try {
    while (state.pending !== undefined) {
      const next = state.pending;
      state.pending = undefined;
      // eslint-disable-next-line no-await-in-loop -- one write at a time; the loop only re-runs when a newer snapshot arrived mid-write.
      await persistConversationWrite(next, hasLegacyStore);
      state.lastWriteEndedAt = Date.now();
      if (state.pending !== undefined && !state.forceImmediate) {
        scheduleConversationWriteFlush(state, () => {
          if (state.pending === undefined) {
            return;
          }
          state.inFlight = true;
          void flushConversationWrites(state, hasLegacyStore);
        });
        break;
      }
    }
  } finally {
    // Reset synchronously with the loop exit so an update queued right after it starts a fresh flush.
    state.inFlight = false;
    state.forceImmediate = false;
  }
};

const flushPendingConversationWrite = (
  state: ConversationWriteState,
  hasLegacyStore: { current: boolean }
): void => {
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  if (state.pending === undefined) {
    return;
  }
  state.forceImmediate = true;
  if (state.inFlight) {
    return;
  }
  state.inFlight = true;
  void flushConversationWrites(state, hasLegacyStore);
};

export const useStoredAgentConversations = (
  createDefaultEvents: () => AgentConversationEvent[],
  beforeFlush?: (isUnmounting: boolean) => StoredAgentConversationStore | undefined
): readonly [
  StoredAgentConversationStore,
  Dispatch<SetStateAction<StoredAgentConversationStore>>,
  boolean,
  boolean,
] => {
  const [store, setStore] = useState<StoredAgentConversationStore>(() =>
    normalizeStoredConversations({ defaultEvents: createDefaultEvents() })
  );
  const [isLoaded, setIsLoaded] = useState(false);
  const {
    data: loadedStore,
    isError,
    isSuccess,
  } = useQuery({
    gcTime: 0,
    queryFn: () => loadStoredConversationStore(createDefaultEvents),
    queryKey: conversationStoreQueryKey,
  });
  const hasLegacyStoreRef = useRef(false);
  const scopeRef = useRef<ConversationStoreScope | null>(null);
  const beforeFlushRef = useRef(beforeFlush);
  beforeFlushRef.current = beforeFlush;
  const writeStateRef = useRef<ConversationWriteState>({
    forceImmediate: false,
    inFlight: false,
    lastWriteEndedAt: 0,
    pending: undefined,
    timer: undefined,
  });
  useEffect(() => {
    if (isSuccess && loadedStore !== undefined) {
      scopeRef.current = {
        generation: loadedStore.generation,
        legacyKey: loadedStore.legacyKey,
        storeKey: loadedStore.storeKey,
      };
      hasLegacyStoreRef.current = loadedStore.hasLegacyStore;
      setStore(loadedStore.store);
      setIsLoaded(true);
    }
  }, [isSuccess, loadedStore]);
  useEffect(() => {
    if (!isLoaded) {
      return;
    }
    const request = makePendingConversationWrite(scopeRef.current, store);
    if (request === undefined) {
      return;
    }
    const state = writeStateRef.current;
    state.pending = request;
    if (state.inFlight || state.timer !== undefined) {
      return;
    }
    if (Date.now() - state.lastWriteEndedAt >= CONVERSATION_WRITE_COOLDOWN_MS) {
      state.inFlight = true;
      void flushConversationWrites(state, hasLegacyStoreRef);
      return;
    }
    scheduleConversationWriteFlush(state, () => {
      if (state.pending === undefined) {
        return;
      }
      state.inFlight = true;
      void flushConversationWrites(state, hasLegacyStoreRef);
    });
  }, [isLoaded, store]);
  useEffect(() => {
    const flush = (isUnmounting: boolean): void => {
      const state = writeStateRef.current;
      const preparedStore = beforeFlushRef.current?.(isUnmounting);
      if (preparedStore !== undefined) {
        const request = makePendingConversationWrite(scopeRef.current, preparedStore);
        if (request !== undefined) {
          state.pending = request;
        }
      }
      // Pending snapshots must never be dropped: an unmount, tab hide or pagehide
      // Still has to persist writes queued inside the cooldown, including removals.
      flushPendingConversationWrite(state, hasLegacyStoreRef);
    };
    const onPageHide = (): void => {
      flush(false);
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        flush(false);
      }
    };
    globalThis.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      globalThis.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      flush(true);
    };
  }, []);
  return [store, setStore, isLoaded, isSuccess || isError];
};
