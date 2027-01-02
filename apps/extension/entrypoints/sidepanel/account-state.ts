/* eslint-disable import/max-dependencies -- one cleanup routine owns every account-scoped store. */
import { browser, storage } from '#imports';
import type { QueryClient } from '@tanstack/react-query';
import { getDefaultStore } from 'jotai';
import { clearAccountStorage, createAccountStorageArea } from '@/src/shared/account-storage';
import { clearToolImages } from '@/src/shared/agent-tool-images';
import { invalidateAgentWorkflowsCache } from '@/src/shared/agent-workflows-storage';
import { removeAccountScopedSidePanelQueries } from '@/src/shared/side-panel-query-options';
import { clearPerConversationAtoms } from './agent-chat-atoms';
import { clearStoredDrafts } from './agent-draft-storage';
import { clearAgentConversationCache } from './agents-conversation-adapter';
import { clearPendingApproval } from './pending-approval';
import { clearRemoteMcpSessionPool } from './remote-mcp-client';
import { workflowRunRequestAtom } from './workflow-settings-state';

/*
 * Chrome only exposes StorageArea.getKeys() from 130; older Chrome and some
 * Chromium forks lack it. Fall back to the snapshot keys so the sweep still
 * runs there.
 */
const listLocalStorageKeys = async (): Promise<string[]> => {
  const local: { getKeys?: () => Promise<string[]> } = browser.storage.local;
  if (local.getKeys === undefined) {
    return Object.keys(await storage.snapshot('local'));
  }
  return local.getKeys();
};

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
    // Stop in-flight approval work before sweeping storage so its writes cannot land after the sweep.
    await clearPendingApproval();
    await clearAccountStorage(createAccountStorageArea(storage, listLocalStorageKeys), subject);
  } finally {
    clearRemoteMcpSessionPool();
    clearPerConversationAtoms();
    getDefaultStore().set(workflowRunRequestAtom, undefined);
    clearToolImages();
    clearAgentConversationCache();
    invalidateAgentWorkflowsCache();
    removeAccountScopedSidePanelQueries(queryClient);
    await clearStoredDrafts();
  }
};
