/* eslint-disable max-lines, no-unsafe-type-assertion, require-await, jest/max-expects, jest/no-hooks, jest/valid-title, promise/avoid-new, vitest/no-hooks, vitest/prefer-expect-type-of, vitest/require-top-level-describe -- test fixture constraints */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createStore, getDefaultStore } from 'jotai';
import { setAccountScope } from '@/src/shared/account-scope';
import type { PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import { DEFAULT_WORKFLOW_SETTINGS, MAX_WORKFLOW_COUNT } from '@/src/shared/agent-workflows';
import type { PendingAgentWorkflowDraft } from '@/src/shared/agent-workflows';
import {
  pendingApprovalAtom,
  pendingLockAtom,
  pendingLifecycleAtom,
  applyApprovalDecision,
  clearPendingApproval,
  decidePendingApproval,
  isStoreFullApprovalOutcome,
  isStoreFullError,
  requestApproval,
  settlePendingApproval,
} from './pending-approval';
import {
  loadPendingWorkflowDraft,
  savePendingWorkflowDraft,
} from '@/src/shared/agent-workflows-storage';

afterEach(() => {
  setAccountScope(null);
});

interface TestStorage {
  values: Map<string, unknown>;
  failRemoveItem: boolean;
  failSetItem: boolean;
  getItem(key: string): unknown;
  setItem(key: string, value: unknown): Promise<void>;
  removeItem(key: string): Promise<void>;
}

const createStorage = ({
  failRemoveItem = false,
  failSetItem = false,
}: {
  failRemoveItem?: boolean;
  failSetItem?: boolean;
} = {}): TestStorage => {
  const values = new Map<string, unknown>();

  return {
    failRemoveItem,
    failSetItem,
    getItem: (key: string) => values.get(key),
    removeItem: async (key: string) => {
      if (failRemoveItem) {
        throw new Error('Storage remove failed.');
      }
      values.delete(key);
    },
    setItem: async (key: string, value: unknown) => {
      if (failSetItem) {
        throw new Error('Storage write failed.');
      }
      values.set(key, value);
    },
    values,
  };
};

/* A getItem that throws for one key, so a settings read failure is testable
   without a conditional inside the test body. */
const failGetItemForKey = (storage: TestStorage, failingKey: string): void => {
  const { values } = storage;

  storage.getItem = (key: string) => {
    if (key === failingKey) {
      throw new Error('Settings read failed.');
    }

    return values.get(key);
  };
};

// Pause only the first settings read; later reads fall through to stored values.
const pauseFirstGetItem = (storage: TestStorage, settingsRead: unknown): void => {
  const getItem = storage.getItem.bind(storage);
  let firstRead = true;

  storage.getItem = (key: string) => {
    if (firstRead) {
      firstRead = false;
      return settingsRead;
    }
    return getItem(key);
  };
};

// Gate removal of one key while allowing other draft cleanup to proceed.
const gateRemoveItemForKey = (
  storage: TestStorage,
  gatedKey: string,
  gate: Promise<void>
): void => {
  const removeItem = storage.removeItem.bind(storage);

  storage.removeItem = async (key: string) => {
    if (key === gatedKey) {
      await gate;
    }
    await removeItem(key);
  };
};

// Gate a write of one key and signal when the gated write has started.
const gateSetItemForKey = (
  storage: TestStorage,
  { gate, gatedKey, onStart }: { gate: Promise<void>; gatedKey: string; onStart: () => void }
): void => {
  const setItem = storage.setItem.bind(storage);

  storage.setItem = async (key: string, value: unknown) => {
    if (key === gatedKey) {
      onStart();
      await gate;
    }
    await setItem(key, value);
  };
};

// Gate the first read of one key and signal when the read has started.
const gateFirstGetItemForKey = (
  storage: TestStorage,
  gatedKey: string,
  gate: Promise<unknown>
): Promise<void> => {
  const getItem = storage.getItem.bind(storage);
  const started = Promise.withResolvers<void>();
  let gated = false;

  storage.getItem = key => {
    if (!gated && key === gatedKey) {
      gated = true;
      started.resolve();
      return gate;
    }
    return getItem(key);
  };

  return started.promise;
};

const memoryDraft = (
  overrides: Partial<PendingAgentMemoryDraft> = {}
): PendingAgentMemoryDraft => ({
  createdAt: 1_700_000_000_000,
  pageTitle: 'Test Page',
  pageUrl: 'https://example.com/page',
  text: 'Some text',
  ...overrides,
});

const workflowDraft = (
  overrides: Partial<PendingAgentWorkflowDraft> = {}
): PendingAgentWorkflowDraft => ({
  createdAt: 1_700_000_000_000,
  description: 'A test workflow',
  name: 'Test Workflow',
  scopeOrigin: 'https://example.com',
  script: 'return { done: true, result: 1 };',
  ...overrides,
});

const abortSignal = (): AbortSignal => {
  const controller = new AbortController();
  return controller.signal;
};

const dangerousMode = { mode: 'dangerous' } as const;

// Workflow settings value that enables auto-approve of workflow changes.
const autoApproveSettings = (): Record<string, unknown> => ({
  ...DEFAULT_WORKFLOW_SETTINGS,
  autoApproveWorkflowChanges: true,
});

// Memory settings value that enables auto-approve of memory saves.
const autoApproveMemorySettings = (): Record<string, unknown> => ({
  autoApproveMemorySaves: true,
});

const clearAtom = (): void => {
  getDefaultStore().set(pendingApprovalAtom, undefined);
  getDefaultStore().set(pendingLockAtom, false);
};

describe(applyApprovalDecision, () => {
  it('reject clears the stored draft and returns rejected', async () => {
    const storage = createStorage();
    const draft = memoryDraft();

    const outcome = await applyApprovalDecision(storage, 'memory', draft, false);
    expect(outcome).toStrictEqual({ status: 'rejected' });
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
  });

  it('reject returns rejected when clearDraft fails', async () => {
    const storage = createStorage({ failRemoveItem: true });
    const draft = memoryDraft();

    const outcome = await applyApprovalDecision(storage, 'memory', draft, false);
    // Must still return rejected, not throw.
    expect(outcome).toStrictEqual({ status: 'rejected' });
  });

  it('approve saves memory once and returns approved with savedId', async () => {
    const storage = createStorage();
    const draft = memoryDraft({ note: 'my note' });

    storage.values.set('local:kiloAgentMemories', []);

    const outcome = await applyApprovalDecision(storage, 'memory', draft, true);
    expect(outcome.status).toBe('approved');
    expect(typeof (outcome as { savedId: string }).savedId).toBe('string');
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories).toHaveLength(1);
    expect(memories[0]?.['note']).toBe('my note');
  });

  it('approve keeps card-edited note', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    const draft = memoryDraft({ note: 'original note' });

    const outcome = await applyApprovalDecision(storage, 'memory', draft, true);
    expect(outcome.status).toBe('approved');

    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories[0]?.['note']).toBe('original note');
  });

  it('approve omits note when explicitly set to undefined', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    // Spread sets note to undefined explicitly, overriding an optional property.
    const draft = {
      ...memoryDraft({ note: 'stale note' }),
      note: undefined,
    } as PendingAgentMemoryDraft;

    const outcome = await applyApprovalDecision(storage, 'memory', draft, true);
    expect(outcome.status).toBe('approved');

    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories[0]).not.toHaveProperty('note');
  });

  it('persist failure (store full) keeps draft and returns failed with reason', async () => {
    const storage = createStorage();

    const fullMemories = Array.from({ length: 200 }, (_unused, index) => ({
      createdAt: index,
      id: `mem-${index}`,
      pageTitle: 'Page',
      pageUrl: 'https://example.com',
      text: 'text',
    }));
    storage.values.set('local:kiloAgentMemories', fullMemories);

    const draft = memoryDraft();
    const outcome = await applyApprovalDecision(storage, 'memory', draft, true);
    expect(outcome).toStrictEqual({
      code: 'store_full',
      reason: 'Memory store is full.',
      status: 'failed',
    });
    expect(isStoreFullApprovalOutcome(outcome)).toBe(true);
    // Draft should remain (card shows full view from live draft).
    // The card's state module handles the full view from memories count.
  });

  it('generic error with store-full prose is not classified as store full', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.setItem = async () => {
      throw new Error('Memory store is full.');
    };

    const outcome = await applyApprovalDecision(storage, 'memory', memoryDraft(), true);
    expect(outcome).toStrictEqual({ reason: 'Memory store is full.', status: 'failed' });
    expect(isStoreFullApprovalOutcome(outcome)).toBe(false);
    expect(isStoreFullError(new Error('Memory store is full.'))).toBe(false);
  });

  it('approve saves workflow with approved hash', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    const draft = workflowDraft({
      description: 'desc',
      name: 'My WF',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 1 };',
    });

    const outcome = await applyApprovalDecision(storage, 'workflow', draft, true);
    expect(outcome.status).toBe('approved');
    expect(typeof (outcome as { savedId: string }).savedId).toBe('string');

    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toHaveLength(1);
    expect(workflows[0]?.['approvedScriptHash']).toBeDefined();
    expect(typeof workflows[0]?.['approvedScriptHash']).toBe('string');
  });

  it('approve updates existing workflow and sets approved hash', async () => {
    const storage = createStorage();
    const existing: Record<string, unknown> = {
      approvedScriptHash: undefined,
      createdAt: 100,
      description: 'old desc',
      id: 'wf-existing',
      name: 'Old',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      updatedAt: 100,
    };
    storage.values.set('local:kiloAgentWorkflows', [existing]);

    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      workflowId: 'wf-existing',
    });

    const outcome = await applyApprovalDecision(storage, 'workflow', draft, true);
    expect(outcome.status).toBe('approved');
    expect((outcome as { savedId: string }).savedId).toBe('wf-existing');

    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows[0]?.['name']).toBe('Updated');
    expect(workflows[0]?.['approvedScriptHash']).toBeDefined();
  });

  it('approve update returns failed when original workflow was deleted', async () => {
    const storage = createStorage();
    // No workflows stored — simulating a deleted workflow.
    storage.values.set('local:kiloAgentWorkflows', []);

    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      workflowId: 'wf-deleted',
    });

    const outcome = await applyApprovalDecision(storage, 'workflow', draft, true);
    expect(outcome).toMatchObject({
      reason: 'Workflow not found.',
      status: 'failed',
    });
  });

  it('approve update clears pathPrefix when draft has empty-string sentinel', async () => {
    const storage = createStorage();
    const existing: Record<string, unknown> = {
      approvedScriptHash: undefined,
      createdAt: 100,
      description: 'old desc',
      id: 'wf-existing',
      name: 'Old',
      pathPrefix: '/old-prefix',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: 'https://example.com/start',
      updatedAt: 100,
    };
    storage.values.set('local:kiloAgentWorkflows', [existing]);

    // Draft with pathPrefix: '' — the empty-string sentinel for "explicitly cleared".
    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      pathPrefix: '',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      startUrl: 'https://example.com/start',
      workflowId: 'wf-existing',
    });

    const outcome = await applyApprovalDecision(storage, 'workflow', draft, true);
    expect(outcome.status).toBe('approved');

    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows[0]).not.toHaveProperty('pathPrefix');
    expect(workflows[0]?.['startUrl']).toBe('https://example.com/start');
  });

  it('approve update clears startUrl when draft has empty-string sentinel', async () => {
    const storage = createStorage();
    const existing: Record<string, unknown> = {
      approvedScriptHash: undefined,
      createdAt: 100,
      description: 'old desc',
      id: 'wf-existing',
      name: 'Old',
      pathPrefix: '/old-prefix',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: 'https://example.com/start',
      updatedAt: 100,
    };
    storage.values.set('local:kiloAgentWorkflows', [existing]);

    // Draft with startUrl: '' — the sentinel for "explicitly cleared".
    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      pathPrefix: '/old-prefix',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      startUrl: '',
      workflowId: 'wf-existing',
    });

    const outcome = await applyApprovalDecision(storage, 'workflow', draft, true);
    expect(outcome.status).toBe('approved');

    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows[0]).not.toHaveProperty('startUrl');
    expect(workflows[0]?.['pathPrefix']).toBe('/old-prefix');
  });

  it('save-and-reload preserves empty-string clear sentinel', async () => {
    const storage = createStorage();
    const existing: Record<string, unknown> = {
      approvedScriptHash: undefined,
      createdAt: 100,
      description: 'old desc',
      id: 'wf-existing',
      name: 'Old',
      pathPrefix: '/old-prefix',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: 'https://example.com/start',
      updatedAt: 100,
    };
    storage.values.set('local:kiloAgentWorkflows', [existing]);

    // Save a pending draft that clears both pathPrefix and startUrl.
    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      pathPrefix: '',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      startUrl: '',
      workflowId: 'wf-existing',
    });
    await savePendingWorkflowDraft(storage, draft);

    // Reload — simulates panel close / reopen.
    const reloaded = await loadPendingWorkflowDraft(storage);
    expect(reloaded).toBeDefined();
    // Empty string must survive the round-trip without becoming null.
    expect(reloaded?.pathPrefix).toBe('');
    expect(reloaded?.startUrl).toBe('');
  });

  it('keeps an approval decision off the next account stores when the account switches during hashing', async () => {
    const storage = createStorage();
    const digestStarted = Promise.withResolvers<void>();
    const digestGate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const digestSpy = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementation(async (algorithm, data) => {
        digestStarted.resolve();
        await digestGate.promise;
        return digest(algorithm, data);
      });
    const storedWorkflow = {
      approvedScriptHash: 'hash-b',
      createdAt: 100,
      description: 'Account B workflow',
      id: 'wf-b',
      name: 'Account B',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      updatedAt: 100,
    };
    const storedDraft = workflowDraft({ name: 'Account B draft' });

    try {
      storage.values.set('local:kiloAgentWorkflows:account-b', [storedWorkflow]);
      storage.values.set('local:kiloPendingWorkflowSave:account-b', storedDraft);

      setAccountScope('account-a');
      const decision = applyApprovalDecision(storage, 'workflow', workflowDraft(), true);
      await digestStarted.promise;
      setAccountScope('account-b');
      digestGate.resolve();
      await expect(decision).resolves.toStrictEqual({ status: 'aborted' });
    } finally {
      digestSpy.mockRestore();
    }

    expect(storage.values.get('local:kiloAgentWorkflows:account-b')).toStrictEqual([
      storedWorkflow,
    ]);
    expect(storage.values.get('local:kiloPendingWorkflowSave:account-b')).toStrictEqual(
      storedDraft
    );
    expect(storage.values.has('local:kiloAgentWorkflows:account-a')).toBe(false);
    expect(storage.values.has('local:kiloPendingWorkflowSave:account-a')).toBe(false);
  });

  it('keeps a memory approval decision off the next account stores when the account switches mid-write', async () => {
    const storage = createStorage();
    const readGate = Promise.withResolvers<unknown>();
    const readStarted = gateFirstGetItemForKey(
      storage,
      'local:kiloAgentMemories:account-a',
      readGate.promise
    );
    const storedMemoryB = {
      createdAt: 100,
      id: 'mem-b',
      pageTitle: 'Account B page',
      pageUrl: 'https://example.com/b',
      text: 'Account B memory',
    };
    const storedDraftB = memoryDraft({ text: 'Account B draft' });
    storage.values.set('local:kiloAgentMemories:account-b', [storedMemoryB]);
    storage.values.set('local:kiloPendingAgentMemoryDraft:account-b', storedDraftB);

    setAccountScope('account-a');
    const decision = applyApprovalDecision(storage, 'memory', memoryDraft(), true);
    await readStarted;
    setAccountScope('account-b');
    readGate.resolve([]);
    await expect(decision).resolves.toStrictEqual({ status: 'aborted' });

    expect(storage.values.get('local:kiloAgentMemories:account-b')).toStrictEqual([storedMemoryB]);
    expect(storage.values.get('local:kiloPendingAgentMemoryDraft:account-b')).toStrictEqual(
      storedDraftB
    );
    expect(storage.values.has('local:kiloAgentMemories:account-a')).toBe(false);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft:account-a')).toBe(false);
  });

  it('clears only the rejecting account’s memory draft', async () => {
    const storage = createStorage();
    const draftA = memoryDraft({ text: 'Account A draft' });
    const draftB = memoryDraft({ text: 'Account B draft' });
    storage.values.set('local:kiloPendingAgentMemoryDraft:account-a', draftA);
    storage.values.set('local:kiloPendingAgentMemoryDraft:account-b', draftB);

    setAccountScope('account-a');
    await expect(
      applyApprovalDecision(storage, 'memory', memoryDraft(), false)
    ).resolves.toStrictEqual({ status: 'rejected' });

    expect(storage.values.has('local:kiloPendingAgentMemoryDraft:account-a')).toBe(false);
    expect(storage.values.get('local:kiloPendingAgentMemoryDraft:account-b')).toStrictEqual(draftB);
  });

  it('persists a memory approval draft under the current account key', async () => {
    const storage = createStorage();
    const controller = new AbortController();
    setAccountScope('account-a');

    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    await vi.waitUntil(() => storage.values.has('local:kiloPendingAgentMemoryDraft:account-a'));
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);

    controller.abort();
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft:account-a')).toBe(false);
  });

  it('reloaded clear-intent draft clears stored fields on approve', async () => {
    const storage = createStorage();
    const existing: Record<string, unknown> = {
      approvedScriptHash: undefined,
      createdAt: 100,
      description: 'old desc',
      id: 'wf-existing',
      name: 'Old',
      pathPrefix: '/old-prefix',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: 'https://example.com/start',
      updatedAt: 100,
    };
    storage.values.set('local:kiloAgentWorkflows', [existing]);

    const draft = workflowDraft({
      description: 'new desc',
      name: 'Updated',
      pathPrefix: '',
      scopeOrigin: 'https://example.com',
      script: 'return { done: true, result: 2 };',
      startUrl: '',
      workflowId: 'wf-existing',
    });
    await savePendingWorkflowDraft(storage, draft);

    const reloaded = await loadPendingWorkflowDraft(storage);
    const outcome = await applyApprovalDecision(storage, 'workflow', reloaded!, true);
    expect(outcome.status).toBe('approved');

    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows[0]?.['pathPrefix']).toBeUndefined();
    expect(workflows[0]?.['startUrl']).toBeUndefined();
    // Draft must be cleared after approval.
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
  });

  it('memory store-full failed outcome is distinct from generic failed', async () => {
    const storage = createStorage();

    // Pre-fill to max so applyApprovalDecision detects store-full.
    const fullMemories = Array.from({ length: 200 }, (_unused, index) => ({
      createdAt: index,
      id: `mem-${index}`,
      pageTitle: 'Page',
      pageUrl: 'https://example.com',
      text: 'text',
    }));
    storage.values.set('local:kiloAgentMemories', fullMemories);

    const draft = memoryDraft();
    const storeFull = await applyApprovalDecision(storage, 'memory', draft, true);

    // Store-full has distinct reason.
    expect(storeFull).toStrictEqual({
      code: 'store_full',
      reason: 'Memory store is full.',
      status: 'failed',
    });

    // Verify a non-full generic failure has a different reason.
    const badStorage = createStorage({ failSetItem: true });
    const draft2 = memoryDraft();
    const genFail = await applyApprovalDecision(badStorage, 'memory', draft2, true);
    expect(genFail.status).toBe('failed');
    expect(genFail).not.toStrictEqual(storeFull);
  });
});

describe(requestApproval, () => {
  beforeEach(() => {
    clearAtom();
  });

  afterEach(() => {
    clearAtom();
  });

  it('persists draft and sets atom entry', async () => {
    const storage = createStorage();
    const draft = memoryDraft();

    // Start approval but don't await — requestApproval persists before returning the inner Promise.
    const promise = requestApproval(storage, 'memory', draft, abortSignal());

    // The test storage's setItem is async, so the await persistDraft yields to microtasks.
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    // Atom should be set.
    const atomStore = getDefaultStore();
    const entry = atomStore.get(pendingApprovalAtom);
    expect(entry).toBeDefined();
    expect(entry?.kind).toBe('memory');

    // Settle it.
    entry?.settle({ autoApproved: false, savedId: 'mem-test', status: 'approved' });

    const outcome = await promise;
    expect(outcome).toStrictEqual({ autoApproved: false, savedId: 'mem-test', status: 'approved' });
    // Atom should be cleared.
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('settle is first-wins: abort then click returns aborted', async () => {
    const controller = new AbortController();
    const promise = requestApproval(createStorage(), 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry).toBeDefined();
    controller.abort();
    entry?.settle({ autoApproved: false, savedId: 'late', status: 'approved' });
    await expect(promise).resolves.toStrictEqual({ status: 'aborted' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('abort clears and settles aborted', async () => {
    const storage = createStorage();
    const draft = memoryDraft();
    const controller = new AbortController();

    const promise = requestApproval(storage, 'memory', draft, controller.signal);
    controller.abort();

    const outcome = await promise;
    expect(outcome).toStrictEqual({ status: 'aborted' });
  });

  it('abort swallows draft cleanup rejection and still settles aborted', async () => {
    const storage = createStorage({ failRemoveItem: true });
    const draft = memoryDraft();
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const promise = requestApproval(storage, 'memory', draft, controller.signal);
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      controller.abort();

      const outcome = await promise;
      expect(outcome).toStrictEqual({ status: 'aborted' });
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandled).toStrictEqual([]);
      expect(getDefaultStore().get(pendingApprovalAtom)).toBeUndefined();
      expect(getDefaultStore().get(pendingLockAtom)).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('single-flight rejects second concurrent request', async () => {
    const storage = createStorage();
    const draft1 = memoryDraft({ text: 'first' });
    const draft2 = memoryDraft({ text: 'second' });

    // Start first approval (don't await).
    void requestApproval(storage, 'memory', draft1, abortSignal());

    // Second should fail immediately.
    const outcome2 = await requestApproval(storage, 'memory', draft2, abortSignal());
    expect(outcome2).toStrictEqual({
      reason: 'Another approval is already pending.',
      status: 'failed',
    });
  });

  it('reload path: applyApprovalDecision works without atom entry', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    const draft = memoryDraft();

    // Direct call — no atom entry exists.
    const outcome = await applyApprovalDecision(storage, 'memory', draft, true);
    expect(outcome.status).toBe('approved');
  });

  it('settle clears atom entry after approve', async () => {
    const storage = createStorage();
    const draft = memoryDraft();

    const promise = requestApproval(storage, 'memory', draft, abortSignal());

    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();

    atomStore
      .get(pendingApprovalAtom)
      ?.settle({ autoApproved: false, savedId: 'id', status: 'approved' });
    await promise;

    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('settle clears atom entry after reject', async () => {
    const storage = createStorage();
    const draft = memoryDraft();

    const promise = requestApproval(storage, 'memory', draft, abortSignal());

    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    atomStore.get(pendingApprovalAtom)?.settle({ status: 'rejected' });
    await promise;

    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('settle clears atom entry after failed', async () => {
    const storage = createStorage();
    const draft = memoryDraft();

    const promise = requestApproval(storage, 'memory', draft, abortSignal());

    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    atomStore.get(pendingApprovalAtom)?.settle({ reason: 'error', status: 'failed' });
    await promise;

    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('persist failure returns failed and never sets the atom', async () => {
    const storage = createStorage({ failSetItem: true });
    const draft = memoryDraft();

    const outcome = await requestApproval(storage, 'memory', draft, abortSignal());
    expect(outcome.status).toBe('failed');
    expect(outcome).toMatchObject({ reason: 'Storage write failed.' });

    // Atom must NOT be set.
    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('second approval succeeds after first settles', async () => {
    const storage = createStorage();
    const draft1 = memoryDraft({ text: 'first' });

    // First approval.
    const promise1 = requestApproval(storage, 'memory', draft1, abortSignal());

    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    const entry1 = atomStore.get(pendingApprovalAtom);
    expect(entry1).toBeDefined();

    // Settle first and verify lock release.
    entry1?.settle({ status: 'rejected' });
    const outcome1 = await promise1;
    expect(outcome1.status).toBe('rejected');
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('lock released after settle allows new approval', async () => {
    const storage = createStorage();
    const draft1 = memoryDraft({ text: 'first' });
    const draft2 = memoryDraft({ text: 'second' });

    const promise1 = requestApproval(storage, 'memory', draft1, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    atomStore.get(pendingApprovalAtom)?.settle({ status: 'rejected' });
    await promise1;

    // Second approval must succeed.
    const promise2 = requestApproval(storage, 'memory', draft2, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const entry2 = atomStore.get(pendingApprovalAtom);
    expect(entry2).toBeDefined();
    entry2?.settle({ autoApproved: false, savedId: 'mem-2', status: 'approved' });

    const outcome2 = await promise2;
    expect(outcome2.status).toBe('approved');
  });

  it('second settlement promise resolves with second outcome after first rejected', async () => {
    const storage = createStorage();
    const draft1 = memoryDraft({ text: 'first' });

    // First proposal.
    const promise1 = requestApproval(storage, 'memory', draft1, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    const entry1 = atomStore.get(pendingApprovalAtom);
    expect(entry1?.kind).toBe('memory');

    // Reject first.
    entry1?.settle({ status: 'rejected' });
    const outcome1 = await promise1;
    expect(outcome1).toStrictEqual({ status: 'rejected' });

    // Lock and atom must be released.
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });

    // Second proposal with new draft.
    const draft2 = memoryDraft({ createdAt: 1_700_000_000_001, text: 'second' });
    const promise2 = requestApproval(storage, 'memory', draft2, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const entry2 = atomStore.get(pendingApprovalAtom)!;
    // Verify it's a new draft kind and text, not the old one.
    expect({
      kind: entry2.kind,
      text: (entry2.draft as PendingAgentMemoryDraft).text,
    }).toStrictEqual({ kind: 'memory', text: 'second' });

    // Settle second with approved outcome.
    entry2?.settle({ autoApproved: false, savedId: 'mem-second', status: 'approved' });
    const outcome2 = await promise2;
    expect(outcome2).toStrictEqual({
      autoApproved: false,
      savedId: 'mem-second',
      status: 'approved',
    });
  });

  it('second settlement promise resolves after first failed', async () => {
    const storage = createStorage();
    const draft1 = memoryDraft({ text: 'first' });

    // First proposal.
    const promise1 = requestApproval(storage, 'memory', draft1, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    // Settle first with a generic failure.
    atomStore.get(pendingApprovalAtom)?.settle({ reason: 'quota exceeded', status: 'failed' });
    const outcome1 = await promise1;
    expect(outcome1).toStrictEqual({ reason: 'quota exceeded', status: 'failed' });

    // Second proposal must succeed.
    const draft2 = memoryDraft({ createdAt: 1_700_000_000_001, text: 'second' });
    const promise2 = requestApproval(storage, 'memory', draft2, abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const entry2 = atomStore.get(pendingApprovalAtom);
    expect(entry2).toBeDefined();
    entry2?.settle({ autoApproved: false, savedId: 'mem-2', status: 'approved' });

    const outcome2 = await promise2;
    expect(outcome2).toStrictEqual({ autoApproved: false, savedId: 'mem-2', status: 'approved' });
  });

  it('auto-approve workflow save persists approved hash without card or draft', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());
    const draft = workflowDraft();

    const outcome = await requestApproval(storage, 'workflow', draft, abortSignal(), dangerousMode);
    expect(outcome).toMatchObject({ autoApproved: true, status: 'approved' });

    // The stored workflow id matches the approved outcome's savedId.
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows[0]?.['id']).toBe((outcome as { savedId: string }).savedId);
    expect(workflows[0]?.['approvedScriptHash']).toBeDefined();
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);

    // No card and the lock released.
    const atomStore = getDefaultStore();
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });
  });

  it('auto-approve returns aborted when the signal is already aborted and releases the lock', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());
    const controller = new AbortController();
    controller.abort();

    const outcome = await requestApproval(
      storage,
      'workflow',
      workflowDraft(),
      controller.signal,
      dangerousMode
    );
    expect(outcome).toStrictEqual({ status: 'aborted' });

    // No save happened, no draft, no card, lock released.
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toStrictEqual([]);
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('auto-approve returns failed with store-full reason and releases the lock', async () => {
    const storage = createStorage();
    const fullWorkflows = Array.from({ length: MAX_WORKFLOW_COUNT }, (_unused, index) => ({
      approvedScriptHash: `hash-${index}`,
      createdAt: index,
      description: 'desc',
      id: `wf-${index}`,
      name: `WF ${index}`,
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      updatedAt: index,
    }));
    storage.values.set('local:kiloAgentWorkflows', fullWorkflows);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());

    const outcome = await requestApproval(
      storage,
      'workflow',
      workflowDraft(),
      abortSignal(),
      dangerousMode
    );
    expect(outcome).toStrictEqual({
      code: 'store_full',
      reason: 'Workflow store is full.',
      status: 'failed',
    });

    // No card was set and the lock released for a retry.
    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('falls back to the approval card when the auto-approve settings cannot be read', async () => {
    const storage = createStorage();
    // Any storage read fails, which surfaces at the settings read (the first storage call).
    storage.getItem = () => {
      throw new Error('Settings read failed.');
    };

    const promise = requestApproval(
      storage,
      'workflow',
      workflowDraft(),
      abortSignal(),
      dangerousMode
    );

    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    // The card shows despite the failed settings read: draft persisted, atom set.
    const atomStore = getDefaultStore();
    expect({
      draft: storage.values.has('local:kiloPendingWorkflowSave'),
      kind: atomStore.get(pendingApprovalAtom)?.kind,
    }).toStrictEqual({ draft: true, kind: 'workflow' });

    // Auto-approve did not run: no workflow was saved.
    expect(storage.values.has('local:kiloAgentWorkflows')).toBe(false);

    // A card approval settles approved with autoApproved false and releases the lock.
    atomStore.get(pendingApprovalAtom)?.settle({
      autoApproved: false,
      savedId: 'wf-card',
      status: 'approved',
    });
    const outcome = await promise;
    expect(outcome).toStrictEqual({
      autoApproved: false,
      savedId: 'wf-card',
      status: 'approved',
    });
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });
  });

  it('abort during the settings read releases the lock when the load resolves', async () => {
    const storage = createStorage();
    const controller = new AbortController();

    // Pause the settings read so the abort lands mid-flight.
    // The settings read is the first and only storage call before the abort check.
    const { promise: settingsRead, resolve: resolveSettings } = Promise.withResolvers<unknown>();
    storage.getItem = () => settingsRead;

    const approval = requestApproval(
      storage,
      'workflow',
      workflowDraft(),
      controller.signal,
      dangerousMode
    );

    // Abort while the settings read is still pending, then let the load resolve.
    controller.abort();
    resolveSettings(autoApproveSettings());

    const outcome = await approval;
    expect(outcome).toStrictEqual({ status: 'aborted' });

    // The auto-approve save never ran, no draft was persisted, no card, and the lock released.
    expect({
      draft: storage.values.has('local:kiloPendingWorkflowSave'),
      workflows: storage.values.has('local:kiloAgentWorkflows'),
    }).toStrictEqual({ draft: false, workflows: false });
    expect({
      atom: getDefaultStore().get(pendingApprovalAtom),
      lock: getDefaultStore().get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });
  });

  it('a card request succeeds after a settings read that also failed to persist', async () => {
    // The first request fails at the settings read and at the draft persist.
    // It returns failed and releases the lock. The next request must still work.
    const failingStorage = createStorage({ failSetItem: true });
    failingStorage.getItem = () => {
      throw new Error('Settings read failed.');
    };
    const first = await requestApproval(
      failingStorage,
      'workflow',
      workflowDraft(),
      abortSignal(),
      dangerousMode
    );
    expect(first).toStrictEqual({ reason: 'Storage write failed.', status: 'failed' });

    const atomStore = getDefaultStore();
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });

    // A new request with auto-approve off shows the card and persists the draft.
    const storage = createStorage();
    storage.values.set('local:kiloWorkflowSettings', {
      ...DEFAULT_WORKFLOW_SETTINGS,
      autoApproveWorkflowChanges: false,
    });
    storage.values.set('local:kiloAgentWorkflows', []);

    const promise = requestApproval(storage, 'workflow', workflowDraft(), abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    expect({
      draft: storage.values.has('local:kiloPendingWorkflowSave'),
      kind: atomStore.get(pendingApprovalAtom)?.kind,
    }).toStrictEqual({ draft: true, kind: 'workflow' });

    // Settle the card and clean up: no card and the lock released.
    atomStore.get(pendingApprovalAtom)?.settle({
      autoApproved: false,
      savedId: 'wf-retry',
      status: 'approved',
    });
    const outcome = await promise;
    expect(outcome).toStrictEqual({ autoApproved: false, savedId: 'wf-retry', status: 'approved' });
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });
  });

  it('auto-approve returns failed when hashing the script fails and releases the lock', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('hash failed'));

    try {
      const outcome = await requestApproval(
        storage,
        'workflow',
        workflowDraft(),
        abortSignal(),
        dangerousMode
      );
      expect(outcome).toStrictEqual({ reason: 'hash failed', status: 'failed' });
    } finally {
      digestSpy.mockRestore();
    }

    // Nothing was saved, no card, and the lock released.
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toStrictEqual([]);
    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('auto-approve returns failed for a kind mismatch and releases the lock', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());

    // A memory draft cannot be saved as a workflow kind.
    const outcome = await requestApproval(
      storage,
      'workflow',
      memoryDraft(),
      abortSignal(),
      dangerousMode
    );
    expect(outcome).toStrictEqual({
      reason: 'Approval draft does not match its kind.',
      status: 'failed',
    });

    // Nothing was saved, no card, and the lock released.
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toStrictEqual([]);
    const atomStore = getDefaultStore();
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('auto-approve clears a stale pending draft after saving', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());
    // A stale draft left behind by an earlier interrupted card flow.
    await savePendingWorkflowDraft(storage, workflowDraft({ name: 'stale' }));

    const outcome = await requestApproval(
      storage,
      'workflow',
      workflowDraft({ name: 'new' }),
      abortSignal(),
      dangerousMode
    );
    expect(outcome).toMatchObject({ autoApproved: true, status: 'approved' });

    // The stale draft is gone and only the new workflow was saved.
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toHaveLength(1);
    expect(workflows[0]?.['name']).toBe('new');
  });

  it('workflow save with auto-approve off still shows the card and returns autoApproved false', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', {
      ...DEFAULT_WORKFLOW_SETTINGS,
      autoApproveWorkflowChanges: false,
    });

    const promise = requestApproval(storage, 'workflow', workflowDraft(), abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    // The card entry exists and the draft is persisted for it.
    const atomStore = getDefaultStore();
    const entry = atomStore.get(pendingApprovalAtom);
    expect(entry?.kind).toBe('workflow');
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(true);
    // The workflow was NOT auto-saved.
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toStrictEqual([]);

    // Card approval returns autoApproved false.
    entry?.settle({ autoApproved: false, savedId: 'wf-card', status: 'approved' });
    const outcome = await promise;
    expect(outcome).toStrictEqual({
      autoApproved: false,
      savedId: 'wf-card',
      status: 'approved',
    });
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('memory save always shows the card even when workflow auto-approve is enabled', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());

    const promise = requestApproval(storage, 'memory', memoryDraft(), abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    // The card entry exists and the draft is persisted for it.
    const atomStore = getDefaultStore();
    const entry = atomStore.get(pendingApprovalAtom);
    expect(entry?.kind).toBe('memory');
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(true);
    // The memory was NOT auto-saved.
    const memories = storage.values.get('local:kiloAgentMemories') as unknown[];
    expect(memories).toStrictEqual([]);

    entry?.settle({ autoApproved: false, savedId: 'mem-card', status: 'approved' });
    const outcome = await promise;
    expect(outcome).toStrictEqual({
      autoApproved: false,
      savedId: 'mem-card',
      status: 'approved',
    });
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });

  it('auto-approve memory save stores the memory without a card or draft', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.values.set('local:kiloMemorySettings', autoApproveMemorySettings());

    const outcome = await requestApproval(
      storage,
      'memory',
      memoryDraft(),
      abortSignal(),
      dangerousMode
    );
    expect(outcome).toMatchObject({ autoApproved: true, status: 'approved' });

    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories[0]?.['id']).toBe((outcome as { savedId: string }).savedId);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);

    // No card and the lock released.
    const atomStore = getDefaultStore();
    expect({
      atom: atomStore.get(pendingApprovalAtom),
      lock: atomStore.get(pendingLockAtom),
    }).toStrictEqual({ atom: undefined, lock: false });
  });

  it('safe mode workflow save requires the card even when auto-approve is enabled', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    storage.values.set('local:kiloWorkflowSettings', autoApproveSettings());
    const getItem = vi.spyOn(storage, 'getItem');

    const approval = requestApproval(storage, 'workflow', workflowDraft(), abortSignal(), {
      mode: 'safe',
    });
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));

    expect(entry?.kind).toBe('workflow');
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(true);
    expect(storage.values.get('local:kiloAgentWorkflows')).toStrictEqual([]);
    expect(getItem).not.toHaveBeenCalledWith('local:kiloWorkflowSettings');

    const outcome = await decidePendingApproval(atomStore, storage, 'workflow', entry.draft, true);
    expect(outcome).toMatchObject({ autoApproved: false, status: 'approved' });
    await expect(approval).resolves.toStrictEqual(outcome);
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
    const workflows = storage.values.get('local:kiloAgentWorkflows') as Record<string, unknown>[];
    expect(workflows).toHaveLength(1);
  });

  it('safe mode memory save requires the card even when auto-approve is enabled', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.values.set('local:kiloMemorySettings', autoApproveMemorySettings());
    const getItem = vi.spyOn(storage, 'getItem');

    const approval = requestApproval(storage, 'memory', memoryDraft(), abortSignal(), {
      mode: 'safe',
    });
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));

    expect(entry?.kind).toBe('memory');
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(true);
    expect(storage.values.get('local:kiloAgentMemories')).toStrictEqual([]);
    expect(getItem).not.toHaveBeenCalledWith('local:kiloMemorySettings');

    const outcome = await decidePendingApproval(atomStore, storage, 'memory', entry.draft, true);
    expect(outcome).toMatchObject({ autoApproved: false, status: 'approved' });
    await expect(approval).resolves.toStrictEqual(outcome);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories).toHaveLength(1);
  });

  it('card decisions keep the request-time workflow scope after an account switch', async () => {
    const storage = createStorage();
    const controller = new AbortController();
    setAccountScope('account-a');
    const approval = requestApproval(storage, 'workflow', workflowDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry?.kind).toBe('workflow');
    expect(storage.values.has('local:kiloPendingWorkflowSave:account-a')).toBe(true);

    const storedWorkflowB = {
      approvedScriptHash: 'hash-b',
      createdAt: 100,
      description: 'Account B workflow',
      id: 'wf-b',
      name: 'Account B',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      updatedAt: 100,
    };
    const storedDraftB = workflowDraft({ name: 'Account B draft' });
    storage.values.set('local:kiloAgentWorkflows:account-b', [storedWorkflowB]);
    storage.values.set('local:kiloPendingWorkflowSave:account-b', storedDraftB);
    setAccountScope('account-b');

    const outcome = await decidePendingApproval(atomStore, storage, 'workflow', entry.draft, true);
    expect(outcome).toStrictEqual({ status: 'aborted' });
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(storage.values.get('local:kiloAgentWorkflows:account-b')).toStrictEqual([
      storedWorkflowB,
    ]);
    expect(storage.values.get('local:kiloPendingWorkflowSave:account-b')).toStrictEqual(
      storedDraftB
    );
    expect(storage.values.has('local:kiloAgentWorkflows:account-a')).toBe(false);
  });

  it('card decisions keep the request-time memory scope after an account switch', async () => {
    const storage = createStorage();
    const controller = new AbortController();
    setAccountScope('account-a');
    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry?.kind).toBe('memory');
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft:account-a')).toBe(true);

    const storedMemoryB = {
      createdAt: 100,
      id: 'mem-b',
      pageTitle: 'Account B page',
      pageUrl: 'https://example.com/b',
      text: 'Account B memory',
    };
    const storedDraftB = memoryDraft({ text: 'Account B draft' });
    storage.values.set('local:kiloAgentMemories:account-b', [storedMemoryB]);
    storage.values.set('local:kiloPendingAgentMemoryDraft:account-b', storedDraftB);
    setAccountScope('account-b');

    const outcome = await decidePendingApproval(atomStore, storage, 'memory', entry.draft, true);
    expect(outcome).toStrictEqual({ status: 'aborted' });
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(storage.values.get('local:kiloAgentMemories:account-b')).toStrictEqual([storedMemoryB]);
    expect(storage.values.get('local:kiloPendingAgentMemoryDraft:account-b')).toStrictEqual(
      storedDraftB
    );
    expect(storage.values.has('local:kiloAgentMemories:account-a')).toBe(false);
  });

  it('aborts when the account switches while persisting a workflow draft', async () => {
    const storage = createStorage();
    const writeGate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    setAccountScope('account-a');
    gateSetItemForKey(storage, {
      gate: writeGate.promise,
      gatedKey: 'local:kiloPendingWorkflowSave:account-a',
      onStart: () => {
        writeStarted.resolve();
      },
    });

    const approval = requestApproval(storage, 'workflow', workflowDraft(), abortSignal());
    await writeStarted.promise;
    setAccountScope('account-b');
    writeGate.resolve();

    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(storage.values.has('local:kiloPendingWorkflowSave:account-b')).toBe(false);
    expect(getDefaultStore().get(pendingApprovalAtom)).toBeUndefined();
  });

  it('omitted mode requires the card even when auto-approve is enabled', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.values.set('local:kiloMemorySettings', autoApproveMemorySettings());

    const promise = requestApproval(storage, 'memory', memoryDraft(), abortSignal());
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));

    expect(entry?.kind).toBe('memory');
    expect(storage.values.get('local:kiloAgentMemories')).toStrictEqual([]);
    entry?.settle({ autoApproved: false, savedId: 'mem-card', status: 'approved' });
    await expect(promise).resolves.toStrictEqual({
      autoApproved: false,
      savedId: 'mem-card',
      status: 'approved',
    });
  });

  it('shows the memory card when auto-approve of memory saves is off', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    storage.values.set('local:kiloMemorySettings', { autoApproveMemorySaves: false });

    const promise = requestApproval(storage, 'memory', memoryDraft(), abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    expect({
      draft: storage.values.has('local:kiloPendingAgentMemoryDraft'),
      kind: atomStore.get(pendingApprovalAtom)?.kind,
      memories: storage.values.get('local:kiloAgentMemories'),
    }).toStrictEqual({ draft: true, kind: 'memory', memories: [] });

    atomStore.get(pendingApprovalAtom)?.settle({
      autoApproved: false,
      savedId: 'mem-off',
      status: 'approved',
    });
    await promise;
  });

  it('falls back to the memory card when the memory settings cannot be read', async () => {
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    failGetItemForKey(storage, 'local:kiloMemorySettings');

    const promise = requestApproval(storage, 'memory', memoryDraft(), abortSignal());
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });

    const atomStore = getDefaultStore();
    expect({
      kind: atomStore.get(pendingApprovalAtom)?.kind,
      memories: storage.values.get('local:kiloAgentMemories'),
    }).toStrictEqual({ kind: 'memory', memories: [] });

    atomStore.get(pendingApprovalAtom)?.settle({
      autoApproved: false,
      savedId: 'mem-fallback',
      status: 'approved',
    });
    await promise;
  });
});

describe(settlePendingApproval, () => {
  beforeEach(() => {
    clearAtom();
  });

  afterEach(() => {
    clearAtom();
  });

  it('clears the atom before settling and ignores repeated calls', () => {
    const atomStore = createStore();
    const outcome = { status: 'rejected' } as const;
    const seenAtomInsideSettle: unknown[] = [];
    const settle = vi.fn(() => {
      seenAtomInsideSettle.push(atomStore.get(pendingApprovalAtom));
    });

    atomStore.set(pendingApprovalAtom, {
      draft: memoryDraft(),
      kind: 'memory',
      settle,
    });

    settlePendingApproval(atomStore, 'memory', outcome);

    expect(seenAtomInsideSettle).toStrictEqual([undefined]);
    // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(outcome);

    settlePendingApproval(atomStore, 'memory', outcome);

    // eslint-disable-next-line vitest/prefer-called-once, vitest/prefer-called-times -- conflicting rules
    expect(settle).toHaveBeenCalledTimes(1);
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('leaves an entry of the other kind untouched', () => {
    const atomStore = createStore();
    const workflowEntry = {
      draft: workflowDraft(),
      kind: 'workflow' as const,
      settle: vi.fn(),
    };

    atomStore.set(pendingApprovalAtom, workflowEntry);

    settlePendingApproval(atomStore, 'memory', { status: 'rejected' });

    expect(workflowEntry.settle).not.toHaveBeenCalled();
    expect(atomStore.get(pendingApprovalAtom)).toBe(workflowEntry);
  });

  it('is a no-op when no entry is pending', () => {
    const atomStore = createStore();

    settlePendingApproval(atomStore, 'memory', { status: 'rejected' });

    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });
});

describe('pending approval lifecycle', () => {
  beforeEach(() => {
    clearAtom();
  });

  afterEach(() => {
    clearAtom();
  });

  it('derives the approval entry and lock from the canonical lifecycle atom', () => {
    const atomStore = createStore();
    const entry = { draft: memoryDraft(), kind: 'memory' as const, settle: vi.fn() };

    atomStore.set(pendingApprovalAtom, entry);
    expect(atomStore.get(pendingApprovalAtom)).toBe(entry);
    expect(atomStore.get(pendingLockAtom)).toBe(true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ entry, phase: 'pending' });

    atomStore.set(pendingApprovalAtom, undefined);
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);

    atomStore.set(pendingLockAtom, true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();

    atomStore.set(pendingLockAtom, false);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
  });

  it('keeps lifecycle settling while decidePendingApproval awaits draft cleanup', async () => {
    const gate = Promise.withResolvers<void>();
    let removeCalls = 0;
    const storage = createStorage();
    storage.removeItem = async (key: string) => {
      removeCalls += 1;
      await gate.promise;
      storage.values.delete(key);
    };

    const controller = new AbortController();
    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry).toBeDefined();

    const decision = decidePendingApproval(atomStore, storage, 'memory', memoryDraft(), false);

    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();
    expect(atomStore.get(pendingLockAtom)).toBe(true);

    let concurrentResolved = false;
    const concurrent = (async () => {
      const outcome = await decidePendingApproval(
        atomStore,
        storage,
        'memory',
        memoryDraft(),
        true
      );
      concurrentResolved = true;
      return outcome;
    })();
    await Promise.resolve();
    expect(concurrentResolved).toBe(false);
    expect(removeCalls).toBe(1);

    gate.resolve();
    await expect(concurrent).resolves.toStrictEqual({ status: 'aborted' });
    await expect(decision).resolves.toStrictEqual({ status: 'rejected' });
    await expect(approval).resolves.toStrictEqual({ status: 'rejected' });
    expect(removeCalls).toBe(1);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
  });

  it('abort claims settling and blocks a concurrent approve until cleanup completes', async () => {
    const gate = Promise.withResolvers<void>();
    const storage = createStorage();
    storage.removeItem = async (key: string) => {
      await gate.promise;
      storage.values.delete(key);
    };

    const controller = new AbortController();
    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry).toBeDefined();

    controller.abort();

    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();
    expect(atomStore.get(pendingLockAtom)).toBe(true);

    let concurrentResolved = false;
    const concurrent = (async () => {
      const outcome = await decidePendingApproval(
        atomStore,
        storage,
        'memory',
        memoryDraft(),
        true
      );
      concurrentResolved = true;
      return outcome;
    })();
    await Promise.resolve();
    expect(concurrentResolved).toBe(false);
    expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();

    gate.resolve();
    await expect(concurrent).resolves.toStrictEqual({ status: 'aborted' });
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
  });

  it('decidePendingApproval claiming settling first ignores a concurrent abort', async () => {
    const gate = Promise.withResolvers<void>();
    const storage = createStorage();
    const setItem = storage.setItem.bind(storage);

    const controller = new AbortController();
    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry).toBeDefined();

    storage.setItem = async (key: string, value: unknown) => {
      await gate.promise;
      await setItem(key, value);
    };

    const decision = decidePendingApproval(atomStore, storage, 'memory', memoryDraft(), true);
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');

    controller.abort();
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');

    gate.resolve();
    const outcome = await decision;
    expect(outcome.status).toBe('approved');
    await expect(approval).resolves.toMatchObject({ status: 'approved' });
    await expect(approval).resolves.toMatchObject({ autoApproved: false });
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    const memories = storage.values.get('local:kiloAgentMemories') as Record<string, unknown>[];
    expect(memories).toHaveLength(1);
  });

  it('abort during a non-auto-approve settings read does not persist the draft', async () => {
    const storage = createStorage();
    const controller = new AbortController();
    const { promise: settingsRead, resolve: resolveSettings } = Promise.withResolvers<unknown>();
    pauseFirstGetItem(storage, settingsRead);

    const approval = requestApproval(
      storage,
      'workflow',
      workflowDraft(),
      controller.signal,
      dangerousMode
    );
    controller.abort();
    resolveSettings({ ...DEFAULT_WORKFLOW_SETTINGS, autoApproveWorkflowChanges: false });

    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
    expect(getDefaultStore().get(pendingApprovalAtom)).toBeUndefined();
    expect(getDefaultStore().get(pendingLockAtom)).toBe(false);
  });

  it('applies a different-kind decision directly while another kind is settling', async () => {
    const gate = Promise.withResolvers<void>();
    const storage = createStorage();
    storage.values.set('local:kiloPendingWorkflowSave', workflowDraft());
    gateRemoveItemForKey(storage, 'local:kiloPendingAgentMemoryDraft', gate.promise);

    const controller = new AbortController();
    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    const atomStore = getDefaultStore();
    const entry = await vi.waitUntil(() => atomStore.get(pendingApprovalAtom));
    expect(entry).toBeDefined();

    controller.abort();
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');

    const workflowOutcome = await decidePendingApproval(
      atomStore,
      storage,
      'workflow',
      workflowDraft(),
      false
    );
    expect(workflowOutcome).toStrictEqual({ status: 'rejected' });
    expect(storage.values.has('local:kiloPendingWorkflowSave')).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');

    gate.resolve();
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
  });

  it('aborts a pending approval and releases its lock on account cleanup', async () => {
    const storage = createStorage();
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(storage, 'workflow', workflowDraft(), controller.signal);
    await vi.waitUntil(() => atomStore.get(pendingApprovalAtom) !== undefined);

    await clearPendingApproval(atomStore);

    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
  });

  it('waits for an abort-owned settlement before completing account cleanup', async () => {
    const gate = Promise.withResolvers<void>();
    const storage = createStorage();
    gateRemoveItemForKey(storage, 'local:kiloPendingAgentMemoryDraft', gate.promise);
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    await vi.waitUntil(() => atomStore.get(pendingApprovalAtom) !== undefined);

    controller.abort();
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');

    let cleanupResolved = false;
    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      cleanupResolved = true;
    })();
    await Promise.resolve();

    expect(cleanupResolved).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();
    expect(atomStore.get(pendingLockAtom)).toBe(true);

    gate.resolve();
    await cleanup;
    expect(cleanupResolved).toBe(true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
  });

  it('waits for a decide-owned settlement before completing account cleanup', async () => {
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const storage = createStorage();
    storage.values.set('local:kiloAgentMemories', []);
    gateSetItemForKey(storage, {
      gate: gate.promise,
      gatedKey: 'local:kiloAgentMemories',
      onStart: () => {
        writeStarted.resolve();
      },
    });
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(storage, 'memory', memoryDraft(), controller.signal);
    await vi.waitUntil(() => atomStore.get(pendingApprovalAtom) !== undefined);

    const decision = decidePendingApproval(atomStore, storage, 'memory', memoryDraft(), true);
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');
    await writeStarted.promise;

    let cleanupResolved = false;
    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      cleanupResolved = true;
    })();
    await Promise.resolve();

    expect(cleanupResolved).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom).phase).toBe('settling');
    expect(atomStore.get(pendingApprovalAtom)).toBeDefined();
    expect(atomStore.get(pendingLockAtom)).toBe(true);

    gate.resolve();
    const outcome = await decision;
    await cleanup;
    expect(cleanupResolved).toBe(true);
    expect(outcome.status).toBe('approved');
    await expect(approval).resolves.toStrictEqual(outcome);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
  });

  it('waits for an in-flight locked request and keeps its stale work out of storage', async () => {
    const storage = createStorage();
    const { promise: settingsRead, resolve: resolveSettings } = Promise.withResolvers<unknown>();
    pauseFirstGetItem(storage, settingsRead);
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(
      storage,
      'memory',
      memoryDraft(),
      controller.signal,
      dangerousMode
    );
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });

    let cleanupResolved = false;
    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      cleanupResolved = true;
    })();
    await Promise.resolve();

    expect(cleanupResolved).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });
    await expect(
      requestApproval(createStorage(), 'memory', memoryDraft(), abortSignal())
    ).resolves.toMatchObject({ status: 'failed' });

    resolveSettings(autoApproveMemorySettings());
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    await cleanup;

    expect(cleanupResolved).toBe(true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
    expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
    expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);

    const nextController = new AbortController();
    const nextApproval = requestApproval(
      createStorage(),
      'memory',
      memoryDraft(),
      nextController.signal
    );
    await vi.waitUntil(() => atomStore.get(pendingLifecycleAtom).phase === 'pending');
    const nextEntry = atomStore.get(pendingApprovalAtom);
    expect(nextEntry).toBeDefined();
    await clearPendingApproval(atomStore);
    await expect(nextApproval).resolves.toStrictEqual({ status: 'aborted' });
  });

  it('keeps overlapping account cleanups waiting for the same locked request', async () => {
    const storage = createStorage();
    const { promise: settingsRead, resolve: resolveSettings } = Promise.withResolvers<unknown>();
    pauseFirstGetItem(storage, settingsRead);
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(
      storage,
      'memory',
      memoryDraft(),
      controller.signal,
      dangerousMode
    );
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });

    let firstCleanupResolved = false;
    let secondCleanupResolved = false;
    const firstCleanup = (async () => {
      await clearPendingApproval(atomStore);
      firstCleanupResolved = true;
    })();
    const secondCleanup = (async () => {
      await clearPendingApproval(atomStore);
      secondCleanupResolved = true;
    })();
    await Promise.resolve();

    expect(firstCleanupResolved).toBe(false);
    expect(secondCleanupResolved).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });
    await expect(
      requestApproval(createStorage(), 'memory', memoryDraft(), abortSignal())
    ).resolves.toMatchObject({ status: 'failed' });

    resolveSettings(autoApproveMemorySettings());
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    await Promise.all([firstCleanup, secondCleanup]);

    expect(firstCleanupResolved).toBe(true);
    expect(secondCleanupResolved).toBe(true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });

    const nextApproval = requestApproval(createStorage(), 'memory', memoryDraft(), abortSignal());
    await vi.waitUntil(() => atomStore.get(pendingLifecycleAtom).phase === 'pending');
    await clearPendingApproval(atomStore);
    await expect(nextApproval).resolves.toStrictEqual({ status: 'aborted' });
  });

  it('waits for a reload-path decision before completing account cleanup', async () => {
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const storage = createStorage();
    gateSetItemForKey(storage, {
      gate: gate.promise,
      gatedKey: 'local:kiloAgentMemories',
      onStart: () => {
        writeStarted.resolve();
      },
    });
    const atomStore = getDefaultStore();

    // No in-memory entry: the card was restored from the stored draft after a reload.
    const decision = decidePendingApproval(atomStore, storage, 'memory', memoryDraft(), true);
    await writeStarted.promise;

    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      await storage.removeItem('local:kiloAgentMemories');
    })();
    // Enough turns for an unguarded cleanup to sweep the store before the write lands.
    for (let turn = 0; turn < 10; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- each await yields one microtask turn
      await Promise.resolve();
    }

    gate.resolve();
    await expect(decision).resolves.toMatchObject({ status: 'approved' });
    await cleanup;

    expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
  });

  it('waits for a reload-path decision that starts while cleanup awaits an earlier one', async () => {
    const memoryGate = Promise.withResolvers<void>();
    const workflowGate = Promise.withResolvers<void>();
    const memoryStarted = Promise.withResolvers<void>();
    const workflowStarted = Promise.withResolvers<void>();
    const storage = createStorage();
    storage.values.set('local:kiloAgentWorkflows', []);
    gateSetItemForKey(storage, {
      gate: memoryGate.promise,
      gatedKey: 'local:kiloAgentMemories',
      onStart: () => {
        memoryStarted.resolve();
      },
    });
    gateSetItemForKey(storage, {
      gate: workflowGate.promise,
      gatedKey: 'local:kiloAgentWorkflows',
      onStart: () => {
        workflowStarted.resolve();
      },
    });
    const atomStore = getDefaultStore();
    const first = decidePendingApproval(atomStore, storage, 'memory', memoryDraft(), true);
    await memoryStarted.promise;

    let cleaned = false;
    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      cleaned = true;
    })();
    const second = decidePendingApproval(atomStore, storage, 'workflow', workflowDraft(), true);
    await workflowStarted.promise;
    memoryGate.resolve();
    await first;
    for (let turn = 0; turn < 10; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- each await yields one microtask turn
      await Promise.resolve();
    }
    expect(cleaned).toBe(false);

    workflowGate.resolve();
    await expect(second).resolves.toMatchObject({ status: 'approved' });
    await cleanup;
    expect(cleaned).toBe(true);
  });

  it('waits for an in-flight auto-approved write before completing account cleanup', async () => {
    const gate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const storage = createStorage();
    storage.values.set('local:kiloMemorySettings', autoApproveMemorySettings());
    gateSetItemForKey(storage, {
      gate: gate.promise,
      gatedKey: 'local:kiloAgentMemories',
      onStart: () => {
        writeStarted.resolve();
      },
    });
    const controller = new AbortController();
    const atomStore = getDefaultStore();

    const approval = requestApproval(
      storage,
      'memory',
      memoryDraft(),
      controller.signal,
      dangerousMode
    );
    await writeStarted.promise;
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });

    let cleanupResolved = false;
    const cleanup = (async () => {
      await clearPendingApproval(atomStore);
      cleanupResolved = true;
    })();
    await Promise.resolve();

    expect(cleanupResolved).toBe(false);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'locked' });

    gate.resolve();
    await expect(approval).resolves.toStrictEqual({ status: 'aborted' });
    await cleanup;

    expect(cleanupResolved).toBe(true);
    expect(atomStore.get(pendingLifecycleAtom)).toStrictEqual({ phase: 'idle' });
    expect(atomStore.get(pendingApprovalAtom)).toBeUndefined();
    expect(atomStore.get(pendingLockAtom)).toBe(false);
  });
});
