/* eslint-disable import/max-dependencies -- one cleanup routine owns every account-scoped store. */
import { browser, storage } from '#imports';
import type { QueryClient } from '@tanstack/react-query';
import { getDefaultStore } from 'jotai';
import { clearAccountStorage } from '@/src/shared/account-storage';
import type { AccountStorageKeys } from '@/src/shared/account-storage';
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
 * Every store that belongs to the signed-in account: its storage.local keys,
 * per-conversation drafts and usage, the persisted draft mirror, and the cached
 * agents data. Sign-out and session expiry both call this, so a list that grows
 * with a new account-scoped store is only ever edited here. The in-memory
 * stores are cleared even when the storage removal fails.
 */
const accountStorageKeys: AccountStorageKeys = {
  getKeys: async () => {
    const { local } = browser.storage;
    // StorageArea.getKeys() is Chrome 130+ / Firefox 120+; fall back to the previous snapshot path on older browsers.
    try {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- older MV3 browsers omit StorageArea.getKeys even though its type declares it.
      if (typeof local.getKeys === 'function') {
        return await local.getKeys();
      }
    } catch {
      // Some MV3 builds expose getKeys but reject; use the snapshot path instead.
    }
    return Object.keys(await storage.snapshot('local'));
  },
  removeItems: keys => storage.removeItems(keys),
};

export const clearAccountScopedState = async (
  queryClient: QueryClient,
  subject: string | null
): Promise<void> => {
  try {
    // Stop in-flight approval work before sweeping storage so its writes cannot land after the sweep.
    await clearPendingApproval();
    await clearAccountStorage(accountStorageKeys, subject);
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
