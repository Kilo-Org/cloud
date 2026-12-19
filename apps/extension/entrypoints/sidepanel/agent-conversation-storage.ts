/* eslint-disable max-lines -- the persisted-event migration table is one cohesive unit; splitting it would scatter the union's cases. */
import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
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
  readonly needsLegacyCleanup: boolean;
  readonly store: StoredAgentConversationStore;
}

const emptyLoadedConversationStore = (
  createDefaultEvents: () => AgentConversationEvent[],
  scope: ConversationStoreScope
): LoadedConversationStore => ({
  ...scope,
  needsLegacyCleanup: false,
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
  if (storedConversations !== undefined) {
    // The store wins over any legacy value, but still attempt one cleanup in case
    // A previous migration wrote the store and failed to remove the legacy key.
    return { ...scope, needsLegacyCleanup: true, store: storedConversations };
  }
  const legacyValue = await storage.getItem(scope.legacyKey);
  if (accountScopeGeneration() !== scope.generation) {
    return emptyLoadedConversationStore(createDefaultEvents, scope);
  }
  const legacyEvents = normalizeConversationEvents(legacyValue);

  return {
    ...scope,
    needsLegacyCleanup: legacyValue !== null && legacyValue !== undefined,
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

interface ConversationWriteState {
  inFlight: boolean;
  pending: PendingConversationWrite | undefined;
}

const persistConversationWrite = async (
  write: PendingConversationWrite,
  needsLegacyCleanup: { current: boolean }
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
  if (accountScopeGeneration() !== write.generation || !needsLegacyCleanup.current) {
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
  needsLegacyCleanup: { current: boolean }
): Promise<void> => {
  try {
    while (state.pending !== undefined) {
      const next = state.pending;
      state.pending = undefined;
      // eslint-disable-next-line no-await-in-loop -- one write at a time; the loop only re-runs when a newer snapshot arrived mid-write.
      await persistConversationWrite(next, needsLegacyCleanup);
    }
  } finally {
    // Reset synchronously with the loop exit so an update queued right after it starts a fresh flush.
    state.inFlight = false;
  }
};

export type SetTransientConversationStore = (
  update: SetStateAction<StoredAgentConversationStore>
) => void;

export const useStoredAgentConversations = (
  createDefaultEvents: () => AgentConversationEvent[]
): readonly [
  StoredAgentConversationStore,
  Dispatch<SetStateAction<StoredAgentConversationStore>>,
  boolean,
  boolean,
  SetTransientConversationStore,
  () => void,
] => {
  const [storeState, setStoreState] = useState<StoredAgentConversationStore>(() =>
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
  const needsLegacyCleanupRef = useRef(false);
  const writeStateRef = useRef<ConversationWriteState>({ inFlight: false, pending: undefined });
  const scopeRef = useRef<ConversationStoreScope | null>(null);
  const storeRef = useRef(storeState);
  const isLoadedRef = useRef(false);
  const pendingPersistRef = useRef(false);
  const pendingTransientRef = useRef(false);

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
    void flushConversationWrites(state, needsLegacyCleanupRef);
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
    },
    []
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
        generation: loadedStore.generation,
        legacyKey: loadedStore.legacyKey,
        storeKey: loadedStore.storeKey,
      };
      needsLegacyCleanupRef.current = loadedStore.needsLegacyCleanup;
      storeRef.current = loadedStore.store;
      pendingPersistRef.current = true;
      setStoreState(loadedStore.store);
      isLoadedRef.current = true;
      setIsLoaded(true);
    }
  }, [isSuccess, loadedStore]);

  useEffect(() => {
    if (!isLoaded) {
      return;
    }
    if (!pendingPersistRef.current) {
      // Transient streaming updates render from React state without scheduling a storage write.
      return;
    }
    pendingPersistRef.current = false;
    pendingTransientRef.current = false;
    enqueueWrite(storeRef.current);
  }, [enqueueWrite, isLoaded, storeState]);

  useEffect(() => {
    const handlePageHide = (): void => {
      flush();
    };
    globalThis.addEventListener('pagehide', handlePageHide);
    return () => {
      globalThis.removeEventListener('pagehide', handlePageHide);
      flush();
    };
  }, [flush]);

  return [storeState, setStore, isLoaded, isSuccess || isError, setTransient, flush];
};
