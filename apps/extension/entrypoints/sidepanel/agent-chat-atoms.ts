import { atom, getDefaultStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import { accountScopeGeneration } from '@/src/shared/account-scope';
import type { ContextUsage } from '@/src/shared/context-usage';
import type { RemoteMcpStore } from '@/src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import { loadRemoteMcpStore } from '@/src/shared/remote-mcp-storage';
import { conversationStoreAtom } from '@/src/shared/agent-conversation-tabs';

export { conversationStoreAtom };

/*
 * Shared remote MCP servers, hydrated from storage. Settings mutates it and the
 * chat panel reads it at submit time, so newly added/connected servers are
 * usable without a reload.
 */
export const remoteMcpStoreAtom = atom<RemoteMcpStore>({ servers: [] });

type AgentAtomStore = ReturnType<typeof getDefaultStore>;

/*
 * Every write to the canonical remote MCP atom advances the store's mutation version and
 * marks it authoritative. Hydration snapshots taken before a write are discarded instead of
 * overwriting newer saves, connects, or live refresh progress. State is per Jotai store so
 * hydrating one store cannot suppress or overwrite another.
 */
interface RemoteMcpStoreState {
  hydratedVersion: number | null;
  mutationVersion: number;
  resetEpoch: number;
}
const remoteMcpStoreStates = new WeakMap<AgentAtomStore, RemoteMcpStoreState>();
let remoteMcpHydrationEpoch = 0;

const remoteMcpStoreStateFor = (store: AgentAtomStore): RemoteMcpStoreState => {
  let state = remoteMcpStoreStates.get(store);
  if (state === undefined) {
    state = { hydratedVersion: null, mutationVersion: 0, resetEpoch: remoteMcpHydrationEpoch };
    remoteMcpStoreStates.set(store, state);
  }
  return state;
};

export const setRemoteMcpStore = (store: AgentAtomStore, next: RemoteMcpStore): void => {
  const state = remoteMcpStoreStateFor(store);
  store.set(remoteMcpStoreAtom, next);
  state.mutationVersion += 1;
  state.hydratedVersion = state.mutationVersion;
  state.resetEpoch = remoteMcpHydrationEpoch;
};

export const updateRemoteMcpStoreAtom = (
  store: AgentAtomStore,
  update: (current: RemoteMcpStore) => RemoteMcpStore
): void => {
  setRemoteMcpStore(store, update(store.get(remoteMcpStoreAtom)));
};

export const hydrateRemoteMcpStoreAtom = async ({
  signal,
  storageArea,
  store,
}: {
  readonly signal?: AbortSignal;
  readonly storageArea: RemoteMcpStorageArea;
  readonly store: AgentAtomStore;
}): Promise<RemoteMcpStore | undefined> => {
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) {
    return undefined;
  }
  const state = remoteMcpStoreStateFor(store);
  if (
    state.hydratedVersion === state.mutationVersion &&
    state.resetEpoch === remoteMcpHydrationEpoch
  ) {
    return store.get(remoteMcpStoreAtom);
  }

  const accountGeneration = accountScopeGeneration();
  const { mutationVersion } = state;
  const hydrationEpoch = remoteMcpHydrationEpoch;

  const loaded = await loadRemoteMcpStore(storageArea).catch(() => null);
  if (loaded === null) {
    // A failed hydration leaves the shared store untouched and must not reject.
    return undefined;
  }

  if (
    isAborted() ||
    remoteMcpHydrationEpoch !== hydrationEpoch ||
    accountScopeGeneration() !== accountGeneration
  ) {
    return undefined;
  }
  if (state.mutationVersion !== mutationVersion) {
    return store.get(remoteMcpStoreAtom);
  }
  setRemoteMcpStore(store, loaded);
  return loaded;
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
  store.set(remoteMcpStoreAtom, { servers: [] });
  const remoteMcpState = remoteMcpStoreStateFor(store);
  remoteMcpState.mutationVersion += 1;
  remoteMcpState.hydratedVersion = null;
  remoteMcpHydrationEpoch += 1;
  remoteMcpState.resetEpoch = remoteMcpHydrationEpoch;
  /*
   * Drop the active conversation store so a different account cannot read the
   * previous account's active conversation id or mode.
   */
  store.set(conversationStoreAtom, undefined);
  store.set(conversationHistoryActionsAtom, undefined);
};
