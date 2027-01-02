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
  control: { failRemoveItems: false, getKeysCalls: 0, hasGetKeys: true, snapshotCalls: 0 },
  localStore: new Map<string, unknown>(),
}));

interface LocalStorageMock {
  readonly getKeys: (() => Promise<string[]>) | undefined;
}

interface StorageMock {
  getItem(key: string): unknown;
  removeItem(key: string): void;
  removeItems(this: unknown, keys: readonly `local:${string}`[]): Promise<void>;
  setItem(this: unknown, key: string, value: unknown): void;
  snapshot(this: unknown): Record<string, unknown>;
}

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => {
  const local: LocalStorageMock = {
    get getKeys() {
      if (!harness.control.hasGetKeys) {
        // oxlint-disable-next-line unicorn/no-useless-undefined -- models an older storage area without getKeys.
        return undefined;
      }
      return function getKeys(this: unknown) {
        if (this !== local) {
          throw new TypeError('Illegal invocation');
        }
        harness.control.getKeysCalls += 1;
        return Promise.resolve(
          [...harness.localStore.keys()].map(key => key.replace(/^local:/, ''))
        );
      };
    },
  };
  const storageApi: StorageMock = {
    getItem: (key: string) => harness.localStore.get(key) ?? null,
    removeItem: (key: string) => {
      harness.localStore.delete(key);
    },
    removeItems(this: unknown, keys: readonly `local:${string}`[]) {
      if (this !== storageApi) {
        throw new TypeError('Illegal invocation');
      }
      if (harness.control.failRemoveItems) {
        return Promise.reject(new Error('storage unavailable'));
      }
      for (const key of keys) {
        harness.localStore.delete(key);
      }
      return Promise.resolve();
    },
    setItem(this: unknown, key: string, value: unknown) {
      if (this !== storageApi) {
        throw new TypeError('Illegal invocation');
      }
      harness.localStore.set(key, value);
    },
    snapshot(this: unknown) {
      if (this !== storageApi) {
        throw new TypeError('Illegal invocation');
      }
      harness.control.snapshotCalls += 1;
      return Object.fromEntries(
        [...harness.localStore.entries()].map(([key, value]) => [key.replace(/^local:/, ''), value])
      );
    },
  };
  return {
    browser: {
      storage: { local },
    },
    storage: storageApi,
  };
});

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
    harness.control.failRemoveItems = false;
    harness.control.getKeysCalls = 0;
    harness.control.hasGetKeys = true;
    harness.control.snapshotCalls = 0;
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

  it('enumerates keys without snapshotting values during account cleanup', async () => {
    const queryClient = createSidePanelQueryClient();
    harness.localStore.set('local:kiloAccountOwner', { grantId: 'grant-1', subject: 'subject-a' });
    harness.localStore.set('local:kiloAgentMemories', [{ id: 'mem-account' }]);
    harness.localStore.set('local:kiloAgentMemories:subject-a', [{ id: 'mem-scoped' }]);
    harness.localStore.set('local:kiloAgentMemories:subject-b', [{ id: 'mem-other' }]);
    harness.localStore.set('local:kiloLocalAgentSettings', { enabled: true });

    await clearAccountScopedState(queryClient, 'subject-a');

    expect(harness.control.getKeysCalls).toBeGreaterThanOrEqual(1);
    expect(harness.control.snapshotCalls).toBe(0);
    expect(harness.localStore.has('local:kiloAgentMemories')).toBe(false);
    expect(harness.localStore.has('local:kiloAgentMemories:subject-a')).toBe(false);
    expect(harness.localStore.get('local:kiloAgentMemories:subject-b')).toStrictEqual([
      { id: 'mem-other' },
    ]);
    expect(harness.localStore.get('local:kiloLocalAgentSettings')).toStrictEqual({
      enabled: true,
    });
    expect(harness.localStore.get('local:kiloAccountOwner')).toStrictEqual({
      grantId: 'grant-1',
      subject: 'subject-a',
    });
  });

  it('falls back to a snapshot when the storage area cannot enumerate keys', async () => {
    harness.control.hasGetKeys = false;
    const queryClient = createSidePanelQueryClient();
    harness.localStore.set('local:kiloAgentMemories', [{ id: 'mem-account' }]);
    harness.localStore.set('local:kiloAgentMemories:subject-a', [{ id: 'mem-scoped' }]);
    harness.localStore.set('local:kiloAgentMemories:subject-b', [{ id: 'mem-other' }]);
    harness.localStore.set('local:kiloLocalAgentSettings', { enabled: true });

    await clearAccountScopedState(queryClient, 'subject-a');

    expect(harness.control.getKeysCalls).toBe(0);
    expect(harness.control.snapshotCalls).toBe(1);
    expect(harness.localStore.has('local:kiloAgentMemories')).toBe(false);
    expect(harness.localStore.has('local:kiloAgentMemories:subject-a')).toBe(false);
    expect(harness.localStore.get('local:kiloAgentMemories:subject-b')).toStrictEqual([
      { id: 'mem-other' },
    ]);
    expect(harness.localStore.get('local:kiloLocalAgentSettings')).toStrictEqual({
      enabled: true,
    });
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
