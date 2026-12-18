import { atom, getDefaultStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import type { ReactNode } from 'react';
import type { ContextUsage } from '@/src/shared/context-usage';
import type { RemoteMcpStore } from '@/src/shared/remote-mcp';

/*
 * Shared remote MCP servers, hydrated from storage. Settings mutates it and the
 * chat panel reads it at submit time, so newly added/connected servers are
 * usable without a reload.
 */
export const remoteMcpStoreAtom = atom<RemoteMcpStore>({ servers: [] });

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

// Live streamed assistant and thinking text. Only the single active streaming row
// Subscribes to these, so per-token deltas never touch conversationStore or the panel.
export const streamingAssistantTextAtomFamily = atomFamily((_conversationId: string) => atom(''));
export const streamingThinkingTextAtomFamily = atomFamily((_conversationId: string) => atom(''));
// Event id of the thinking block currently streaming for a conversation.
export const streamingThinkingMessageIdAtomFamily = atomFamily((_conversationId: string) =>
  atom<string | undefined>()
);

// The header history slot is published through atoms so the chat panel can update it
// Without lifting state into SignedInView and re-rendering the whole panel tree.
export const conversationHistoryVisibleAtom = atom(false);
export const conversationHistorySlotAtom = atom<ReactNode>(null);

// Ids of conversations with an in-flight run / compaction.
export const runningConversationIdsAtom = atom<readonly string[]>([]);
export const compactingConversationIdsAtom = atom<readonly string[]>([]);

// Evict a single conversation's in-memory atoms (draft + context usage + session cost + streaming state + queued message).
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
};
