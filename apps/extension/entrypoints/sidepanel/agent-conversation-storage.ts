/* eslint-disable max-lines -- the persisted-event migration table is one cohesive unit; splitting it would scatter the union's cases. */
import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import { conversationEventsSchema, storedConversationsSchema } from './agent-conversation-schemas';
import { scopedStoreKey } from '@/src/shared/account-scope';
import { toPersistedConversationEvents } from '@/src/shared/agent-conversation-persistence';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import { normalizeStoredConversations } from '@/src/shared/agent-conversation-tabs';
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
export const CONVERSATION_STORAGE_PERSIST_INTERVAL_MS = 1000;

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

const normalizeConversationEvents = (value: unknown): AgentConversationEvent[] | undefined => {
  const parsed = conversationEventsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const events: AgentConversationEvent[] = [];
  for (const event of parsed.data) {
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
        events: normalizeConversationEvents(conversation.events) ?? [],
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
): StoredAgentConversationStore => ({
  ...store,
  conversations: store.conversations.map(conversation => ({
    ...conversation,
    events: toPersistedConversationEvents(conversation.events),
  })),
});

interface ScheduleConversationStoreOptions {
  readonly immediate?: boolean;
}

export interface ConversationStorePersister {
  readonly dispose: () => void;
  readonly flush: () => Promise<void>;
  readonly removeLegacyConversationAfterNextWrite: () => void;
  readonly schedule: (
    store: StoredAgentConversationStore,
    options?: ScheduleConversationStoreOptions
  ) => void;
}

type ConversationStoreStorageArea = Pick<typeof storage, 'removeItem' | 'setItem'>;

export const createConversationStorePersister = ({
  getLegacyKey = legacyConversationStoreKey,
  getStoreKey = conversationStoreKey,
  storageArea = storage,
}: {
  readonly getLegacyKey?: () => `local:${string}`;
  readonly getStoreKey?: () => `local:${string}`;
  readonly storageArea?: ConversationStoreStorageArea;
} = {}): ConversationStorePersister => {
  let disposed = false;
  let inFlight: Promise<void> | undefined = undefined;
  let pendingStore: StoredAgentConversationStore | undefined = undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let removeLegacyAfterWrite = false;
  const persistedConversations = new Map<
    string,
    {
      readonly persisted: StoredAgentConversation;
      readonly source: StoredAgentConversation;
    }
  >();

  const toPersistedStore = (store: StoredAgentConversationStore): StoredAgentConversationStore => {
    const liveIds = new Set(store.conversations.map(conversation => conversation.id));
    for (const id of persistedConversations.keys()) {
      if (!liveIds.has(id)) {
        persistedConversations.delete(id);
      }
    }

    return {
      ...store,
      conversations: store.conversations.map(conversation => {
        const cached = persistedConversations.get(conversation.id);
        if (cached !== undefined && cached.source === conversation) {
          return cached.persisted;
        }

        const events =
          cached !== undefined && cached.source.events === conversation.events
            ? cached.persisted.events
            : toPersistedConversationEvents(conversation.events);
        const persisted: StoredAgentConversation = { ...conversation, events };

        persistedConversations.set(conversation.id, { persisted, source: conversation });
        return persisted;
      }),
    };
  };

  const startGeneralWrite = (store: StoredAgentConversationStore): void => {
    const persistedStore = toPersistedStore(store);
    let setResult: Promise<void> | void;
    try {
      setResult = storageArea.setItem(getStoreKey(), persistedStore);
    } catch {
      setResult = Promise.reject(new Error('Conversation store write failed'));
    }

    inFlight = Promise.resolve(setResult)
      .then(
        async () => {
          if (!removeLegacyAfterWrite) {
            return;
          }
          removeLegacyAfterWrite = false;
          try {
            await storageArea.removeItem(getLegacyKey());
          } catch {
            // The migrated store is already written; a failed legacy cleanup is retried on a later load.
          }
        },
        () => {
          // Persistence is best effort; a failed write must not block later snapshots.
        }
      )
      .finally(() => {
        inFlight = undefined;
        if (!disposed && pendingStore !== undefined && persistTimer === undefined) {
          const nextStore = pendingStore;
          pendingStore = undefined;
          startGeneralWrite(nextStore);
        }
      });
  };

  const flushPendingStore = (): void => {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    if (disposed || pendingStore === undefined || inFlight !== undefined) {
      return;
    }
    const nextStore = pendingStore;
    pendingStore = undefined;
    startGeneralWrite(nextStore);
  };

  const schedule: ConversationStorePersister['schedule'] = (store, { immediate = true } = {}) => {
    if (disposed) {
      return;
    }
    pendingStore = store;
    if (immediate) {
      flushPendingStore();
      return;
    }
    if (persistTimer === undefined) {
      persistTimer = setTimeout(() => {
        persistTimer = undefined;
        flushPendingStore();
      }, CONVERSATION_STORAGE_PERSIST_INTERVAL_MS);
    }
  };

  const drainWrites = async (): Promise<void> => {
    while (!disposed && (inFlight !== undefined || pendingStore !== undefined)) {
      if (inFlight === undefined) {
        flushPendingStore();
      }
      if (inFlight !== undefined) {
        await inFlight;
      }
    }
  };

  const flush = (): Promise<void> => {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    if (!disposed && pendingStore !== undefined && inFlight === undefined) {
      const nextStore = pendingStore;
      pendingStore = undefined;
      startGeneralWrite(nextStore);
    }
    return drainWrites();
  };

  const dispose = (): void => {
    disposed = true;
    pendingStore = undefined;
    removeLegacyAfterWrite = false;
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    persistedConversations.clear();
  };

  return {
    dispose,
    flush,
    removeLegacyConversationAfterNextWrite: () => {
      if (!disposed) {
        removeLegacyAfterWrite = true;
      }
    },
    schedule,
  };
};

interface LoadedStoredConversationStore {
  readonly hasLegacyData: boolean;
  readonly shouldPersistHydration: boolean;
  readonly store: StoredAgentConversationStore;
}

const loadStoredConversationStore = async (
  createDefaultEvents: () => AgentConversationEvent[]
): Promise<LoadedStoredConversationStore> => {
  const storedConversations = normalizeStoredConversationStore(
    await storage.getItem(conversationStoreKey())
  );
  const rawLegacyConversation = await storage.getItem(legacyConversationStoreKey());
  const legacyEvents = normalizeConversationEvents(rawLegacyConversation);
  const hasLegacyData = rawLegacyConversation !== undefined && rawLegacyConversation !== null;

  return {
    hasLegacyData,
    shouldPersistHydration: storedConversations === undefined || hasLegacyData,
    store: normalizeStoredConversations({
      defaultEvents: createDefaultEvents(),
      legacyEvents,
      store: storedConversations,
    }),
  };
};

export type StoredAgentConversationStoreSetter = (
  action: SetStateAction<StoredAgentConversationStore>,
  options?: {
    readonly immediate?: boolean;
  }
) => void;

export interface StoredAgentConversationPersistence {
  readonly flush: () => void;
}

export const useStoredAgentConversations = (
  createDefaultEvents: () => AgentConversationEvent[]
): readonly [
  StoredAgentConversationStore,
  StoredAgentConversationStoreSetter,
  boolean,
  boolean,
  StoredAgentConversationPersistence,
] => {
  const [store, setStore] = useState<StoredAgentConversationStore>(() =>
    normalizeStoredConversations({ defaultEvents: createDefaultEvents() })
  );
  const [isLoaded, setIsLoaded] = useState(false);
  const persisterRef = useRef<ConversationStorePersister | undefined>(undefined);
  const pendingImmediateRef = useRef<boolean | undefined>(undefined);
  const hydratedStoreRef = useRef<
    | {
        readonly hasLegacyData: boolean;
        readonly shouldPersist: boolean;
        readonly store: StoredAgentConversationStore;
      }
    | undefined
  >(undefined);
  const {
    data: loadedStore,
    isError,
    isSuccess,
  } = useQuery({
    gcTime: 0,
    queryFn: () => loadStoredConversationStore(createDefaultEvents),
    queryKey: conversationStoreQueryKey,
  });

  useEffect(() => {
    const persister = createConversationStorePersister();
    persisterRef.current = persister;
    const onPageHide = (): void => {
      pendingImmediateRef.current = true;
      void persister.flush();
    };
    const onVisibilityChange = (): void => {
      if (globalThis.document?.visibilityState === 'hidden') {
        pendingImmediateRef.current = true;
        void persister.flush();
      }
    };
    globalThis.addEventListener?.('pagehide', onPageHide);
    globalThis.document?.addEventListener?.('visibilitychange', onVisibilityChange);

    return () => {
      globalThis.removeEventListener?.('pagehide', onPageHide);
      globalThis.document?.removeEventListener?.('visibilitychange', onVisibilityChange);
      persister.dispose();
      if (persisterRef.current === persister) {
        persisterRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    if (isSuccess && loadedStore !== undefined) {
      hydratedStoreRef.current = {
        hasLegacyData: loadedStore.hasLegacyData,
        shouldPersist: loadedStore.shouldPersistHydration,
        store: loadedStore.store,
      };
      setStore(loadedStore.store);
      setIsLoaded(true);
    }
  }, [isSuccess, loadedStore]);

  useEffect(() => {
    if (!isLoaded) {
      return;
    }
    const persister = persisterRef.current;
    if (persister === undefined) {
      return;
    }
    const hydrated = hydratedStoreRef.current;
    if (hydrated !== undefined && hydrated.store === store) {
      hydratedStoreRef.current = undefined;
      if (!hydrated.shouldPersist) {
        return;
      }
      if (hydrated.hasLegacyData) {
        persister.removeLegacyConversationAfterNextWrite();
      }
    }
    const immediate = pendingImmediateRef.current ?? true;
    pendingImmediateRef.current = undefined;
    persister.schedule(store, { immediate });
  }, [isLoaded, store]);

  const setConversationStore = useCallback<StoredAgentConversationStoreSetter>(
    (action, options) => {
      const immediate = options?.immediate ?? true;
      pendingImmediateRef.current = immediate || pendingImmediateRef.current === true;
      setStore(action);
    },
    []
  );

  const flush = useCallback((): void => {
    pendingImmediateRef.current = true;
    void persisterRef.current?.flush();
  }, []);
  const persistence = useMemo(() => ({ flush }), [flush]);

  return [store, setConversationStore, isLoaded, isSuccess || isError, persistence];
};
