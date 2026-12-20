import { atom } from 'jotai';
import type { AgentMode } from '@/src/shared/agent-conversation';
import { defaultMode } from '@/src/shared/agent-chat-placeholder';
import { conversationStoreAtom } from './agent-chat-atoms';

export const settingsDialogOpenAtom = atom(false);

/** Derived mode of the active conversation. Undefined until a store is loaded. */
export const conversationModeAtom = atom<AgentMode | undefined>(get => {
  const store = get(conversationStoreAtom);
  if (store === undefined) {
    return undefined;
  }
  const active = store.conversations.find(
    conversation => conversation.id === store.activeConversationId
  );
  return active?.mode ?? defaultMode;
});

/** Derived id of the active conversation. Undefined until a store is loaded. */
export const activeConversationIdAtom = atom<string | undefined>(
  get => get(conversationStoreAtom)?.activeConversationId
);
