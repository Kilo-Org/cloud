/* eslint-disable jest/max-expects, jest/no-hooks, max-lines -- test fixture constraints */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '@kilocode/cloud-agent-sdk';
import { getDefaultStore } from 'jotai';
import {
  getToolImage,
  getToolImagesRevision,
  rememberToolImage,
} from '@/src/shared/agent-tool-images';
import {
  AGENT_WORKFLOWS_STORAGE_KEY,
  loadAgentWorkflows,
} from '@/src/shared/agent-workflows-storage';
import {
  activeSessionsQueryKey,
  createSidePanelQueryClient,
  getAuthValidationQueryKey,
  getGatewayModelsQueryKey,
  getModelPreferencesQueryKey,
  getOrganizationsQueryKey,
  getTabListQueryKey,
} from '@/src/shared/side-panel-query-options';
import { clearAccountScopedState } from './account-state';
import {
  clearAgentConversationCache,
  toAgentConversationItemList,
} from './agents-conversation-adapter';
import {
  clearPendingApproval,
  decidePendingApproval,
  pendingApprovalAtom,
  pendingLifecycleAtom,
  pendingLockAtom,
  requestApproval,
} from './pending-approval';
import { workflowRunRequestAtom } from './workflow-settings-state';

const harness = vi.hoisted(() => ({
  calls: { getKeys: 0, snapshot: 0 },
  control: { failRemoveItems: false, getKeysRejects: false, getKeysUnavailable: false },
  localStore: new Map<string, unknown>(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    storage: {
      local: {
        get getKeys() {
          if (harness.control.getKeysUnavailable) {
            return null;
          }
          return () => {
            harness.calls.getKeys += 1;
            if (harness.control.getKeysRejects) {
              return Promise.reject(new Error('getKeys unavailable'));
            }
            return Promise.resolve(
              [...harness.localStore.keys()].map(key => key.replace(/^local:/, ''))
            );
          };
        },
      },
    },
  },
  storage: {
    getItem: (key: string) => harness.localStore.get(key) ?? null,
    removeItem: (key: string) => {
      harness.localStore.delete(key);
    },
    removeItems: (keys: readonly `local:${string}`[]) => {
      if (harness.control.failRemoveItems) {
        return Promise.reject(new Error('storage unavailable'));
      }
      for (const key of keys) {
        harness.localStore.delete(key);
      }
      return Promise.resolve();
    },
    setItem: (key: string, value: unknown) => {
      harness.localStore.set(key, value);
    },
    snapshot: () => {
      harness.calls.snapshot += 1;
      return Object.fromEntries(
        [...harness.localStore.entries()].map(([key, value]) => [key.replace(/^local:/, ''), value])
      );
    },
  },
}));

const workflowDraft = {
  createdAt: 1_700_000_000_000,
  description: 'A test workflow',
  name: 'Test Workflow',
  scopeOrigin: 'https://example.com',
  script: 'return { done: true, result: 1 };',
};

const workflow = {
  ...workflowDraft,
  id: 'wf-prior-account',
  updatedAt: 1_700_000_000_000,
};

const memoryDraft = {
  createdAt: 1_700_000_000_000,
  pageTitle: 'Test Page',
  pageUrl: 'https://example.com',
  text: 'Some text',
};

const createWorkflowStorage = (values: Map<string, unknown>) => {
  const watchers = new Map<string, Set<() => void>>();

  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      values.set(key, value);
    },
    watch: (key: string, listener: () => void) => {
      const keyWatchers = watchers.get(key) ?? new Set<() => void>();
      keyWatchers.add(listener);
      watchers.set(key, keyWatchers);
      return () => {
        keyWatchers.delete(listener);
      };
    },
  };
};

const createLocalApprovalStorage = () => ({
  getItem: (key: string) => harness.localStore.get(key) ?? null,
  removeItem: (key: string) => {
    harness.localStore.delete(key);
  },
  setItem: (key: string, value: unknown) => {
    harness.localStore.set(key, value);
  },
});

const gateSetItemForKey = (
  storageArea: { setItem(key: string, value: unknown): void | Promise<void> },
  { gate, gatedKey, onStart }: { gate: Promise<void>; gatedKey: string; onStart: () => void }
): void => {
  const setItem = storageArea.setItem.bind(storageArea);

  storageArea.setItem = async (key: string, value: unknown) => {
    if (key === gatedKey) {
      onStart();
      await gate;
    }
    await setItem(key, value);
  };
};

const populateAccountScopedState = async () => {
  const queryClient = createSidePanelQueryClient();
  const store = getDefaultStore();

  const controller = new AbortController();
  const approval = requestApproval(
    createWorkflowStorage(new Map<string, unknown>()),
    'workflow',
    workflowDraft,
    controller.signal
  );
  await vi.waitUntil(() => store.get(pendingLifecycleAtom).phase === 'pending');

  store.set(workflowRunRequestAtom, { workflowId: 'wf-prior-account' });
  rememberToolImage('part-1', { dataUrl: 'data:image/png;base64,abc', mime: 'image/png' });

  const workflowValues = new Map<string, unknown>();
  const workflowStorage = createWorkflowStorage(workflowValues);
  await loadAgentWorkflows(workflowStorage);
  workflowValues.set(AGENT_WORKFLOWS_STORAGE_KEY, [workflow]);

  queryClient.setQueryData(activeSessionsQueryKey({ organizationId: null, token: 'token-a' }), []);
  queryClient.setQueryData(getAuthValidationQueryKey('token-a'), { status: 'signedIn' });
  queryClient.setQueryData(
    getGatewayModelsQueryKey({ organizationId: 'org-1', token: 'token-a' }),
    []
  );
  queryClient.setQueryData(
    getModelPreferencesQueryKey({ organizationId: 'org-1', token: 'token-a' }),
    {}
  );
  queryClient.setQueryData(getOrganizationsQueryKey('token-a'), []);
  queryClient.setQueryData(['side-panel', 'agent-conversations'], { conversations: [] });
  queryClient.setQueryData(getTabListQueryKey(), [{ id: 1 }]);

  return { approval, queryClient, workflowStorage };
};

describe('account scoped state cleanup', () => {
  beforeEach(() => {
    harness.calls.getKeys = 0;
    harness.calls.snapshot = 0;
    harness.control.failRemoveItems = false;
    harness.control.getKeysRejects = false;
    harness.control.getKeysUnavailable = false;
    harness.localStore.clear();
    clearAgentConversationCache();
  });

  afterEach(async () => {
    await clearPendingApproval();
  });

  it('clears every account-scoped in-memory store and query cache', async () => {
    const { approval, queryClient, workflowStorage } = await populateAccountScopedState();
    const store = getDefaultStore();
    const revision = getToolImagesRevision();

    await clearAccountScopedState(queryClient, 'subject-a');

    expect(store.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(store.get(pendingApprovalAtom)).toBeUndefined();
    expect(store.get(pendingLockAtom)).toBe(false);
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(store.get(workflowRunRequestAtom)).toBeUndefined();
    expect(getToolImage('part-1')).toBeUndefined();
    expect(getToolImagesRevision()).toBeGreaterThan(revision);
    expect(harness.calls.getKeys).toBe(1);
    expect(harness.calls.snapshot).toBe(0);

    await expect(loadAgentWorkflows(workflowStorage)).resolves.toStrictEqual([
      { ...workflow, approvedScriptHash: undefined },
    ]);

    expect(
      queryClient.getQueryData(activeSessionsQueryKey({ organizationId: null, token: 'token-a' }))
    ).toBeUndefined();
    expect(queryClient.getQueryData(getAuthValidationQueryKey('token-a'))).toBeUndefined();
    expect(
      queryClient.getQueryData(
        getGatewayModelsQueryKey({ organizationId: 'org-1', token: 'token-a' })
      )
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(
        getModelPreferencesQueryKey({ organizationId: 'org-1', token: 'token-a' })
      )
    ).toBeUndefined();
    expect(queryClient.getQueryData(getOrganizationsQueryKey('token-a'))).toBeUndefined();
    expect(queryClient.getQueryData(['side-panel', 'agent-conversations'])).toBeUndefined();
    expect(queryClient.getQueryData(getTabListQueryKey())).toStrictEqual([{ id: 1 }]);
  });

  it('falls back to snapshot key listing when storage getKeys is unavailable', async () => {
    harness.control.getKeysUnavailable = true;
    harness.localStore.set('local:kiloAgentConversations', { conversations: [] });
    harness.localStore.set('local:kiloLocalAgentSettings', { enabled: true });

    await clearAccountScopedState(createSidePanelQueryClient(), 'subject-a');

    expect(harness.localStore.has('local:kiloAgentConversations')).toBe(false);
    expect(harness.localStore.has('local:kiloLocalAgentSettings')).toBe(true);
    expect(harness.calls.getKeys).toBe(0);
    expect(harness.calls.snapshot).toBe(1);
  });

  it('falls back to snapshot key listing when storage getKeys rejects', async () => {
    harness.control.getKeysRejects = true;
    harness.localStore.set('local:kiloAgentConversations', { conversations: [] });
    harness.localStore.set('local:kiloLocalAgentSettings', { enabled: true });

    await clearAccountScopedState(createSidePanelQueryClient(), 'subject-a');

    expect(harness.localStore.has('local:kiloAgentConversations')).toBe(false);
    expect(harness.localStore.has('local:kiloLocalAgentSettings')).toBe(true);
    expect(harness.calls.getKeys).toBe(1);
    expect(harness.calls.snapshot).toBe(1);
  });

  it('clears cached agent conversation items', async () => {
    const queryClient = createSidePanelQueryClient();
    let partReads = 0;
    const parts = new Proxy<StoredMessage['parts']>(
      [
        {
          id: 'p-account',
          messageID: 'msg-account',
          sessionID: 'ses-account',
          text: 'account transcript',
          type: 'text' as const,
        },
      ],
      {
        get(target, property, receiver) {
          partReads += 1;
          return Reflect.get(target, property, receiver) as unknown;
        },
      }
    );
    const messages: StoredMessage[] = [
      {
        info: {
          agent: '',
          id: 'msg-account',
          model: { modelID: 'test', providerID: 'kilo' },
          role: 'user',
          sessionID: 'ses-account',
          time: { created: 1000 },
        },
        parts,
      },
    ];
    toAgentConversationItemList(messages);
    const readsAfterFirst = partReads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    toAgentConversationItemList(messages);
    expect(partReads).toBe(readsAfterFirst);

    await clearAccountScopedState(queryClient, 'subject-a');

    toAgentConversationItemList(messages);
    expect(partReads).toBeGreaterThan(readsAfterFirst);
  });

  it('clears in-memory state even when account storage removal fails', async () => {
    harness.control.failRemoveItems = true;
    const { approval, queryClient, workflowStorage } = await populateAccountScopedState();
    const store = getDefaultStore();

    await expect(clearAccountScopedState(queryClient, 'subject-a')).rejects.toThrow(
      'storage unavailable'
    );

    expect(store.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(store.get(workflowRunRequestAtom)).toBeUndefined();
    expect(getToolImage('part-1')).toBeUndefined();
    await expect(loadAgentWorkflows(workflowStorage)).resolves.toStrictEqual([
      { ...workflow, approvedScriptHash: undefined },
    ]);
    expect(queryClient.getQueryData(['side-panel', 'agent-conversations'])).toBeUndefined();
    expect(queryClient.getQueryData(getTabListQueryKey())).toStrictEqual([{ id: 1 }]);
  });

  it('finishes in-flight approval writes before sweeping account storage', async () => {
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const approvalStorage = createLocalApprovalStorage();
    gateSetItemForKey(approvalStorage, {
      gate: gate.promise,
      gatedKey: 'local:kiloAgentMemories',
      onStart: () => {
        writeStarted.resolve();
      },
    });
    const controller = new AbortController();
    const store = getDefaultStore();

    const approval = requestApproval(approvalStorage, 'memory', memoryDraft, controller.signal);
    await vi.waitUntil(() => store.get(pendingLifecycleAtom).phase === 'pending');

    const decision = decidePendingApproval(store, approvalStorage, 'memory', memoryDraft, true);
    expect(store.get(pendingLifecycleAtom).phase).toBe('settling');
    await writeStarted.promise;

    const cleanup = clearAccountScopedState(createSidePanelQueryClient(), 'subject-a');
    await Promise.resolve();
    expect(harness.localStore.has('local:kiloAgentMemories')).toBe(false);

    gate.resolve();
    const outcome = await decision;
    await cleanup;

    expect(outcome.status).toBe('approved');
    await expect(approval).resolves.toStrictEqual(outcome);
    expect(harness.localStore.has('local:kiloAgentMemories')).toBe(false);
    expect(harness.localStore.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    expect(store.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
  });
});
