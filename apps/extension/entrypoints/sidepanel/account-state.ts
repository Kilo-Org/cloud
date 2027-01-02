/* eslint-disable import/max-dependencies -- one cleanup routine owns every account-scoped store. */
import { browser, storage } from '#imports';
import type { QueryClient } from '@tanstack/react-query';
import { getDefaultStore } from 'jotai';
import { clearAccountStorage } from '@/src/shared/account-storage';
import { clearToolImages } from '@/src/shared/agent-tool-images';
import { invalidateAgentWorkflowsCache } from '@/src/shared/agent-workflows-storage';
import { removeAccountScopedSidePanelQueries } from '@/src/shared/side-panel-query-options';
import { clearPerConversationAtoms } from './agent-chat-atoms';
import { clearStoredDrafts } from './agent-draft-storage';
import { clearAgentConversationCache } from './agents-conversation-adapter';
import { clearPendingApproval } from './pending-approval';
import { clearRemoteMcpSessionPool } from './remote-mcp-client';
import { workflowRunRequestAtom } from './workflow-settings-state';

interface StorageLocalGetKeys {
  getKeys?: () => Promise<string[]>;
}

const getLocalStorageKeys = (): (() => Promise<string[]>) | undefined => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- older browser storage areas omit the Chrome 130 getKeys method probed at runtime.
  const local = browser.storage.local as unknown as StorageLocalGetKeys;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- older browser storage areas omit the Chrome 130 getKeys method probed at runtime.
  return typeof local.getKeys === 'function' ? local.getKeys.bind(local) : undefined;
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
    const getKeys = getLocalStorageKeys();
    await clearAccountStorage(
      getKeys === undefined
        ? storage
        : {
            getKeys,
            removeItems: keys => storage.removeItems(keys),
            setItem: (key, value) => storage.setItem(key, value),
            snapshot: base => storage.snapshot(base),
          },
      subject
    );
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
