import { atom, getDefaultStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import { accountScopeGeneration } from '@/src/shared/account-scope';
import type { ContextUsage } from '@/src/shared/context-usage';
import type { RemoteMcpStore } from '@/src/shared/remote-mcp';
import { loadRemoteMcpStore, remoteMcpStoreMutationVersion } from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import { conversationStoreAtom } from '@/src/shared/agent-conversation-tabs';

export { conversationStoreAtom };

const remoteMcpStoreStateAtom = atom<RemoteMcpStore>({ servers: [] });
const remoteMcpStoreRevisionAtom = atom(0);

/*
 * Shared remote MCP servers, hydrated from storage. Settings mutates it and the
 * chat panel reads it at submit time, so newly added/connected servers are
 * usable without a reload. Every write, including a direct `store.set`, bumps
 * the revision so a late storage read can detect any intervening update, even
 * when the same state object is written again.
 */
export const remoteMcpStoreAtom = atom(
  get => get(remoteMcpStoreStateAtom),
  (get, set, next: RemoteMcpStore) => {
    set(remoteMcpStoreRevisionAtom, get(remoteMcpStoreRevisionAtom) + 1);
    set(remoteMcpStoreStateAtom, next);
  }
);

type JotaiStore = ReturnType<typeof getDefaultStore>;

interface InFlightRemoteMcpHydration {
  readonly interests: Set<symbol>;
  readonly promise: Promise<RemoteMcpStore | undefined>;
}

/*
 * Per-store coordination for the shared remote MCP atom. In-flight reads
 * coalesce per account scope and stay registered until settlement, and a read
 * with no interested callers left publishes nothing.
 */
interface RemoteMcpHydrationCoordination {
  readonly inFlight: Map<number, InFlightRemoteMcpHydration>;
}

const remoteMcpHydrationByStore = new WeakMap<JotaiStore, RemoteMcpHydrationCoordination>();

const hydrationCoordinationFor = (store: JotaiStore): RemoteMcpHydrationCoordination => {
  let coordination = remoteMcpHydrationByStore.get(store);
  if (coordination === undefined) {
    coordination = { inFlight: new Map() };
    remoteMcpHydrationByStore.set(store, coordination);
  }
  return coordination;
};

/* Shared writer for settings mutations and chat refresh progress/final results. */
export const writeRemoteMcpStore = (store: JotaiStore, next: RemoteMcpStore): void => {
  store.set(remoteMcpStoreAtom, next);
};

/*
 * Hydrate the shared remote MCP store from storage. Returns the loaded store only
 * when it was published; failures, cancellation, and stale reads return undefined.
 */
export const hydrateRemoteMcpStore = async (
  storageArea: RemoteMcpStorageArea,
  store: JotaiStore,
  signal?: AbortSignal
): Promise<RemoteMcpStore | undefined> => {
  if (signal?.aborted === true) {
    return undefined;
  }
  const coordination = hydrationCoordinationFor(store);
  const scopeGeneration = accountScopeGeneration();
  let entry = coordination.inFlight.get(scopeGeneration);
  if (entry === undefined) {
    const mutationVersion = remoteMcpStoreMutationVersion();
    const writeRevision = store.get(remoteMcpStoreRevisionAtom);
    const interests = new Set<symbol>();
    const deferred = Promise.withResolvers<RemoteMcpStore | undefined>();
    const created: InFlightRemoteMcpHydration = { interests, promise: deferred.promise };
    const isCurrent = (): boolean =>
      coordination.inFlight.get(scopeGeneration) === created &&
      interests.size > 0 &&
      accountScopeGeneration() === scopeGeneration &&
      remoteMcpStoreMutationVersion() === mutationVersion &&
      store.get(remoteMcpStoreRevisionAtom) === writeRevision;
    coordination.inFlight.set(scopeGeneration, created);
    void (async (): Promise<void> => {
      let loaded: RemoteMcpStore | undefined = undefined;
      try {
        const nextStore = await loadRemoteMcpStore(storageArea);
        if (isCurrent()) {
          writeRemoteMcpStore(store, nextStore);
          loaded = nextStore;
        }
      } catch {
        // A failed hydration leaves the shared store untouched and must not reject.
      } finally {
        if (coordination.inFlight.get(scopeGeneration) === created) {
          coordination.inFlight.delete(scopeGeneration);
        }
      }
      deferred.resolve(loaded);
    })();
    entry = created;
  }
  const activeEntry = entry;
  const token = Symbol('remote-mcp-hydration-interest');
  activeEntry.interests.add(token);
  const release = (): void => {
    activeEntry.interests.delete(token);
  };
  if (signal === undefined) {
    try {
      return await activeEntry.promise;
    } finally {
      release();
    }
  }
  signal.addEventListener('abort', release, { once: true });
  try {
    return await activeEntry.promise;
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
};

/*
 * Per-conversation draft text, mirrored to storage (`local:kiloAgentDrafts`) on every edit so a
 * panel reload keeps it. Keys for closed-but-not-deleted conversations are kept so their drafts
 * survive reopen; the stored copy is dropped when the conversation is deleted or closed empty.
 */
export const draftAtomFamily = atomFamily((_conversationId: string) => atom(''));

// Per-conversation pending message, sent as the next turn when the current run ends.
// One message per conversation; a send during a run appends to it.
// In-memory only, so a reload drops it.
// Cleared when its run aborts, when its conversation closes, and on delete or sign-out.
// Nothing would ever drain it after that.
export const queuedMessageAtomFamily = atomFamily((_conversationId: string) =>
  atom<string | undefined>()
);

// Per-conversation context usage from the latest gateway turn (in-memory only).
// Same lifecycle as drafts: kept across close, evicted on delete and on sign-out.
export const contextUsageAtomFamily = atomFamily((_conversationId: string) =>
  atom<ContextUsage | undefined>()
);

// Per-conversation running session spend (USD) from streamed usage.cost (in-memory only).
// Same lifecycle as drafts/usage: kept across close and compaction, evicted on delete and sign-out.
export const sessionCostAtomFamily = atomFamily((_conversationId: string) => atom(0));

// Event id of the assistant message currently streaming content for a conversation.
// Cleared when that message's stream ends (even if later tool rounds continue).
export const streamingMessageIdAtomFamily = atomFamily((_conversationId: string) =>
  atom<string | undefined>()
);

export interface StreamingTextState {
  readonly eventId: string;
  readonly text: string;
}

// Live streamed text for the active assistant message / thinking block. Kept out of the
// Conversation store so per-token updates only re-render the streaming leaf row; committed
// Into the store at turn checkpoints.
export const streamingAssistantTextAtomFamily = atomFamily((_conversationId: string) =>
  atom<StreamingTextState | undefined>()
);
export const streamingThinkingTextAtomFamily = atomFamily((_conversationId: string) =>
  atom<StreamingTextState | undefined>()
);
export const streamingThinkingMessageIdAtomFamily = atomFamily((_conversationId: string) =>
  atom<string | undefined>()
);

export interface ConversationHistoryActions {
  readonly onDeleteConversation: (conversationId: string) => void;
  readonly onOpenConversation: (conversationId: string) => void;
}
// Stable callbacks from the chat panel so the header slot does not re-render on store updates.
export const conversationHistoryActionsAtom = atom<ConversationHistoryActions | undefined>();

// Ids of conversations with an in-flight run / compaction.
export const runningConversationIdsAtom = atom<readonly string[]>([]);
export const compactingConversationIdsAtom = atom<readonly string[]>([]);

// Evict a single conversation's in-memory atoms (draft + usage + session cost + streaming state + queued message).
export const evictConversationAtoms = (conversationId: string): void => {
  draftAtomFamily.remove(conversationId);
  contextUsageAtomFamily.remove(conversationId);
  sessionCostAtomFamily.remove(conversationId);
  streamingMessageIdAtomFamily.remove(conversationId);
  streamingAssistantTextAtomFamily.remove(conversationId);
  streamingThinkingTextAtomFamily.remove(conversationId);
  streamingThinkingMessageIdAtomFamily.remove(conversationId);
  queuedMessageAtomFamily.remove(conversationId);
};

/*
 * Drop all per-conversation in-memory state. Called on sign-out so a different
 * account on the same profile (no reload) never inherits the prior user's
 * drafts/usage — conversation ids are deterministic (conversation-1, ...), so
 * the atom families would otherwise hand back the old account's values.
 */
export const clearPerConversationAtoms = (): void => {
  const ids = new Set([
    ...draftAtomFamily.getParams(),
    ...contextUsageAtomFamily.getParams(),
    ...sessionCostAtomFamily.getParams(),
    ...streamingMessageIdAtomFamily.getParams(),
    ...streamingAssistantTextAtomFamily.getParams(),
    ...streamingThinkingTextAtomFamily.getParams(),
    ...streamingThinkingMessageIdAtomFamily.getParams(),
    ...queuedMessageAtomFamily.getParams(),
  ]);
  for (const id of ids) {
    evictConversationAtoms(id);
  }
  const store = getDefaultStore();
  store.set(runningConversationIdsAtom, []);
  store.set(compactingConversationIdsAtom, []);
  // The shared remote MCP servers carry the previous account's credentials.
  // The next account must start from an empty store and hydrate its own.
  // Reset hydration coordination too so a late read from the prior account cannot publish.
  hydrationCoordinationFor(store).inFlight.clear();
  writeRemoteMcpStore(store, { servers: [] });
  /*
   * Drop the active conversation store so a different account cannot read the
   * previous account's active conversation id or mode.
   */
  store.set(conversationStoreAtom, undefined);
  store.set(conversationHistoryActionsAtom, undefined);
};
