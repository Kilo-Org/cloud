/* eslint-disable max-lines, promise/prefer-await-to-callbacks, typescript/unbound-method, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks, vitest/require-top-level-describe -- Storage mocks branch on keys, callback watches mirror the storage contract, and tests capture arrow-function methods to inject failures while resetting the account scope after each case. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccountScope, workflowItemStoreKey } from './account-scope';
import {
  DEFAULT_WORKFLOW_SETTINGS,
  MAX_WORKFLOW_COUNT,
  MAX_WORKFLOW_SCRIPT_LENGTH,
  storedAgentWorkflowsSchema,
  storedWorkflowMetadataIndexSchema,
} from './agent-workflows';
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';
import {
  AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE,
  AGENT_WORKFLOWS_CACHE_MAX_SIZE,
  AGENT_WORKFLOWS_CACHE_TTL_MS,
  AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
  AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
  AGENT_WORKFLOWS_STORAGE_KEY,
  AgentWorkflowStoreFullError,
  PENDING_WORKFLOW_SAVE_STORAGE_KEY,
  WORKFLOW_SETTINGS_STORAGE_KEY,
  addAgentWorkflow,
  captureWorkflowWriteScope,
  clearPendingWorkflowDraft,
  deleteAgentWorkflow,
  invalidateAgentWorkflowsCache,
  loadAgentWorkflowById,
  loadAgentWorkflowMetadata,
  loadAgentWorkflows,
  loadPendingWorkflowDraft,
  loadWorkflowSettings,
  saveAgentWorkflows,
  savePendingWorkflowDraft,
  saveWorkflowSettings,
  updateAgentWorkflow,
} from './agent-workflows-storage';
import type { AgentWorkflowsStorageArea } from './agent-workflows-storage';

afterEach(() => {
  setAccountScope(null);
});

const createStorage = (): AgentWorkflowsStorageArea & {
  values: Map<string, unknown>;
} => {
  const values = new Map<string, unknown>();

  return {
    getItem: key => values.get(key),
    removeItem: key => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
    values,
  };
};

const createBatchedStorage = (): AgentWorkflowsStorageArea & {
  values: Map<string, unknown>;
} => {
  const values = new Map<string, unknown>();

  return {
    getItem: key => values.get(key),
    removeItem: key => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
    setItems: items => {
      for (const { key, value } of items) {
        values.set(key, value);
      }
    },
    values,
  };
};

const baseInput: AgentWorkflowInput = {
  description: 'Test workflow',
  name: 'Test',
  scopeOrigin: 'https://example.com',
  script: 'return { done: true, result: 1 };',
};

const baseCreate = (
  storage: AgentWorkflowsStorageArea,
  overrides?: Partial<AgentWorkflowInput>
): Promise<AgentWorkflow> => addAgentWorkflow(storage, { ...baseInput, ...overrides });

describe('agent workflows storage', () => {
  it('loads an empty list for missing or malformed storage and drops invalid entries', async () => {
    const storage = createStorage();
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);

    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, { wrong: true });
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);

    const valid: AgentWorkflow = {
      ...baseInput,
      createdAt: 1,
      id: 'keep-me',
      updatedAt: 1,
    };
    const expected: AgentWorkflow = { ...valid, approvedScriptHash: undefined };
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [
      valid,
      { id: '', name: 'bad' },
      { ...valid, id: 'script-too-long', script: 's'.repeat(MAX_WORKFLOW_SCRIPT_LENGTH + 1) },
    ]);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([expected]);
  });

  it('addAgentWorkflow assigns id and timestamps', async () => {
    const storage = createStorage();
    const saved = await baseCreate(storage, {
      description: 'A test',
      name: 'My Workflow',
    });

    expect(saved.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    // eslint-disable-next-line vitest/prefer-expect-type-of -- Runtime checks, not compile-time type assertions.
    expect(typeof saved.createdAt).toBe('number');
    // eslint-disable-next-line vitest/prefer-expect-type-of -- Runtime checks, not compile-time type assertions.
    expect(typeof saved.updatedAt).toBe('number');
  });

  it('addAgentWorkflow preserves input fields', async () => {
    const storage = createStorage();
    const saved = await baseCreate(storage, {
      description: 'A test',
      name: 'My Workflow',
    });

    expect(saved.name).toBe('My Workflow');
    expect(saved.description).toBe('A test');
    expect(saved.approvedScriptHash).toBeUndefined();
  });

  it('throws AgentWorkflowStoreFullError at the cap', async () => {
    const storage = createStorage();
    const full: AgentWorkflow[] = Array.from({ length: MAX_WORKFLOW_COUNT }, (_unused, index) => ({
      ...baseInput,
      createdAt: index,
      id: `id-${index}`,
      updatedAt: index,
    }));
    await saveAgentWorkflows(storage, full);

    await expect(baseCreate(storage)).rejects.toBeInstanceOf(AgentWorkflowStoreFullError);
    await expect(baseCreate(storage)).rejects.toMatchObject({
      name: 'AgentWorkflowStoreFullError',
    });
  });

  it('round-trips CRUD operations', async () => {
    const storage = createStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const second = await baseCreate(storage, { name: 'Second' });

    const all = await loadAgentWorkflows(storage);
    expect(all).toHaveLength(2);

    await deleteAgentWorkflow(storage, first.id);
    const afterDelete = await loadAgentWorkflows(storage);
    expect(afterDelete).toStrictEqual([second]);
  });

  it('updateAgentWorkflow replaces by id and updates timestamps', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { name: 'Old' });
    const originalUpdatedAt = created.updatedAt;

    // Small delay to ensure timestamp changes.
    // eslint-disable-next-line promise/avoid-new -- Intentional delay for test timestamp ordering.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 5);
    });

    const updated = await updateAgentWorkflow(storage, created.id, { name: 'New' });
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe('New');
    expect(updated.updatedAt).toBeGreaterThan(originalUpdatedAt);

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.name).toBe('New');
  });

  it('updateAgentWorkflow clears approval when script changes', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { script: 'return 1;' });

    // Manually set approval hash for the test.
    const approved: AgentWorkflow = { ...created, approvedScriptHash: 'abc123' };
    await saveAgentWorkflows(storage, [approved]);

    // Update with a new script — approval must be cleared.
    const updated = await updateAgentWorkflow(storage, created.id, { script: 'return 2;' });
    expect(updated.approvedScriptHash).toBeUndefined();

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.approvedScriptHash).toBeUndefined();
  });

  it('updateAgentWorkflow keeps approval when script does not change', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { script: 'return 1;' });

    const approved: AgentWorkflow = { ...created, approvedScriptHash: 'abc123' };
    await saveAgentWorkflows(storage, [approved]);

    const updated = await updateAgentWorkflow(storage, created.id, { name: 'Renamed' });
    expect(updated.approvedScriptHash).toBe('abc123');

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.approvedScriptHash).toBe('abc123');
  });

  it('updateAgentWorkflow persists explicitly provided hash when script does not change', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { script: 'return 1;' });

    const approved: AgentWorkflow = { ...created, approvedScriptHash: 'old-hash' };
    await saveAgentWorkflows(storage, [approved]);

    // Caller explicitly provides a new approval hash while keeping the same script.
    const updated = await updateAgentWorkflow(storage, created.id, {
      approvedScriptHash: 'new-hash',
      name: 'Renamed',
    });
    expect(updated.approvedScriptHash).toBe('new-hash');

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.approvedScriptHash).toBe('new-hash');
  });

  it('updateAgentWorkflow uses supplied hash when script changes and hash is provided', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { script: 'return 1;' });

    // Script changes, but the caller supplies the hash for the new script.
    const updated = await updateAgentWorkflow(storage, created.id, {
      approvedScriptHash: 'hash-for-v2',
      script: 'return 2;',
    });
    expect(updated.approvedScriptHash).toBe('hash-for-v2');

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.approvedScriptHash).toBe('hash-for-v2');
  });

  it('updateAgentWorkflow clears approval when script changes and no hash is supplied', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { script: 'return 1;' });

    const approved: AgentWorkflow = { ...created, approvedScriptHash: 'abc123' };
    await saveAgentWorkflows(storage, [approved]);

    // Script changes without a new hash — approval must be cleared.
    const updated = await updateAgentWorkflow(storage, created.id, { script: 'return 2;' });
    expect(updated.approvedScriptHash).toBeUndefined();

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.approvedScriptHash).toBeUndefined();
  });

  it('updateAgentWorkflow throws when the id does not exist', async () => {
    const storage = createStorage();
    await expect(updateAgentWorkflow(storage, 'nonexistent', { name: 'Renamed' })).rejects.toThrow(
      'Workflow not found.'
    );
  });

  it('round-trips pending workflow drafts', async () => {
    const storage = createStorage();

    const draft: PendingAgentWorkflowDraft = {
      createdAt: 99,
      description: 'Draft desc',
      name: 'Draft',
      pathPrefix: '/test',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: 'https://example.com/start',
      workflowId: 'existing-id',
    };
    await savePendingWorkflowDraft(storage, draft);
    await expect(loadPendingWorkflowDraft(storage)).resolves.toStrictEqual(draft);

    const replacement: PendingAgentWorkflowDraft = {
      createdAt: 100,
      description: 'Next',
      name: 'Next',
      scopeOrigin: 'https://example.com/next',
      script: 'return 2;',
    };
    await savePendingWorkflowDraft(storage, replacement);
    await expect(loadPendingWorkflowDraft(storage)).resolves.toStrictEqual(replacement);

    await clearPendingWorkflowDraft(storage);
    await expect(loadPendingWorkflowDraft(storage)).resolves.toBeUndefined();
  });

  it('round-trips empty-string sentinel for clear intent', async () => {
    const storage = createStorage();

    // Save a draft with '' pathPrefix/startUrl — the clear sentinel.
    const draft: PendingAgentWorkflowDraft = {
      createdAt: 200,
      description: 'Clear fields',
      name: 'Cleared',
      pathPrefix: '',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: '',
      workflowId: 'wf-update',
    };
    await savePendingWorkflowDraft(storage, draft);

    const loaded = await loadPendingWorkflowDraft(storage);
    expect(loaded).toBeDefined();
    // Empty string is the clear sentinel — must survive the round-trip.
    expect(loaded?.pathPrefix).toBe('');
    expect(loaded?.startUrl).toBe('');
  });

  it('converts legacy null sentinel to empty string on load', async () => {
    const storage = createStorage();

    // Write a stored draft with null pathPrefix/startUrl (legacy format).
    storage.values.set(PENDING_WORKFLOW_SAVE_STORAGE_KEY, {
      createdAt: 200,
      description: 'Clear fields',
      name: 'Cleared',
      pathPrefix: null,
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
      startUrl: null,
      workflowId: 'wf-update',
    });

    const loaded = await loadPendingWorkflowDraft(storage);
    expect(loaded).toBeDefined();
    // Legacy null must be converted to '' — never expose null to the card.
    expect(loaded?.pathPrefix).toBe('');
    expect(loaded?.startUrl).toBe('');
  });

  it('updateAgentWorkflow clears pathPrefix when value is undefined via Object.hasOwn', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, {
      name: 'With Path',
      pathPrefix: '/test',
    });
    expect(created.pathPrefix).toBe('/test');

    // Passing pathPrefix explicitly as undefined must clear it.
    const updated = await updateAgentWorkflow(storage, created.id, {
      name: 'Cleared',
      pathPrefix: undefined,
    });
    expect(updated.pathPrefix).toBeUndefined();

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.pathPrefix).toBeUndefined();
  });

  it('updateAgentWorkflow clears startUrl when value is undefined via Object.hasOwn', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, {
      name: 'With Start',
      startUrl: 'https://example.com/start',
    });
    expect(created.startUrl).toBe('https://example.com/start');

    // Passing startUrl explicitly as undefined must clear it.
    const updated = await updateAgentWorkflow(storage, created.id, {
      name: 'Cleared',
      startUrl: undefined,
    });
    expect(updated.startUrl).toBeUndefined();

    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.startUrl).toBeUndefined();
  });

  it('updateAgentWorkflow keeps existing pathPrefix when key is absent', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, {
      name: 'With Path',
      pathPrefix: '/test',
    });
    expect(created.pathPrefix).toBe('/test');

    // When pathPrefix is not in the updates object, keep existing.
    const updated = await updateAgentWorkflow(storage, created.id, {
      name: 'Renamed',
    });
    expect(updated.pathPrefix).toBe('/test');
  });

  it('returns undefined and clears an invalid pending draft', async () => {
    const storage = createStorage();
    storage.values.set(PENDING_WORKFLOW_SAVE_STORAGE_KEY, { bad: true });

    await expect(loadPendingWorkflowDraft(storage)).resolves.toBeUndefined();
    expect(storage.values.has(PENDING_WORKFLOW_SAVE_STORAGE_KEY)).toBe(false);
  });

  it('loads the default settings record when nothing is stored', async () => {
    const storage = createStorage();
    const settings = await loadWorkflowSettings(storage);
    expect(settings).toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);
  });

  it('upgrades an old record with new fields defaulted to false', async () => {
    const storage = createStorage();
    storage.values.set(WORKFLOW_SETTINGS_STORAGE_KEY, { allowWorkflowsInSafeMode: true });
    const settings = await loadWorkflowSettings(storage);
    expect(settings).toStrictEqual({
      allowWorkflowsInSafeMode: true,
      autoApproveWorkflowChanges: false,
      autoApproveWorkflowRuns: false,
    });
  });

  it('returns the default record for malformed settings', async () => {
    const storage = createStorage();
    storage.values.set(WORKFLOW_SETTINGS_STORAGE_KEY, 'not-an-object');
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);

    storage.values.set(WORKFLOW_SETTINGS_STORAGE_KEY, { allowWorkflowsInSafeMode: 'yes' });
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);
  });

  it('round-trips all three settings flags', async () => {
    const storage = createStorage();
    const settings: AgentWorkflowSettings = {
      allowWorkflowsInSafeMode: true,
      autoApproveWorkflowChanges: true,
      autoApproveWorkflowRuns: true,
    };
    await saveWorkflowSettings(storage, settings);
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(settings);

    await saveWorkflowSettings(storage, { ...DEFAULT_WORKFLOW_SETTINGS });
    const reverted = await loadWorkflowSettings(storage);
    expect(reverted).toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);
  });
});

describe('workflow params storage', () => {
  const params = [
    {
      description: 'City or airport to fly to',
      example: 'SFO',
      name: 'destination',
      required: true,
    },
    { description: 'Cabin class', name: 'cabin' },
  ];

  it('persists params through create and load', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { params });

    expect(created.params).toStrictEqual(params);
    const loaded = await loadAgentWorkflows(storage);
    expect(loaded[0]?.params).toStrictEqual(params);
  });

  it('omits the params field when the list is empty', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { params: [] });
    expect(created.params).toBeUndefined();
  });

  it('replaces params on update and clears them with an empty array', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { params });

    const replaced = await updateAgentWorkflow(storage, created.id, {
      params: [{ description: 'Only one', name: 'only' }],
    });
    expect(replaced.params).toStrictEqual([{ description: 'Only one', name: 'only' }]);

    const cleared = await updateAgentWorkflow(storage, created.id, { params: [] });
    expect(cleared.params).toBeUndefined();
  });

  it('keeps existing params when the update does not mention them', async () => {
    const storage = createStorage();
    const created = await baseCreate(storage, { params });
    const updated = await updateAgentWorkflow(storage, created.id, { name: 'Renamed' });
    expect(updated.params).toStrictEqual(params);
  });
});

describe('workflow metadata index and cache', () => {
  const createPausableStorage = () => {
    const values = new Map<string, unknown>();
    const mutationStarted = Promise.withResolvers<void>();
    const releaseMutation = Promise.withResolvers<void>();
    let pauseNextMutation = false;
    const pauseMutation = async (): Promise<void> => {
      if (!pauseNextMutation) {
        return;
      }
      pauseNextMutation = false;
      mutationStarted.resolve();
      await releaseMutation.promise;
    };
    const storage: AgentWorkflowsStorageArea & { values: Map<string, unknown> } = {
      getItem: key => values.get(key),
      removeItem: async key => {
        await pauseMutation();
        values.delete(key);
      },
      setItem: async (key, value) => {
        await pauseMutation();
        values.set(key, value);
      },
      values,
    };
    return {
      pauseNextMutation: () => {
        pauseNextMutation = true;
      },
      releaseMutation: () => {
        releaseMutation.resolve();
      },
      storage,
      waitForMutation: () => mutationStarted.promise,
    };
  };

  it('writes a metadata-only index alongside per-record workflow items', async () => {
    const storage = createBatchedStorage();
    const saved = await baseCreate(storage, { name: 'Indexed' });

    const index = storedWorkflowMetadataIndexSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)
    );
    expect(index.metadata).toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Indexed' }),
    ]);
    expect(JSON.stringify(index)).not.toContain('"script"');
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY)).toBe(index.revision);

    expect(storage.values.get(workflowItemStoreKey(null, saved.id))).toStrictEqual(
      expect.objectContaining({ id: saved.id, script: baseInput.script })
    );
    expect(storage.values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
  });

  it('writes the revision, item key, and index in order on storages without batched writes', async () => {
    const values = new Map<string, unknown>();
    const writtenKeys: string[] = [];
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: key => {
        values.delete(key);
      },
      setItem: (key, value) => {
        writtenKeys.push(key);
        values.set(key, value);
      },
    };
    const saved = await baseCreate(storage, { name: 'Unbatched' });

    expect(writtenKeys).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      workflowItemStoreKey(null, saved.id),
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
    ]);
    expect(values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Unbatched' }),
    ]);
  });

  it('writes revision, item key, and index in one batched update when setItems is available', async () => {
    const storage = createBatchedStorage();
    const setItems = vi.fn(storage.setItems!);
    storage.setItems = items => setItems(items);

    const saved = await baseCreate(storage, { name: 'Batched' });

    // eslint-disable-next-line vitest/prefer-called-once -- Single batched write reads clearer as an exact count.
    expect(setItems).toHaveBeenCalledTimes(1);
    const batch = setItems.mock.calls[0]?.[0] ?? [];
    expect(batch.map(item => item.key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      workflowItemStoreKey(null, saved.id),
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
    ]);
    const index = storedWorkflowMetadataIndexSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)
    );
    expect(index.metadata).toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Batched' }),
    ]);
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY)).toBe(index.revision);
  });

  it('rolls back items, revision, and index when a batched write fails after persisting them', async () => {
    const storage = createBatchedStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const second: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-second',
      name: 'Second',
      updatedAt: 1,
    };
    const updatedFirst: AgentWorkflow = { ...first, name: 'First updated' };
    const firstKey = workflowItemStoreKey(null, first.id);
    const secondKey = workflowItemStoreKey(null, second.id);
    const indexBefore = storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
    const revisionBefore = storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
    const firstBefore = storage.values.get(firstKey);
    storage.setItems = items => {
      for (const { key, value } of items) {
        storage.values.set(key, value);
      }
      return Promise.reject(new Error('quota exceeded'));
    };

    await expect(saveAgentWorkflows(storage, [updatedFirst, second])).rejects.toThrow(
      'quota exceeded'
    );
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toStrictEqual(indexBefore);
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY)).toBe(revisionBefore);
    expect(storage.values.get(firstKey)).toStrictEqual(firstBefore);
    expect(storage.values.has(secondKey)).toBe(false);
    expect(storage.values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([
      { id: first.id, name: 'First' },
    ]);
  });

  it('keeps deleted items and restores the previous revision and index when a batched delete fails', async () => {
    const storage = createBatchedStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const second = await baseCreate(storage, { name: 'Second' });
    const indexBefore = storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
    const revisionBefore = storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
    storage.setItems = items => {
      for (const { key, value } of items) {
        storage.values.set(key, value);
      }
      return Promise.reject(new Error('quota exceeded'));
    };

    await expect(deleteAgentWorkflow(storage, second.id)).rejects.toThrow('quota exceeded');
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toStrictEqual(indexBefore);
    expect(storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY)).toBe(revisionBefore);
    expect(storage.values.has(workflowItemStoreKey(null, second.id))).toBe(true);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first, second]);
  });

  it('removes an added sibling item when a queued save supersedes a concurrent add', async () => {
    const { pauseNextMutation, releaseMutation, storage, waitForMutation } =
      createPausableStorage();
    const first = await baseCreate(storage, { name: 'First' });
    pauseNextMutation();
    const adding = baseCreate(storage, { name: 'Second' });
    await waitForMutation();
    const saving = saveAgentWorkflows(storage, [first]);
    releaseMutation();
    await adding;
    await saving;

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
    expect(storage.values.has(workflowItemStoreKey(null, first.id))).toBe(true);
    expect(
      [...storage.values.keys()].filter(key => key.startsWith('local:kiloAgentWorkflowItem::'))
    ).toHaveLength(1);
  });

  it('recreates a workflow removed by a concurrent delete when a queued save follows it', async () => {
    const { pauseNextMutation, releaseMutation, storage, waitForMutation } =
      createPausableStorage();
    const first = await baseCreate(storage, { name: 'First' });
    pauseNextMutation();
    const deleting = deleteAgentWorkflow(storage, first.id);
    await waitForMutation();
    const saving = saveAgentWorkflows(storage, [first]);
    releaseMutation();
    await deleting;
    await saving;

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([
      { id: first.id, name: 'First' },
    ]);
  });

  it('migrates the legacy collection to per-record keys on the first write and removes it', async () => {
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-first',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = {
      ...first,
      id: 'wf-second',
      name: 'Second',
      script: 'return 2;',
    };
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [first, second]);

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first, second]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([
      { id: 'wf-first' },
      { id: 'wf-second' },
    ]);
    await expect(loadAgentWorkflowById(storage, 'wf-second')).resolves.toStrictEqual(second);

    const updated = await updateAgentWorkflow(storage, 'wf-first', { name: 'Renamed' });
    expect(storage.values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    expect(storage.values.get(workflowItemStoreKey(null, first.id))).toMatchObject({
      id: 'wf-first',
      name: 'Renamed',
    });
    expect(storage.values.get(workflowItemStoreKey(null, second.id))).toStrictEqual(second);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([updated, second]);
  });

  it('single-workflow updates and deletes touch only the affected item key plus index and revision', async () => {
    const storage = createBatchedStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const second = await baseCreate(storage, { name: 'Second' });
    const firstKey = workflowItemStoreKey(null, first.id);
    const secondKey = workflowItemStoreKey(null, second.id);
    const setItems = vi.fn(storage.setItems!);
    storage.setItems = items => setItems(items);
    const removeItem = vi.fn(storage.removeItem);
    storage.removeItem = key => removeItem(key);

    const updated = await updateAgentWorkflow(storage, first.id, { name: 'Updated' });
    const updateBatch = setItems.mock.calls[0]?.[0] ?? [];
    expect(updateBatch.map(item => item.key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      firstKey,
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
    ]);
    expect(updateBatch.some(item => item.key === secondKey)).toBe(false);
    expect(storage.values.get(firstKey)).toStrictEqual(updated);
    expect(storage.values.get(secondKey)).toStrictEqual(second);

    setItems.mockClear();
    await deleteAgentWorkflow(storage, second.id);
    const deleteBatch = setItems.mock.calls[0]?.[0] ?? [];
    expect(deleteBatch.map(item => item.key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
    ]);
    expect(removeItem).toHaveBeenCalledWith(secondKey);
    expect(storage.values.has(secondKey)).toBe(false);
    expect(storage.values.has(firstKey)).toBe(true);
    expect(storage.values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
  });

  it('falls back to the canonical store when the index is absent or malformed without writing', async () => {
    const stored: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-legacy',
      updatedAt: 2,
    };

    const legacy = createStorage();
    legacy.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [stored]);
    const legacyMetadata = await loadAgentWorkflowMetadata(legacy);
    expect(legacyMetadata.map(item => item.id)).toStrictEqual(['wf-legacy']);
    expect(legacy.values.has(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toBe(false);

    const malformed = createStorage();
    malformed.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [stored]);
    malformed.values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, { bad: true });
    const malformedMetadata = await loadAgentWorkflowMetadata(malformed);
    expect(malformedMetadata.map(item => item.id)).toStrictEqual(['wf-legacy']);
    expect(malformed.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toStrictEqual({ bad: true });
  });

  it('ignores a legacy bare-array index and reads canonical metadata', async () => {
    const storage = createStorage();
    const fresh: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-fresh',
      name: 'Fresh',
      updatedAt: 2,
    };
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [fresh]);
    storage.values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, [
      {
        createdAt: 1,
        description: 'Stale',
        id: 'wf-stale',
        name: 'Stale',
        scopeOrigin: 'https://example.com',
        updatedAt: 1,
      },
    ]);
    storage.values.set(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1');

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual(['wf-fresh']);
  });

  it('loads metadata from the index without reading the canonical scripts blob', async () => {
    const getItem = vi.fn((key: string) => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        return Promise.resolve({
          metadata: [
            {
              createdAt: 1,
              description: 'Indexed',
              id: 'wf-indexed',
              name: 'Indexed',
              scopeOrigin: 'https://example.com',
              updatedAt: 2,
            },
          ],
          revision: 'revision-1',
        });
      }
      if (key === AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY) {
        return Promise.resolve('revision-1');
      }
      return Promise.reject(new Error(`unexpected read: ${key}`));
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual(['wf-indexed']);
    expect(getItem).toHaveBeenCalledTimes(2);
    expect(getItem).toHaveBeenNthCalledWith(1, AGENT_WORKFLOWS_INDEX_STORAGE_KEY);
    expect(getItem).toHaveBeenNthCalledWith(2, AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY);
  });

  it('ignores a well-formed stale index when its revision does not match canonical', async () => {
    const storage = createStorage();
    const stale: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-stale',
      name: 'Stale',
      updatedAt: 1,
    };
    const fresh: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-fresh',
      name: 'Fresh',
      updatedAt: 2,
    };
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [fresh]);
    storage.values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, {
      metadata: [stale],
      revision: 'old-revision',
    });
    storage.values.set(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'new-revision');

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual(['wf-fresh']);
  });

  it('preserves the previous index when an unbatched revision write fails', async () => {
    const storage = createStorage();
    const first = await baseCreate(storage, { name: 'First' });
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY) {
        return Promise.reject(new Error('revision write failed'));
      }
      storage.values.set(key, value);
      return Promise.resolve();
    };

    await expect(baseCreate(storage, { name: 'Second' })).rejects.toThrow('revision write failed');
    expect(storage.values.get(workflowItemStoreKey(null, first.id))).toMatchObject({
      id: first.id,
    });
    expect(
      [...storage.values.keys()].filter(key => key.startsWith('local:kiloAgentWorkflowItem::'))
    ).toHaveLength(1);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
  });

  it('restores the previous index when an unbatched index write fails', async () => {
    const storage = createStorage();
    const first = await baseCreate(storage, { name: 'First' });
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        return Promise.reject(new Error('index write failed'));
      }
      storage.values.set(key, value);
      return Promise.resolve();
    };

    await expect(baseCreate(storage, { name: 'Second' })).rejects.toThrow('index write failed');
    const index = storedWorkflowMetadataIndexSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)
    );
    expect(index.revision).toBe(storage.values.get(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY));
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
    expect(storage.values.has(workflowItemStoreKey(null, first.id))).toBe(true);
  });

  it('loads a single workflow by id without validating sibling entries', async () => {
    const storage = createStorage();
    const saved: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'target',
      name: 'Target',
      updatedAt: 2,
    };
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [
      { id: 'broken', name: '', script: 's'.repeat(MAX_WORKFLOW_SCRIPT_LENGTH + 1) },
      saved,
    ]);

    const loaded = await loadAgentWorkflowById(storage, saved.id);
    expect(loaded?.id).toBe(saved.id);
    expect(loaded?.script).toBe(baseInput.script);
    await expect(loadAgentWorkflowById(storage, 'missing')).resolves.toBeUndefined();
  });

  it('cold loadAgentWorkflowById checks the index and legacy blob before the requested per-record key', async () => {
    const saved: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'target',
      name: 'Target',
      updatedAt: 2,
    };
    const sibling: AgentWorkflow = { ...saved, id: 'sibling', name: 'Sibling' };
    const values = new Map<string, unknown>([
      [workflowItemStoreKey(null, saved.id), saved],
      [workflowItemStoreKey(null, sibling.id), sibling],
    ]);
    const getItem = vi.fn((key: string) => values.get(key));
    const storage: AgentWorkflowsStorageArea = {
      getItem: keys => getItem(keys),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    await expect(loadAgentWorkflowById(storage, saved.id)).resolves.toStrictEqual(saved);
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
      AGENT_WORKFLOWS_STORAGE_KEY,
      workflowItemStoreKey(null, saved.id),
    ]);
  });

  it('loads indexed workflows with one batched item read and never reads the legacy blob', async () => {
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-first',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = { ...first, id: 'wf-second', name: 'Second' };
    const firstKey = workflowItemStoreKey(null, first.id);
    const secondKey = workflowItemStoreKey(null, second.id);
    const values = new Map<string, unknown>([
      [firstKey, first],
      [secondKey, second],
      [
        AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
        {
          metadata: [first, second].map(workflow => ({
            approvedScriptHash: workflow.approvedScriptHash,
            createdAt: workflow.createdAt,
            description: workflow.description,
            id: workflow.id,
            name: workflow.name,
            scopeOrigin: workflow.scopeOrigin,
            updatedAt: workflow.updatedAt,
          })),
          revision: 'revision-1',
        },
      ],
      [AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1'],
    ]);
    const getItem = vi.fn((key: string) => values.get(key));
    const getItems = vi.fn((keys: readonly string[]) =>
      keys.map(key => ({ key, value: values.get(key) }))
    );
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      getItems: keys => getItems(keys),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first, second]);
    expect(getItems).toHaveBeenCalledExactlyOnceWith([firstKey, secondKey]);
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_STORAGE_KEY,
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
    ]);
  });

  it('deleteAgentWorkflow removes only the deleted item key and never reads the legacy blob', async () => {
    const values = new Map<string, unknown>();
    const getItem = vi.fn((key: string) => values.get(key));
    const removeItem = vi.fn((key: string) => {
      values.delete(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem,
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        for (const { key, value } of items) {
          values.set(key, value);
        }
      },
    };

    await saveAgentWorkflows(storage, [
      { ...baseInput, approvedScriptHash: undefined, createdAt: 1, id: 'wf-1', updatedAt: 1 },
      { ...baseInput, approvedScriptHash: undefined, createdAt: 2, id: 'wf-2', updatedAt: 2 },
    ]);
    getItem.mockClear();
    removeItem.mockClear();

    const deleted = await deleteAgentWorkflow(storage, 'wf-1');
    expect(deleted).toMatchObject({ id: 'wf-1' });
    expect(getItem.mock.calls.some(([key]) => key === AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    expect(removeItem).toHaveBeenCalledWith(workflowItemStoreKey(null, 'wf-1'));
    expect(values.has(workflowItemStoreKey(null, 'wf-1'))).toBe(false);
    expect(values.has(workflowItemStoreKey(null, 'wf-2'))).toBe(true);
    expect(values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    expect(values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toMatchObject({
      metadata: [{ id: 'wf-2' }],
    });
  });

  it('deleteAgentWorkflow skips persistence and returns undefined when the id is absent', async () => {
    const values = new Map<string, unknown>();
    const getItem = vi.fn((key: string) => values.get(key));
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: (key, value) => {
        setItem(key, value);
      },
    };
    await saveAgentWorkflows(storage, [
      { ...baseInput, approvedScriptHash: undefined, createdAt: 1, id: 'wf-1', updatedAt: 1 },
    ]);
    getItem.mockClear();
    setItem.mockClear();

    await expect(deleteAgentWorkflow(storage, 'missing')).resolves.toBeUndefined();
    expect(setItem).not.toHaveBeenCalled();
  });

  const createWatchableStorage = (values: Map<string, unknown>) => {
    const getItem = vi.fn((key: string) => values.get(key));
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    const callbacks = new Map<string, () => void>();
    const unwatch = vi.fn();
    const watch = vi.fn((key: string, callback: () => void) => {
      callbacks.set(key, callback);
      return unwatch;
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: (key, value) => {
        setItem(key, value);
      },
      watch: (key, callback) => watch(key, callback),
    };
    return { callbacks, getItem, setItem, storage, unwatch, watch };
  };

  it('caches watchable reads until TTL expiry, external watch notification, or explicit invalidation', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const values = new Map<string, unknown>();
      const saved: AgentWorkflow = {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 1,
        id: 'wf-1',
        updatedAt: 1,
      };
      values.set(AGENT_WORKFLOWS_STORAGE_KEY, [saved]);
      const { callbacks, getItem, storage } = createWatchableStorage(values);

      await loadAgentWorkflows(storage);
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(2);

      callbacks.get(AGENT_WORKFLOWS_STORAGE_KEY)?.();
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(4);

      invalidateAgentWorkflowsCache(storage);
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(6);

      now.mockReturnValue(1_000_000 + AGENT_WORKFLOWS_CACHE_TTL_MS + 1);
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(8);
    } finally {
      now.mockRestore();
    }
  });

  it('caches watchable by-id lookups after a metadata read until invalidation or watch changes', async () => {
    const values = new Map<string, unknown>();
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = { ...first, id: 'wf-2', name: 'Second' };
    values.set(workflowItemStoreKey(null, first.id), first);
    values.set(workflowItemStoreKey(null, second.id), second);
    values.set(AGENT_WORKFLOWS_INDEX_STORAGE_KEY, {
      metadata: [first, second].map(workflow => ({
        createdAt: workflow.createdAt,
        description: workflow.description,
        id: workflow.id,
        name: workflow.name,
        scopeOrigin: workflow.scopeOrigin,
        updatedAt: workflow.updatedAt,
      })),
      revision: 'revision-1',
    });
    values.set(AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1');
    const { callbacks, getItem, storage } = createWatchableStorage(values);

    await loadAgentWorkflowMetadata(storage);
    getItem.mockClear();

    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    await expect(loadAgentWorkflowById(storage, 'wf-2')).resolves.toMatchObject({ id: 'wf-2' });
    // eslint-disable-next-line vitest/prefer-called-times -- One item read per distinct id reads clearer as once.
    expect(getItem).toHaveBeenCalledTimes(2);
    expect(getItem).toHaveBeenNthCalledWith(1, workflowItemStoreKey(null, 'wf-1'));
    expect(getItem).toHaveBeenNthCalledWith(2, workflowItemStoreKey(null, 'wf-2'));

    callbacks.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)?.();
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    // Cold path re-reads the index, the requested item, and the revision authority token.
    expect(getItem).toHaveBeenCalledTimes(5);

    invalidateAgentWorkflowsCache(storage);
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    expect(getItem).toHaveBeenCalledTimes(8);
  });

  it('bounds cached by-id results with LRU eviction per storage entry', async () => {
    const createWorkflowStorage = (id: string) => {
      const values = new Map<string, unknown>();
      const workflow: AgentWorkflow = {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 1,
        id,
        updatedAt: 1,
      };
      values.set(AGENT_WORKFLOWS_STORAGE_KEY, [workflow]);
      return createWatchableStorage(values);
    };
    const { storage } = createWorkflowStorage('wf-0');
    const { storage: secondStorage } = createWorkflowStorage('wf-other');

    const fillToCap = async (
      targetStorage: AgentWorkflowsStorageArea,
      cachedId: string
    ): Promise<void> => {
      await loadAgentWorkflowById(targetStorage, cachedId);
      for (let index = 1; index < AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE; index += 1) {
        // eslint-disable-next-line no-await-in-loop -- LRU fill order depends on sequential distinct lookups.
        await expect(
          loadAgentWorkflowById(targetStorage, `missing-${index}`)
        ).resolves.toBeUndefined();
      }
      // Refresh the oldest id so it survives the next overflow.
      await expect(loadAgentWorkflowById(targetStorage, cachedId)).resolves.toMatchObject({
        id: cachedId,
      });
      await expect(
        loadAgentWorkflowById(targetStorage, `missing-${AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE}`)
      ).resolves.toBeUndefined();
    };

    await fillToCap(storage, 'wf-0');
    await fillToCap(secondStorage, 'wf-other');

    const safeParse = vi.spyOn(storedAgentWorkflowsSchema, 'safeParse');
    try {
      // Re-accessed ids stay cached in their own entry despite the other entry filling its cap.
      await loadAgentWorkflowById(storage, 'wf-0');
      await loadAgentWorkflowById(secondStorage, 'wf-other');
      expect(safeParse).not.toHaveBeenCalled();

      // The oldest id in each entry was evicted, so resolving it reparses the cached raw collection.
      await loadAgentWorkflowById(storage, 'missing-1');
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
      expect(safeParse).toHaveBeenCalledOnce();
      await loadAgentWorkflowById(secondStorage, 'missing-1');
      expect(safeParse).toHaveBeenCalledTimes(2);

      // The most recent ids are still cached and do not reparse.
      await loadAgentWorkflowById(storage, `missing-${AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE}`);
      await loadAgentWorkflowById(secondStorage, `missing-${AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE}`);
      expect(safeParse).toHaveBeenCalledTimes(2);
    } finally {
      safeParse.mockRestore();
    }
  });

  it('does not commit a superseded in-flight by-id read after a completed write', async () => {
    const values = new Map<string, unknown>();
    const stale: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'Stale',
      updatedAt: 1,
    };
    const fresh: AgentWorkflow = { ...stale, name: 'Fresh' };
    const itemKey = workflowItemStoreKey(null, stale.id);
    values.set(itemKey, stale);

    const readResult = Promise.withResolvers<unknown>();
    let holdItemRead = true;
    const getItem = vi.fn((key: string) => {
      if (key === itemKey && holdItemRead) {
        holdItemRead = false;
        return readResult.promise;
      }
      return values.get(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: (key, value) => {
        values.set(key, value);
      },
      watch: () => () => {},
    };

    const pendingRead = loadAgentWorkflowById(storage, 'wf-1');
    await saveAgentWorkflows(storage, [fresh]);
    readResult.resolve(stale);

    await expect(pendingRead).resolves.toMatchObject({ name: 'Stale' });
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ name: 'Fresh' });
  });

  it('reuses non-watchable by-id entries only while the raw reference is unchanged', async () => {
    const storage = createStorage();
    const saved: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'First',
      updatedAt: 1,
    };
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [saved]);
    const safeParse = vi.spyOn(storedAgentWorkflowsSchema, 'safeParse');
    try {
      await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({
        name: 'First',
      });
      await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({
        name: 'First',
      });
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
      expect(safeParse).toHaveBeenCalledOnce();

      storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [{ ...saved, name: 'Second' }]);
      await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({
        name: 'Second',
      });
      expect(safeParse).toHaveBeenCalledTimes(2);
    } finally {
      safeParse.mockRestore();
    }
  });

  it('does not commit a superseded in-flight by-id read after invalidation', async () => {
    const values = new Map<string, unknown>();
    const stale: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'Stale',
      updatedAt: 1,
    };
    const fresh: AgentWorkflow = { ...stale, name: 'Fresh' };
    const itemKey = workflowItemStoreKey(null, stale.id);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    let holdItemRead = true;
    const getItem = vi.fn((key: string) => {
      if (key === itemKey && holdItemRead) {
        holdItemRead = false;
        return promise;
      }
      return values.get(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: vi.fn(),
      watch: () => () => {},
    };

    const pending = loadAgentWorkflowById(storage, 'wf-1');
    invalidateAgentWorkflowsCache(storage);
    values.set(itemKey, fresh);
    resolve(stale);

    await expect(pending).resolves.toMatchObject({ name: 'Stale' });
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ name: 'Fresh' });
    expect(getItem.mock.calls.filter(([key]) => key === itemKey)).toHaveLength(2);
  });

  it('bounds the number of cached storage areas and unwatches evicted entries', async () => {
    const storages = Array.from(
      { length: AGENT_WORKFLOWS_CACHE_MAX_SIZE + 1 },
      (_unused, index) => {
        const values = new Map<string, unknown>([
          [
            AGENT_WORKFLOWS_STORAGE_KEY,
            [
              {
                ...baseInput,
                approvedScriptHash: undefined,
                createdAt: index,
                id: `wf-${index}`,
                updatedAt: index,
              },
            ],
          ],
        ]);
        return createWatchableStorage(values);
      }
    );

    for (const item of storages) {
      // eslint-disable-next-line no-await-in-loop -- Cache eviction order depends on sequential access.
      await loadAgentWorkflows(item.storage);
    }

    const [first] = storages;
    expect(first?.unwatch).toHaveBeenCalledTimes(3);
    const last = storages.at(-1);
    expect(last?.unwatch).not.toHaveBeenCalled();
  });

  it('does not commit a stale in-flight read after invalidation', async () => {
    const values = new Map<string, unknown>([
      [
        AGENT_WORKFLOWS_STORAGE_KEY,
        [
          {
            ...baseInput,
            approvedScriptHash: undefined,
            createdAt: 1,
            id: 'stale',
            updatedAt: 1,
          },
        ],
      ],
    ]);
    const fresh: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'fresh',
      name: 'Fresh',
      updatedAt: 2,
    };
    const { promise: firstRead, resolve: resolveFirst } = Promise.withResolvers<null>();
    let indexReads = 0;
    const getItem = vi.fn((key: string) => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        indexReads += 1;
        if (indexReads === 1) {
          return firstRead;
        }
      }
      return values.get(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: vi.fn(),
      watch: () => () => {},
    };

    const pending = loadAgentWorkflows(storage);
    invalidateAgentWorkflowsCache(storage);
    resolveFirst(null);
    await expect(pending).resolves.toMatchObject([{ id: 'stale' }]);
    values.set(AGENT_WORKFLOWS_STORAGE_KEY, [fresh]);
    await expect(loadAgentWorkflows(storage)).resolves.toMatchObject([{ id: 'fresh' }]);
  });

  it('keeps workflow settings uncached', async () => {
    const storage = createStorage();
    storage.values.set(WORKFLOW_SETTINGS_STORAGE_KEY, {
      allowWorkflowsInSafeMode: false,
      autoApproveWorkflowChanges: false,
      autoApproveWorkflowRuns: false,
    });
    const first = await loadWorkflowSettings(storage);
    expect(first.autoApproveWorkflowRuns).toBe(false);

    storage.values.set(WORKFLOW_SETTINGS_STORAGE_KEY, {
      allowWorkflowsInSafeMode: false,
      autoApproveWorkflowChanges: false,
      autoApproveWorkflowRuns: true,
    });
    const second = await loadWorkflowSettings(storage);
    expect(second.autoApproveWorkflowRuns).toBe(true);
  });

  it('isolates workflows, pending drafts, and settings by account', async () => {
    const storage = createStorage();
    const workflowA: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-a',
      updatedAt: 1,
    };
    const workflowB: AgentWorkflow = { ...workflowA, id: 'wf-b' };
    const settingsA: AgentWorkflowSettings = {
      allowWorkflowsInSafeMode: true,
      autoApproveWorkflowChanges: true,
      autoApproveWorkflowRuns: false,
    };
    const settingsB: AgentWorkflowSettings = {
      allowWorkflowsInSafeMode: false,
      autoApproveWorkflowChanges: false,
      autoApproveWorkflowRuns: true,
    };
    const draft: PendingAgentWorkflowDraft = {
      createdAt: 1,
      description: 'Draft',
      name: 'Draft',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
    };

    setAccountScope('account-a');
    await saveAgentWorkflows(storage, [workflowA]);
    await savePendingWorkflowDraft(storage, draft);
    await saveWorkflowSettings(storage, settingsA);

    expect(storage.values.has(workflowItemStoreKey('account-a', workflowA.id))).toBe(true);
    expect(storage.values.has(`${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-a`)).toBe(true);
    expect(storage.values.has(`${AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY}:account-a`)).toBe(
      true
    );
    expect(storage.values.has(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`)).toBe(false);
    expect(storage.values.has(`${PENDING_WORKFLOW_SAVE_STORAGE_KEY}:account-a`)).toBe(true);
    expect(storage.values.has(`${WORKFLOW_SETTINGS_STORAGE_KEY}:account-a`)).toBe(true);
    expect(storage.values.has(AGENT_WORKFLOWS_STORAGE_KEY)).toBe(false);
    expect(storage.values.has(PENDING_WORKFLOW_SAVE_STORAGE_KEY)).toBe(false);
    expect(storage.values.has(WORKFLOW_SETTINGS_STORAGE_KEY)).toBe(false);

    setAccountScope('account-b');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([]);
    await expect(loadPendingWorkflowDraft(storage)).resolves.toBeUndefined();
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);
    await saveAgentWorkflows(storage, [workflowB]);
    await saveWorkflowSettings(storage, settingsB);

    setAccountScope('account-a');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowA]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([{ id: 'wf-a' }]);
    await expect(loadPendingWorkflowDraft(storage)).resolves.toStrictEqual(draft);
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(settingsA);

    setAccountScope('account-b');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowB]);
    await expect(loadWorkflowSettings(storage)).resolves.toStrictEqual(settingsB);
  });

  it('invalidates cached workflows and re-subscribes watchers on account switch', async () => {
    const workflowA: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-a',
      updatedAt: 1,
    };
    const workflowB: AgentWorkflow = { ...workflowA, id: 'wf-b' };
    const values = new Map<string, unknown>([
      [`${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`, [workflowA]],
      [`${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`, [workflowB]],
    ]);
    const { storage, unwatch, watch } = createWatchableStorage(values);

    setAccountScope('account-a');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowA]);
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`,
      expect.any(Function)
    );
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-a`,
      expect.any(Function)
    );
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY}:account-a`,
      expect.any(Function)
    );

    setAccountScope('account-b');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowB]);
    expect(unwatch).toHaveBeenCalledTimes(3);
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`,
      expect.any(Function)
    );
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-b`,
      expect.any(Function)
    );
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY}:account-b`,
      expect.any(Function)
    );
  });

  it('returns empty values for in-flight reads superseded by an account switch', async () => {
    const workflowA: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-a',
      updatedAt: 1,
    };
    const load = Promise.withResolvers<unknown>();
    const settingsLoad = Promise.withResolvers<unknown>();
    const draftLoad = Promise.withResolvers<unknown>();
    let workflowReads = 0;
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => {
        if (key.startsWith('local:kiloAgentWorkflow')) {
          workflowReads += 1;
          return workflowReads === 1 ? load.promise : undefined;
        }
        if (key.startsWith(`${WORKFLOW_SETTINGS_STORAGE_KEY}:`)) {
          return settingsLoad.promise;
        }
        return draftLoad.promise;
      },
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    setAccountScope('account-a');
    const pendingWorkflows = loadAgentWorkflows(storage);
    const pendingSettings = loadWorkflowSettings(storage);
    const pendingDraft = loadPendingWorkflowDraft(storage);
    setAccountScope('account-b');
    load.resolve([workflowA]);
    settingsLoad.resolve({
      allowWorkflowsInSafeMode: true,
      autoApproveWorkflowChanges: true,
      autoApproveWorkflowRuns: true,
    });
    draftLoad.resolve({
      createdAt: 1,
      description: 'Draft',
      name: 'Draft',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
    });

    await expect(pendingWorkflows).resolves.toStrictEqual([]);
    await expect(pendingSettings).resolves.toStrictEqual(DEFAULT_WORKFLOW_SETTINGS);
    await expect(pendingDraft).resolves.toBeUndefined();

    // The superseded read did not populate account B's cache.
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
    expect(workflowReads).toBe(3);
  });

  it('drops an in-flight workflow write when the account switches before persistence', async () => {
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const values = new Map<string, unknown>();
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    let holdIndexRead = true;
    const accountAIndexKey = `${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-a`;
    const storage: AgentWorkflowsStorageArea = {
      getItem: async key => {
        if (key === accountAIndexKey && holdIndexRead) {
          holdIndexRead = false;
          readStarted.resolve();
          await releaseRead.promise;
        }
        return values.get(key);
      },
      removeItem: vi.fn(),
      setItem: (key, value) => {
        setItem(key, value);
      },
    };
    const workflow: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-a',
      updatedAt: 1,
    };

    setAccountScope('account-a');
    const pending = saveAgentWorkflows(storage, [workflow]);
    await readStarted.promise;
    setAccountScope('account-b');
    releaseRead.resolve();

    await pending;
    expect(setItem).not.toHaveBeenCalled();
    expect(values.size).toBe(0);
  });

  it('keeps captured-scope workflow and draft writes off the next account stores', async () => {
    const storage = createStorage();
    const draft: PendingAgentWorkflowDraft = {
      createdAt: 1,
      description: 'Draft',
      name: 'Draft',
      scopeOrigin: 'https://example.com',
      script: 'return 1;',
    };
    const workflowB: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-b',
      updatedAt: 1,
    };
    const draftB: PendingAgentWorkflowDraft = { ...draft, name: 'Account B draft' };

    setAccountScope('account-a');
    const scope = captureWorkflowWriteScope();
    setAccountScope('account-b');
    storage.values.set(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`, [workflowB]);
    storage.values.set(`${PENDING_WORKFLOW_SAVE_STORAGE_KEY}:account-b`, draftB);

    await savePendingWorkflowDraft(storage, draft, scope);
    await clearPendingWorkflowDraft(storage, scope);
    await addAgentWorkflow(storage, baseInput, scope);
    await updateAgentWorkflow(storage, 'wf-b', { name: 'Renamed' }, scope);

    expect(storage.values.get(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`)).toStrictEqual([
      workflowB,
    ]);
    expect(storage.values.get(`${PENDING_WORKFLOW_SAVE_STORAGE_KEY}:account-b`)).toStrictEqual(
      draftB
    );
    expect(
      [...storage.values.keys()].some(key =>
        key.startsWith('local:kiloAgentWorkflowItem:account-a::')
      )
    ).toBe(false);
    expect(storage.values.has(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`)).toBe(false);
    expect(storage.values.has(`${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-a`)).toBe(false);
    expect(storage.values.has(`${PENDING_WORKFLOW_SAVE_STORAGE_KEY}:account-a`)).toBe(false);
  });

  it.each([
    ['setItem', false],
    ['setItems', true],
  ] as const)(
    'does not poison account B cache when an account A %s write finishes after an account switch',
    async (_name, batched) => {
      const persist = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const values = new Map<string, unknown>();
      const setItem = vi.fn((key: string, value: unknown) => {
        values.set(key, value);
      });
      const pauseStaleWrite = (): Promise<void> => {
        started.resolve();
        return persist.promise;
      };
      const workflowA: AgentWorkflow = {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 1,
        id: 'wf-a',
        updatedAt: 1,
      };
      const gatedKey = workflowItemStoreKey('account-a', workflowA.id);
      const storage: AgentWorkflowsStorageArea = {
        getItem: key => values.get(key),
        removeItem: key => {
          values.delete(key);
        },
        setItem: async (key, value) => {
          if (key === gatedKey) {
            await pauseStaleWrite();
          }
          setItem(key, value);
        },
        watch: () => () => {},
        ...(batched
          ? {
              setItems: async items => {
                if (items.some(item => item.key === gatedKey)) {
                  await pauseStaleWrite();
                }
                for (const item of items) {
                  setItem(item.key, item.value);
                }
              },
            }
          : {}),
      };

      setAccountScope('account-a');
      const pending = saveAgentWorkflows(storage, [workflowA]);
      await started.promise;
      setAccountScope('account-b');
      await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
      await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([]);

      persist.resolve();
      await pending;

      await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
      await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([]);
      expect(values.has(workflowItemStoreKey('account-b', workflowA.id))).toBe(false);
      expect(values.has(workflowItemStoreKey('account-a', workflowA.id))).toBe(false);
      expect(values.has(`${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-a`)).toBe(false);
      expect(values.has(`${AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY}:account-a`)).toBe(false);
    }
  );

  it('propagates indexed read errors and retries instead of caching an empty fallback', async () => {
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-read-error',
      name: 'First',
      updatedAt: 1,
    };
    const values = new Map<string, unknown>([
      [workflowItemStoreKey(null, first.id), first],
      [AGENT_WORKFLOWS_INDEX_STORAGE_KEY, { metadata: [first], revision: 'revision-1' }],
      [AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1'],
    ]);
    let failRevision = true;
    const getItem = vi.fn((key: string) => {
      if (key === AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY && failRevision) {
        failRevision = false;
        return Promise.reject(new Error('revision read failed'));
      }
      return values.get(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: vi.fn(),
      watch: () => () => {},
    };

    await expect(loadAgentWorkflows(storage)).rejects.toThrow('revision read failed');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
  });

  it('does not cache a missing-item fallback or overwrite the index on write', async () => {
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-first-item',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = { ...first, id: 'wf-second-item', name: 'Second' };
    const index = { metadata: [first, second], revision: 'revision-1' };
    const values = new Map<string, unknown>([
      [workflowItemStoreKey(null, first.id), first],
      [AGENT_WORKFLOWS_INDEX_STORAGE_KEY, index],
      [AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-1'],
    ]);
    const { getItem, storage } = createWatchableStorage(values);
    const indexReads = (): number =>
      getItem.mock.calls.filter(([key]) => key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY).length;

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
    const readsAfterFirstLoad = indexReads();
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
    expect(indexReads()).toBeGreaterThan(readsAfterFirstLoad);

    const setItem = vi.fn(storage.setItem);
    storage.setItem = (key, value) => setItem(key, value);
    await expect(addAgentWorkflow(storage, baseInput)).rejects.toThrow('could not be read');
    expect(setItem).not.toHaveBeenCalled();
    expect(values.get(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toStrictEqual(index);
    expect(values.get(workflowItemStoreKey(null, first.id))).toStrictEqual(first);
    expect(values.has(workflowItemStoreKey(null, second.id))).toBe(false);
  });

  it('retries indexed reads when the revision changes while items are read', async () => {
    const oldWorkflow: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-old',
      name: 'Old',
      updatedAt: 1,
    };
    const newWorkflow: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-new',
      name: 'New',
      updatedAt: 2,
    };
    const oldIndex = { metadata: [oldWorkflow], revision: 'revision-old' };
    const newIndex = { metadata: [newWorkflow], revision: 'revision-new' };
    const values = new Map<string, unknown>([
      [workflowItemStoreKey(null, oldWorkflow.id), oldWorkflow],
      [workflowItemStoreKey(null, newWorkflow.id), newWorkflow],
      [AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY, 'revision-new'],
    ]);
    let indexReads = 0;
    const getItem = vi.fn((key: string) => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        indexReads += 1;
        return indexReads === 1 ? oldIndex : newIndex;
      }
      return values.get(key);
    });
    const getItems = vi.fn((keys: readonly string[]) =>
      keys.map(key => ({ key, value: values.get(key) }))
    );
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      getItems: keys => getItems(keys),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([newWorkflow]);
    expect(indexReads).toBe(2);
    expect(getItems).toHaveBeenCalledTimes(2);
  });

  it('does not return deleted workflows from orphan items or a stale legacy blob', async () => {
    const kept: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-kept',
      name: 'Kept',
      updatedAt: 1,
    };
    const deleted: AgentWorkflow = { ...kept, id: 'wf-deleted', name: 'Deleted' };
    const storage = createBatchedStorage();
    await saveAgentWorkflows(storage, [kept, deleted]);
    storage.removeItem = () => Promise.reject(new Error('remove failed'));
    await expect(deleteAgentWorkflow(storage, deleted.id)).resolves.toMatchObject({
      id: deleted.id,
    });
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [kept, deleted]);
    expect(storage.values.has(workflowItemStoreKey(null, deleted.id))).toBe(true);

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([kept]);
    await expect(loadAgentWorkflowById(storage, deleted.id)).resolves.toBeUndefined();
    await expect(loadAgentWorkflowById(storage, kept.id)).resolves.toStrictEqual(kept);

    // A failed save can leave an orphan item; the legacy blob is authoritative when no index exists.
    const legacyStorage = createStorage();
    const failed: AgentWorkflow = { ...kept, id: 'wf-failed', name: 'Failed' };
    legacyStorage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [kept]);
    legacyStorage.values.set(workflowItemStoreKey(null, failed.id), failed);
    await expect(loadAgentWorkflows(legacyStorage)).resolves.toStrictEqual([kept]);
    await expect(loadAgentWorkflowById(legacyStorage, failed.id)).resolves.toBeUndefined();
  });
});
