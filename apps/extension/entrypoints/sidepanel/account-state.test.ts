import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  clearPendingApproval,
  pendingApprovalAtom,
  pendingLifecycleAtom,
  pendingLockAtom,
  requestApproval,
} from './pending-approval';
import { workflowRunRequestAtom } from './workflow-settings-state';

const harness = vi.hoisted(() => ({
  control: { failRemoveItems: false },
  localStore: new Map<string, unknown>(),
}));

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  storage: {
    getItem: (key: string) => harness.localStore.get(key) ?? null,
    removeItem: (key: string) => {
      harness.localStore.delete(key);
    },
    removeItems: async (keys: readonly `local:${string}`[]) => {
      if (harness.control.failRemoveItems) {
        throw new Error('storage unavailable');
      }
      for (const key of keys) {
        harness.localStore.delete(key);
      }
    },
    setItem: (key: string, value: unknown) => {
      harness.localStore.set(key, value);
    },
    snapshot: () =>
      Object.fromEntries(
        [...harness.localStore.entries()].map(([key, value]) => [key.replace(/^local:/, ''), value])
      ),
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

const createWorkflowStorage = (values: Map<string, unknown>) => ({
  getItem: (key: string) => values.get(key) ?? null,
  removeItem: (key: string) => {
    values.delete(key);
  },
  setItem: (key: string, value: unknown) => {
    values.set(key, value);
  },
});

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

describe('clearAccountScopedState', () => {
  beforeEach(() => {
    harness.control.failRemoveItems = false;
    harness.localStore.clear();
  });

  afterEach(() => {
    clearPendingApproval();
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
});
