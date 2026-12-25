/* eslint-disable max-lines, promise/prefer-await-to-callbacks, typescript/unbound-method, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks, vitest/require-top-level-describe -- Storage mocks branch on keys, callback watches mirror the storage contract, and tests capture arrow-function methods to inject failures while resetting the account scope after each case. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccountScope } from './account-scope';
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
  storage: ReturnType<typeof createStorage>,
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
  it('writes a metadata-only index alongside the canonical workflows', async () => {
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

    const canonical = storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    expect(canonical).toStrictEqual([expect.objectContaining({ script: baseInput.script })]);
  });

  it('skips the derived index on storages without batched writes', async () => {
    const storage = createStorage();
    const saved = await baseCreate(storage, { name: 'Unbatched' });

    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toStrictEqual([
      expect.objectContaining({ id: saved.id, script: baseInput.script }),
    ]);
    expect(storage.values.has(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toBe(false);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Unbatched' }),
    ]);
  });

  it('writes canonical, revision, and index in one batched update when setItems is available', async () => {
    const storage = createBatchedStorage();
    const setItems = vi.fn(storage.setItems!);
    storage.setItems = items => setItems(items);

    const saved = await baseCreate(storage, { name: 'Batched' });

    // eslint-disable-next-line vitest/prefer-called-once -- Single batched write reads clearer as an exact count.
    expect(setItems).toHaveBeenCalledTimes(1);
    const batch = setItems.mock.calls[0]?.[0] ?? [];
    expect(batch.map(item => item.key)).toStrictEqual([
      AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY,
      AGENT_WORKFLOWS_STORAGE_KEY,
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

  it('falls back to canonical storage when a batched write with the index exceeds quota', async () => {
    const storage = createBatchedStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const originalSetItems = storage.setItems!;
    storage.setItems = items => {
      if (items.some(item => item.key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY)) {
        return Promise.reject(new Error('quota exceeded'));
      }
      return Promise.resolve(originalSetItems(items));
    };

    const second = await baseCreate(storage, { name: 'Second' });
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toMatchObject([
      { id: first.id },
      { id: second.id },
    ]);
    expect(storage.values.has(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toBe(false);

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual([first.id, second.id]);
  });

  it('does not trust an old index after a partial batch writes canonical and then fails', async () => {
    const storage = createBatchedStorage();
    const first = await baseCreate(storage, { name: 'First' });
    expect(storage.values.has(AGENT_WORKFLOWS_INDEX_STORAGE_KEY)).toBe(true);
    storage.setItems = items => {
      const canonical = items.find(item => item.key === AGENT_WORKFLOWS_STORAGE_KEY);
      if (canonical !== undefined) {
        storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, canonical.value);
      }
      return Promise.reject(new Error('partial batch failure'));
    };

    const second = await baseCreate(storage, { name: 'Second' });
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toMatchObject([
      { id: first.id },
      { id: second.id },
    ]);

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual([first.id, second.id]);
  });

  it('does not revalidate the stored list when recovering a failed batched write', async () => {
    const storage = createBatchedStorage();
    await baseCreate(storage, { name: 'First' });
    storage.setItems = items => {
      const canonical = items.find(item => item.key === AGENT_WORKFLOWS_STORAGE_KEY);
      if (canonical !== undefined) {
        storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, canonical.value);
      }
      return Promise.reject(new Error('partial batch failure'));
    };
    const safeParse = vi.spyOn(storedAgentWorkflowsSchema, 'safeParse');
    try {
      await baseCreate(storage, { name: 'Second' });
      expect(safeParse).not.toHaveBeenCalled();
    } finally {
      safeParse.mockRestore();
    }
  });

  it('recovers a partial batch when stored canonical data only differs by stripped fields and empty params', async () => {
    const storage = createBatchedStorage();
    await baseCreate(storage, { name: 'First' });
    storage.setItems = items => {
      const canonical = items.find(item => item.key === AGENT_WORKFLOWS_STORAGE_KEY);
      if (canonical !== undefined) {
        const stored = storedAgentWorkflowsSchema.parse(canonical.value).map(workflow => {
          if (typeof workflow !== 'object' || workflow === null) {
            return workflow;
          }
          return Object.assign(structuredClone(workflow), {
            params: [],
            unknownField: 'ignored',
          });
        });
        storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, stored);
      }
      return Promise.reject(new Error('partial batch failure'));
    };

    const second = await baseCreate(storage, { name: 'Second' });
    const loaded = await loadAgentWorkflows(storage);
    expect(loaded.map(workflow => workflow.id)).toStrictEqual([expect.any(String), second.id]);
  });

  it('propagates a batched write failure when canonical already matches the saved list', async () => {
    const storage = createBatchedStorage();
    const saved = await baseCreate(storage, { name: 'Unchanged' });
    const list = await loadAgentWorkflows(storage);
    expect(list).toHaveLength(1);
    storage.setItems = items => {
      const canonical = items.find(item => item.key === AGENT_WORKFLOWS_STORAGE_KEY);
      if (canonical !== undefined) {
        storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, canonical.value);
      }
      return Promise.reject(new Error('batch write failed'));
    };

    await expect(saveAgentWorkflows(storage, list)).rejects.toThrow('batch write failed');
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toStrictEqual([saved]);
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

  it('rejects before updating canonical when the index cannot be invalidated', async () => {
    const storage = createStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const originalSetItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_INDEX_REVISION_STORAGE_KEY) {
        return Promise.reject(new Error('revision write failed'));
      }
      return Promise.resolve(originalSetItem(key, value));
    };
    storage.removeItem = () => Promise.reject(new Error('index remove failed'));

    await expect(baseCreate(storage, { name: 'Second' })).rejects.toThrow('revision write failed');
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toMatchObject([{ id: first.id }]);
  });

  it('treats an index write failure as non-fatal and keeps canonical metadata authoritative', async () => {
    const storage = createStorage();
    const first = await baseCreate(storage, { name: 'First' });
    const originalSetItem = storage.setItem;
    const originalRemoveItem = storage.removeItem;
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        return Promise.reject(new Error('index write failed'));
      }
      return Promise.resolve(originalSetItem(key, value));
    };
    storage.removeItem = key => {
      if (key === AGENT_WORKFLOWS_INDEX_STORAGE_KEY) {
        return Promise.reject(new Error('index remove failed'));
      }
      return Promise.resolve(originalRemoveItem(key));
    };

    const second = await baseCreate(storage, { name: 'Second' });
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toMatchObject([
      { id: first.id },
      { id: second.id },
    ]);
    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual([first.id, second.id]);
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

  it('deleteAgentWorkflow returns the deleted workflow after a single read', async () => {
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
    setItem.mockClear();

    const deleted = await deleteAgentWorkflow(storage, 'wf-1');
    expect(deleted).toMatchObject({ id: 'wf-1' });
    expect(getItem).toHaveBeenCalledExactlyOnceWith(AGENT_WORKFLOWS_STORAGE_KEY);
    expect(values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toMatchObject([{ id: 'wf-2' }]);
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
    expect(getItem).toHaveBeenCalledExactlyOnceWith(AGENT_WORKFLOWS_STORAGE_KEY);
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
      // eslint-disable-next-line vitest/prefer-called-times -- Single-call cache hit reads clearer as once.
      expect(getItem).toHaveBeenCalledOnce();

      callbacks.get(AGENT_WORKFLOWS_STORAGE_KEY)?.();
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(2);

      invalidateAgentWorkflowsCache(storage);
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(3);

      now.mockReturnValue(1_000_000 + AGENT_WORKFLOWS_CACHE_TTL_MS + 1);
      await loadAgentWorkflows(storage);
      expect(getItem).toHaveBeenCalledTimes(4);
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
    values.set(AGENT_WORKFLOWS_STORAGE_KEY, [first, second]);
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
    // eslint-disable-next-line vitest/prefer-called-times -- Single canonical read across looked-up ids reads clearer as once.
    expect(getItem).toHaveBeenCalledOnce();

    callbacks.get(AGENT_WORKFLOWS_STORAGE_KEY)?.();
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    expect(getItem).toHaveBeenCalledTimes(2);

    invalidateAgentWorkflowsCache(storage);
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ id: 'wf-1' });
    expect(getItem).toHaveBeenCalledTimes(3);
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
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
      expect(safeParse).not.toHaveBeenCalled();

      // The oldest id in each entry was evicted, so resolving it reparses the cached raw collection.
      await loadAgentWorkflowById(storage, 'missing-1');
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
      expect(safeParse).toHaveBeenCalledOnce();
      await loadAgentWorkflowById(secondStorage, 'missing-1');
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
      expect(safeParse).toHaveBeenCalledTimes(2);

      // The most recent ids are still cached and do not reparse.
      await loadAgentWorkflowById(storage, `missing-${AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE}`);
      await loadAgentWorkflowById(secondStorage, `missing-${AGENT_WORKFLOWS_BY_ID_CACHE_MAX_SIZE}`);
      // eslint-disable-next-line vitest/prefer-called-times -- count matching the global rule's expectation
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
    values.set(AGENT_WORKFLOWS_STORAGE_KEY, [stale]);

    const removeStarted = Promise.withResolvers<void>();
    const releaseRemove = Promise.withResolvers<void>();
    const readResult = Promise.withResolvers<unknown>();
    const getItem = vi.fn(() => readResult.promise);
    const storage: AgentWorkflowsStorageArea = {
      getItem: () => getItem(),
      removeItem: () => {
        removeStarted.resolve();
        return releaseRemove.promise;
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
      watch: () => () => {},
    };

    const save = saveAgentWorkflows(storage, [fresh]);
    await removeStarted.promise;
    const pendingRead = loadAgentWorkflowById(storage, 'wf-1');
    releaseRemove.resolve();
    await save;
    readResult.resolve([stale]);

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
    const { promise, resolve } = Promise.withResolvers<unknown>();
    let reads = 0;
    const getItem = vi.fn(() => {
      reads += 1;
      return reads === 1 ? promise : values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: () => getItem(),
      removeItem: vi.fn(),
      setItem: vi.fn(),
      watch: () => () => {},
    };

    const pending = loadAgentWorkflowById(storage, 'wf-1');
    invalidateAgentWorkflowsCache(storage);
    values.set(AGENT_WORKFLOWS_STORAGE_KEY, [fresh]);
    resolve([stale]);

    await expect(pending).resolves.toMatchObject({ name: 'Stale' });
    await expect(loadAgentWorkflowById(storage, 'wf-1')).resolves.toMatchObject({ name: 'Fresh' });
    expect(getItem).toHaveBeenCalledTimes(2);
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
    expect(first?.unwatch).toHaveBeenCalledTimes(2);
    const last = storages.at(-1);
    expect(last?.unwatch).not.toHaveBeenCalled();
  });

  it('does not commit a stale in-flight read after invalidation', async () => {
    const values = new Map<string, unknown>();
    const stale: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'stale',
      updatedAt: 1,
    };
    const fresh: AgentWorkflow = { ...stale, id: 'fresh', name: 'Fresh' };
    const { promise: firstRead, resolve: resolveFirst } = Promise.withResolvers<unknown>();
    let calls = 0;
    const getItem = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return firstRead;
      }
      return values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: () => getItem(),
      removeItem: vi.fn(),
      setItem: vi.fn(),
      watch: () => () => {},
    };

    const pending = loadAgentWorkflows(storage);
    invalidateAgentWorkflowsCache(storage);
    values.set(AGENT_WORKFLOWS_STORAGE_KEY, [fresh]);
    resolveFirst([stale]);

    await expect(pending).resolves.toMatchObject([{ id: 'stale' }]);
    await expect(loadAgentWorkflows(storage)).resolves.toMatchObject([{ id: 'fresh' }]);
    expect(getItem).toHaveBeenCalledTimes(2);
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

    expect(storage.values.has(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`)).toBe(true);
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

    setAccountScope('account-b');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowB]);
    expect(unwatch).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`,
      expect.any(Function)
    );
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_INDEX_STORAGE_KEY}:account-b`,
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
        if (key.startsWith(`${AGENT_WORKFLOWS_STORAGE_KEY}:`)) {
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
    expect(workflowReads).toBe(2);
  });

  it('drops an in-flight workflow write when the account switches before persistence', async () => {
    const remove = Promise.withResolvers<void>();
    const removeStarted = Promise.withResolvers<void>();
    const values = new Map<string, unknown>();
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: () => {
        removeStarted.resolve();
        return remove.promise;
      },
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
    await removeStarted.promise;
    setAccountScope('account-b');
    remove.resolve();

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
    expect(storage.values.has(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`)).toBe(false);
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
      const storage: AgentWorkflowsStorageArea = {
        getItem: key => values.get(key),
        removeItem: vi.fn(),
        setItem: async (key, value) => {
          if (key === `${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`) {
            await pauseStaleWrite();
          }
          setItem(key, value);
        },
        watch: () => () => {},
        ...(batched
          ? {
              setItems: async items => {
                if (items.some(item => item.key === `${AGENT_WORKFLOWS_STORAGE_KEY}:account-a`)) {
                  await pauseStaleWrite();
                }
                for (const item of items) {
                  setItem(item.key, item.value);
                }
              },
            }
          : {}),
      };
      const workflowA: AgentWorkflow = {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 1,
        id: 'wf-a',
        updatedAt: 1,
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
      expect(values.has(`${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`)).toBe(false);
    }
  );
});
