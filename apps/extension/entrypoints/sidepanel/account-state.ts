import { storage } from '#imports';
import type { QueryClient } from '@tanstack/react-query';
import { clearAccountStorage } from '@/src/shared/account-storage';
import { invalidateAgentWorkflowsCache } from '@/src/shared/agent-workflows-storage';
import { removeAccountScopedAgentsQueries } from '@/src/shared/side-panel-query-options';
import { clearPerConversationAtoms } from './agent-chat-atoms';
import { clearStoredDrafts } from './agent-draft-storage';
import { clearRemoteMcpSessionPool } from './remote-mcp-client';

/*
 * Every store that belongs to the signed-in account: its storage.local keys,
 * per-conversation drafts and usage, the persisted draft mirror, and the cached
 * agents data. Sign-out and session expiry both call this, so a list that grows
 * with a new account-scoped store is only ever edited here. The in-memory
 * stores are cleared even when the storage removal fails.
 */
export const clearAccountScopedState = async (
  queryClient: QueryClient,
  subject: string | null
): Promise<void> => {
  try {
    await clearAccountStorage(storage, subject);
  } finally {
    invalidateAgentWorkflowsCache();
    clearRemoteMcpSessionPool();
    clearPerConversationAtoms();
    await clearStoredDrafts();
    removeAccountScopedAgentsQueries(queryClient);
  }
};
