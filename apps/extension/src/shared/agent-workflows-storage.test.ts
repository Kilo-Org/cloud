/* eslint-disable max-lines, promise/prefer-await-to-callbacks, typescript/unbound-method, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks, vitest/require-top-level-describe -- Storage mocks branch on keys, callback watches mirror the storage contract, and tests capture arrow-function methods to inject failures while resetting the account scope after each case. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccountScope, workflowItemStoreKey } from './account-scope';
import {
  DEFAULT_WORKFLOW_SETTINGS,
  MAX_WORKFLOW_COUNT,
  MAX_WORKFLOW_SCRIPT_LENGTH,
  storedWorkflowManifestSchema,
} from './agent-workflows';
import type {
  AgentWorkflow,
  AgentWorkflowInput,
  AgentWorkflowSettings,
  PendingAgentWorkflowDraft,
} from './agent-workflows';
import {
  AGENT_WORKFLOWS_CACHE_MAX_SIZE,
  AGENT_WORKFLOWS_CACHE_TTL_MS,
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
  it('persists each workflow under its own item key with a metadata-only manifest', async () => {
    const storage = createBatchedStorage();
    const saved = await baseCreate(storage, { name: 'Partitioned' });

    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.version).toBe(1);
    expect(manifest.metadata).toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Partitioned' }),
    ]);
    expect(JSON.stringify(manifest)).not.toContain('"script"');

    const itemKey = workflowItemStoreKey(null, saved.id);
    expect(itemKey).toBe(`local:kiloAgentWorkflowItem::${encodeURIComponent(saved.id)}`);
    expect(storage.values.get(itemKey)).toStrictEqual(saved);
  });

  it('writes the manifest and per-record item on storages without batched writes', async () => {
    const storage = createStorage();
    const saved = await baseCreate(storage, { name: 'Unbatched' });

    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.metadata).toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Unbatched' }),
    ]);
    expect(JSON.stringify(manifest)).not.toContain('"script"');
    expect(storage.values.get(workflowItemStoreKey(null, saved.id))).toStrictEqual(saved);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Unbatched' }),
    ]);
  });

  it('writes the item record and manifest in one batched update when setItems is available', async () => {
    const storage = createBatchedStorage();
    const setItems = vi.fn(storage.setItems!);
    storage.setItems = items => setItems(items);

    const saved = await baseCreate(storage, { name: 'Batched' });

    // eslint-disable-next-line vitest/prefer-called-once -- Single batched write reads clearer as an exact count.
    expect(setItems).toHaveBeenCalledTimes(1);
    const batch = setItems.mock.calls[0]?.[0] ?? [];
    expect(batch.map(item => item.key)).toStrictEqual([
      workflowItemStoreKey(null, saved.id),
      AGENT_WORKFLOWS_STORAGE_KEY,
    ]);
    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.metadata).toStrictEqual([
      expect.objectContaining({ id: saved.id, name: 'Batched' }),
    ]);
  });

  it('reads a legacy monolithic array and migrates it to partitioned storage on write', async () => {
    const legacy: AgentWorkflow[] = [
      { ...baseInput, approvedScriptHash: undefined, createdAt: 1, id: 'wf-1', updatedAt: 1 },
      { ...baseInput, approvedScriptHash: undefined, createdAt: 2, id: 'wf-2', updatedAt: 2 },
    ];
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, legacy);

    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual(legacy);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([
      { id: 'wf-1' },
      { id: 'wf-2' },
    ]);
    await expect(loadAgentWorkflowById(storage, 'wf-2')).resolves.toStrictEqual(legacy[1]);

    const updated = await updateAgentWorkflow(storage, 'wf-1', { name: 'Updated' });
    expect(updated.name).toBe('Updated');

    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.version).toBe(1);
    expect(manifest.metadata).toMatchObject([{ id: 'wf-1' }, { id: 'wf-2' }]);
    expect(JSON.stringify(manifest)).not.toContain('"script"');
    expect(storage.values.get(workflowItemStoreKey(null, 'wf-1'))).toMatchObject({
      id: 'wf-1',
      name: 'Updated',
    });
    expect(storage.values.get(workflowItemStoreKey(null, 'wf-2'))).toStrictEqual(legacy[1]);
    await expect(loadAgentWorkflows(storage)).resolves.toMatchObject([
      { id: 'wf-1', name: 'Updated' },
      { id: 'wf-2' },
    ]);
  });

  it('addAgentWorkflow writes only the new record and manifest without reading sibling records', async () => {
    const sibling: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-sibling',
      updatedAt: 1,
    };
    const values = new Map<string, unknown>([
      [
        AGENT_WORKFLOWS_STORAGE_KEY,
        {
          metadata: [
            {
              approvedScriptHash: undefined,
              createdAt: 1,
              description: sibling.description,
              id: sibling.id,
              name: sibling.name,
              scopeOrigin: sibling.scopeOrigin,
              updatedAt: 1,
            },
          ],
          revision: 'revision-1',
          version: 1,
        },
      ],
      [workflowItemStoreKey(null, sibling.id), sibling],
    ]);
    const getItem = vi.fn((key: string) => values.get(key));
    const setItems = vi.fn(
      (items: Parameters<NonNullable<AgentWorkflowsStorageArea['setItems']>>[0]) => {
        for (const { key, value } of items) {
          values.set(key, value);
        }
      }
    );
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        setItems(items);
      },
    };
    getItem.mockClear();

    const added = await addAgentWorkflow(storage, { ...baseInput, name: 'Added' });
    expect(added.name).toBe('Added');
    expect(getItem).toHaveBeenCalledExactlyOnceWith(AGENT_WORKFLOWS_STORAGE_KEY);
    expect(getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, sibling.id));
    const writtenKeys = setItems.mock.calls[0]?.[0]?.map(item => item.key) ?? [];
    expect(writtenKeys).toStrictEqual([
      workflowItemStoreKey(null, added.id),
      AGENT_WORKFLOWS_STORAGE_KEY,
    ]);
    expect(values.get(workflowItemStoreKey(null, sibling.id))).toStrictEqual(sibling);
  });

  it('updateAgentWorkflow reads and writes only the affected item key and manifest', async () => {
    const workflows: AgentWorkflow[] = [
      {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 1,
        id: 'wf-a',
        name: 'A',
        updatedAt: 1,
      },
      {
        ...baseInput,
        approvedScriptHash: undefined,
        createdAt: 2,
        id: 'wf-b',
        name: 'B',
        updatedAt: 2,
      },
    ];
    const values = new Map<string, unknown>();
    const storage: AgentWorkflowsStorageArea = {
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
    };
    await saveAgentWorkflows(storage, workflows);
    const siblingBefore = values.get(workflowItemStoreKey(null, 'wf-a'));
    const getItem = vi.fn((key: string) => values.get(key));
    const setItems = vi.fn(
      (items: Parameters<NonNullable<AgentWorkflowsStorageArea['setItems']>>[0]) => {
        for (const { key, value } of items) {
          values.set(key, value);
        }
      }
    );
    const spyStorage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: key => {
        values.delete(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        setItems(items);
      },
    };

    const updated = await updateAgentWorkflow(spyStorage, 'wf-b', { name: 'Renamed' });
    expect(updated.name).toBe('Renamed');
    expect(getItem.mock.calls.map(([key]) => key).toSorted()).toStrictEqual(
      [workflowItemStoreKey(null, 'wf-b'), AGENT_WORKFLOWS_STORAGE_KEY].toSorted()
    );
    expect(getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, 'wf-a'));
    const writtenKeys = setItems.mock.calls[0]?.[0]?.map(item => item.key) ?? [];
    expect(writtenKeys).toStrictEqual([
      workflowItemStoreKey(null, 'wf-b'),
      AGENT_WORKFLOWS_STORAGE_KEY,
    ]);
    expect(values.get(workflowItemStoreKey(null, 'wf-a'))).toStrictEqual(siblingBefore);
    const manifest = storedWorkflowManifestSchema.parse(values.get(AGENT_WORKFLOWS_STORAGE_KEY));
    expect(manifest.metadata).toMatchObject([
      { id: 'wf-a', name: 'A' },
      { id: 'wf-b', name: 'Renamed' },
    ]);
    expect(JSON.stringify(manifest)).not.toContain('"script"');
  });

  it('loadAgentWorkflowById cold-reads only the target item key', async () => {
    const workflows: AgentWorkflow[] = [
      { ...baseInput, approvedScriptHash: undefined, createdAt: 1, id: 'wf-a', updatedAt: 1 },
      { ...baseInput, approvedScriptHash: undefined, createdAt: 2, id: 'wf-b', updatedAt: 2 },
      { ...baseInput, approvedScriptHash: undefined, createdAt: 3, id: 'wf-c', updatedAt: 3 },
    ];
    const storage = createBatchedStorage();
    await saveAgentWorkflows(storage, workflows);
    const getItem = vi.fn((key: string) => storage.values.get(key));
    const spyStorage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: key => {
        storage.values.delete(key);
      },
      setItem: (key, value) => {
        storage.values.set(key, value);
      },
      setItems: items => {
        for (const { key, value } of items) {
          storage.values.set(key, value);
        }
      },
    };

    const loaded = await loadAgentWorkflowById(spyStorage, 'wf-b');
    expect(loaded).toStrictEqual(workflows[1]);
    expect(getItem).toHaveBeenCalledExactlyOnceWith(workflowItemStoreKey(null, 'wf-b'));
    expect(getItem).not.toHaveBeenCalledWith(AGENT_WORKFLOWS_STORAGE_KEY);
    expect(getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, 'wf-a'));
    expect(getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, 'wf-c'));
  });

  it('reads legacy array metadata without writing partitioned keys', async () => {
    const stored: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-legacy',
      updatedAt: 2,
    };

    const legacy = createStorage();
    legacy.values.set(AGENT_WORKFLOWS_STORAGE_KEY, [stored]);
    await expect(loadAgentWorkflowMetadata(legacy)).resolves.toMatchObject([{ id: 'wf-legacy' }]);
    await expect(loadAgentWorkflows(legacy)).resolves.toStrictEqual([stored]);
    expect(legacy.values.size).toBe(1);
  });

  it('loads metadata from the manifest without reading item records', async () => {
    const getItem = vi.fn((key: string) => {
      if (key === AGENT_WORKFLOWS_STORAGE_KEY) {
        return Promise.resolve({
          metadata: [
            {
              createdAt: 1,
              description: 'Manifest',
              id: 'wf-manifest',
              name: 'Manifest',
              scopeOrigin: 'https://example.com',
              updatedAt: 2,
            },
          ],
          revision: 'revision-1',
          version: 1,
        });
      }
      return Promise.reject(new Error(`unexpected read: ${key}`));
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
      setItem: vi.fn(),
    };

    const metadata = await loadAgentWorkflowMetadata(storage);
    expect(metadata.map(item => item.id)).toStrictEqual(['wf-manifest']);
    expect(getItem).toHaveBeenCalledExactlyOnceWith(AGENT_WORKFLOWS_STORAGE_KEY);
  });

  it('drops invalid metadata entries while preserving valid sibling workflows', async () => {
    const valid: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-valid',
      name: 'Valid',
      updatedAt: 2,
    };
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, {
      metadata: [
        { id: '', name: 'invalid' },
        {
          approvedScriptHash: undefined,
          createdAt: valid.createdAt,
          description: valid.description,
          id: valid.id,
          name: valid.name,
          scopeOrigin: valid.scopeOrigin,
          updatedAt: valid.updatedAt,
        },
      ],
      revision: 'revision-1',
      version: 1,
    });
    storage.values.set(workflowItemStoreKey(null, valid.id), valid);

    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([{ id: valid.id }]);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([valid]);
  });

  it('ignores a manifest with an unsupported version even when metadata and item records exist', async () => {
    const workflow: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-versioned',
      name: 'Versioned',
      updatedAt: 2,
    };
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, {
      metadata: [
        {
          approvedScriptHash: undefined,
          createdAt: workflow.createdAt,
          description: workflow.description,
          id: workflow.id,
          name: workflow.name,
          scopeOrigin: workflow.scopeOrigin,
          updatedAt: workflow.updatedAt,
        },
      ],
      revision: 'revision-1',
      version: 999,
    });
    storage.values.set(workflowItemStoreKey(null, workflow.id), workflow);

    await expect(loadAgentWorkflowMetadata(storage)).resolves.toStrictEqual([]);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([]);
    expect(storage.values.size).toBe(2);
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

  it('deleteAgentWorkflow removes only the target item key and updates the manifest', async () => {
    const values = new Map<string, unknown>();
    const getItem = vi.fn((key: string) => values.get(key));
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    const removeItem = vi.fn((key: string) => {
      values.delete(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => getItem(key),
      removeItem: key => {
        removeItem(key);
      },
      setItem: (key, value) => {
        setItem(key, value);
      },
      setItems: items => {
        for (const { key, value } of items) {
          values.set(key, value);
        }
      },
    };

    const sibling: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-2',
      updatedAt: 2,
    };
    await saveAgentWorkflows(storage, [
      { ...baseInput, approvedScriptHash: undefined, createdAt: 1, id: 'wf-1', updatedAt: 1 },
      sibling,
    ]);
    getItem.mockClear();
    setItem.mockClear();
    removeItem.mockClear();

    const deleted = await deleteAgentWorkflow(storage, 'wf-1');
    expect(deleted).toMatchObject({ id: 'wf-1' });
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      workflowItemStoreKey(null, 'wf-1'),
      AGENT_WORKFLOWS_STORAGE_KEY,
    ]);
    expect(getItem).not.toHaveBeenCalledWith(workflowItemStoreKey(null, 'wf-2'));
    expect(removeItem).toHaveBeenCalledExactlyOnceWith(workflowItemStoreKey(null, 'wf-1'));
    expect(setItem).toHaveBeenCalledExactlyOnceWith(
      AGENT_WORKFLOWS_STORAGE_KEY,
      expect.objectContaining({
        metadata: [expect.objectContaining({ id: 'wf-2' })],
        version: 1,
      })
    );
    expect(values.has(workflowItemStoreKey(null, 'wf-1'))).toBe(false);
    expect(values.get(workflowItemStoreKey(null, 'wf-2'))).toStrictEqual(sibling);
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
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      workflowItemStoreKey(null, 'missing'),
      AGENT_WORKFLOWS_STORAGE_KEY,
    ]);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('reconciles a manifest entry whose item record is missing when deleting', async () => {
    const remaining: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-remaining',
      name: 'Remaining',
      updatedAt: 2,
    };
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, {
      metadata: [
        {
          createdAt: 1,
          description: 'Ghost',
          id: 'wf-ghost',
          name: 'Ghost',
          scopeOrigin: 'https://example.com',
          updatedAt: 1,
        },
        {
          approvedScriptHash: undefined,
          createdAt: remaining.createdAt,
          description: remaining.description,
          id: remaining.id,
          name: remaining.name,
          scopeOrigin: remaining.scopeOrigin,
          updatedAt: remaining.updatedAt,
        },
      ],
      revision: 'revision-1',
      version: 1,
    });
    storage.values.set(workflowItemStoreKey(null, remaining.id), remaining);

    await expect(deleteAgentWorkflow(storage, 'wf-ghost')).resolves.toBeUndefined();
    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.metadata).toMatchObject([{ id: remaining.id }]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([{ id: remaining.id }]);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([remaining]);
  });

  it('reconciles a manifest entry whose item record is missing when updating', async () => {
    const storage = createStorage();
    storage.values.set(AGENT_WORKFLOWS_STORAGE_KEY, {
      metadata: [
        {
          createdAt: 1,
          description: 'Ghost',
          id: 'wf-ghost',
          name: 'Ghost',
          scopeOrigin: 'https://example.com',
          updatedAt: 1,
        },
      ],
      revision: 'revision-1',
      version: 1,
    });

    await expect(updateAgentWorkflow(storage, 'wf-ghost', { name: 'Renamed' })).rejects.toThrow(
      'Workflow not found.'
    );
    const manifest = storedWorkflowManifestSchema.parse(
      storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)
    );
    expect(manifest.metadata).toStrictEqual([]);
  });

  it('keeps the manifest and item consistent when item removal fails during delete', async () => {
    const storage = createBatchedStorage();
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      updatedAt: 1,
    };
    const second: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-2',
      updatedAt: 2,
    };
    await saveAgentWorkflows(storage, [first, second]);
    const manifestBefore = storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    const itemBefore = storage.values.get(workflowItemStoreKey(null, 'wf-1'));
    const removeItem = vi.fn(() => Promise.reject(new Error('remove failed')));
    storage.removeItem = removeItem;

    await expect(deleteAgentWorkflow(storage, 'wf-1')).rejects.toThrow('remove failed');
    expect(storage.values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toStrictEqual(manifestBefore);
    expect(storage.values.get(workflowItemStoreKey(null, 'wf-1'))).toStrictEqual(itemBefore);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first, second]);
  });

  it('recovers a partial batched write that persisted the item before failing', async () => {
    const values = new Map<string, unknown>();
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: key => {
        values.delete(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        const [item] = items;
        if (item !== undefined) {
          values.set(item.key, item.value);
        }
        return Promise.reject(new Error('partial batch failure'));
      },
    };

    const saved = await baseCreate(storage, { name: 'Recovered' });
    expect(values.get(workflowItemStoreKey(null, saved.id))).toStrictEqual(saved);
    const manifest = storedWorkflowManifestSchema.parse(values.get(AGENT_WORKFLOWS_STORAGE_KEY));
    expect(manifest.metadata).toMatchObject([{ id: saved.id, name: 'Recovered' }]);
    await expect(loadAgentWorkflows(storage)).resolves.toMatchObject([{ id: saved.id }]);
  });

  it('rolls back a partial batched update when repair also fails', async () => {
    const original: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'Original',
      updatedAt: 1,
    };
    const values = new Map<string, unknown>();
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: key => {
        values.delete(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        for (const item of items) {
          values.set(item.key, item.value);
        }
      },
    };
    await saveAgentWorkflows(storage, [original]);
    const manifestBefore = values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    const itemKey = workflowItemStoreKey(null, original.id);
    let rejectManifest = true;
    storage.setItems = items => {
      const [item] = items;
      if (item !== undefined) {
        values.set(item.key, item.value);
      }
      return Promise.reject(new Error('partial batch failure'));
    };
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_STORAGE_KEY && rejectManifest) {
        return Promise.reject(new Error('repair failed'));
      }
      values.set(key, value);
      return Promise.resolve();
    };

    await expect(updateAgentWorkflow(storage, original.id, { name: 'Renamed' })).rejects.toThrow(
      'partial batch failure'
    );
    expect(values.get(itemKey)).toStrictEqual(original);
    expect(values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toStrictEqual(manifestBefore);
    rejectManifest = false;
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([original]);
  });

  it('persists a replacement collection before pruning stale item keys', async () => {
    const values = new Map<string, unknown>();
    const removeItem = vi.fn((key: string) => {
      values.delete(key);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: key => {
        removeItem(key);
      },
      setItem: (key, value) => {
        values.set(key, value);
      },
      setItems: items => {
        for (const item of items) {
          values.set(item.key, item.value);
        }
      },
    };
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-2',
      name: 'Second',
      updatedAt: 2,
    };
    await saveAgentWorkflows(storage, [first, second]);
    removeItem.mockClear();
    const manifestBefore = values.get(AGENT_WORKFLOWS_STORAGE_KEY);
    const secondItemBefore = values.get(workflowItemStoreKey(null, 'wf-2'));
    storage.setItems = items => {
      const [item] = items;
      if (item !== undefined) {
        values.set(item.key, item.value);
      }
      return Promise.reject(new Error('partial batch failure'));
    };
    storage.setItem = (key, value) => {
      if (key === AGENT_WORKFLOWS_STORAGE_KEY) {
        return Promise.reject(new Error('manifest write failed'));
      }
      values.set(key, value);
      return Promise.resolve();
    };

    await expect(saveAgentWorkflows(storage, [{ ...first, name: 'Updated' }])).rejects.toThrow(
      'partial batch failure'
    );
    expect(removeItem).not.toHaveBeenCalled();
    expect(values.get(workflowItemStoreKey(null, 'wf-1'))).toStrictEqual(first);
    expect(values.get(workflowItemStoreKey(null, 'wf-2'))).toStrictEqual(secondItemBefore);
    expect(values.get(AGENT_WORKFLOWS_STORAGE_KEY)).toStrictEqual(manifestBefore);
    storage.setItems = items => {
      for (const item of items) {
        values.set(item.key, item.value);
      }
    };
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first, second]);
  });

  it('prunes stale item keys only after the replacement manifest is visible', async () => {
    const values = new Map<string, unknown>();
    const order: string[] = [];
    const storage: AgentWorkflowsStorageArea = {
      getItem: key => values.get(key),
      removeItem: key => {
        order.push(`remove:${key}`);
        values.delete(key);
      },
      setItem: (key, value) => {
        order.push(`set:${key}`);
        values.set(key, value);
      },
      setItems: items => {
        for (const item of items) {
          order.push(`set:${item.key}`);
          values.set(item.key, item.value);
        }
      },
    };
    const first: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      name: 'First',
      updatedAt: 1,
    };
    const second: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 2,
      id: 'wf-2',
      name: 'Second',
      updatedAt: 2,
    };
    await saveAgentWorkflows(storage, [first, second]);
    order.length = 0;

    await saveAgentWorkflows(storage, [first]);
    const manifestWrite = order.indexOf(`set:${AGENT_WORKFLOWS_STORAGE_KEY}`);
    const staleRemoval = order.indexOf(`remove:${workflowItemStoreKey(null, 'wf-2')}`);
    expect(manifestWrite).toBeGreaterThanOrEqual(0);
    expect(staleRemoval).toBeGreaterThan(manifestWrite);
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([first]);
    await expect(loadAgentWorkflowMetadata(storage)).resolves.toMatchObject([{ id: 'wf-1' }]);
  });

  it('rejects an idempotent collection save when its batched write fails', async () => {
    const storage = createBatchedStorage();
    const saved = await baseCreate(storage, { name: 'Unchanged' });
    const list = await loadAgentWorkflows(storage);
    storage.setItems = items => {
      for (const item of items) {
        storage.values.set(item.key, item.value);
      }
      return Promise.reject(new Error('batch write failed'));
    };

    await expect(saveAgentWorkflows(storage, list)).rejects.toThrow('batch write failed');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([saved]);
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

  it('watches manifest and per-record item keys and invalidates on item change', async () => {
    const workflow: AgentWorkflow = {
      ...baseInput,
      approvedScriptHash: undefined,
      createdAt: 1,
      id: 'wf-1',
      updatedAt: 1,
    };
    const values = new Map<string, unknown>([
      [
        AGENT_WORKFLOWS_STORAGE_KEY,
        {
          metadata: [
            {
              approvedScriptHash: undefined,
              createdAt: 1,
              description: workflow.description,
              id: workflow.id,
              name: workflow.name,
              scopeOrigin: workflow.scopeOrigin,
              updatedAt: 1,
            },
          ],
          revision: 'revision-1',
          version: 1,
        },
      ],
      [workflowItemStoreKey(null, workflow.id), workflow],
    ]);
    const { callbacks, getItem, storage, watch } = createWatchableStorage(values);

    await loadAgentWorkflows(storage);
    expect(watch).toHaveBeenCalledWith(AGENT_WORKFLOWS_STORAGE_KEY, expect.any(Function));
    expect(watch).toHaveBeenCalledWith(
      workflowItemStoreKey(null, workflow.id),
      expect.any(Function)
    );
    expect(getItem).toHaveBeenCalledTimes(2);

    await loadAgentWorkflows(storage);
    expect(getItem).toHaveBeenCalledTimes(2);

    callbacks.get(workflowItemStoreKey(null, workflow.id))?.();
    await loadAgentWorkflows(storage);
    expect(getItem).toHaveBeenCalledTimes(4);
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
    // eslint-disable-next-line vitest/prefer-called-times -- Single-settle read expresses eviction once.
    expect(first?.unwatch).toHaveBeenCalledOnce();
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
    expect(storage.values.has(workflowItemStoreKey('account-a', workflowA.id))).toBe(true);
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

    setAccountScope('account-b');
    await expect(loadAgentWorkflows(storage)).resolves.toStrictEqual([workflowB]);
    // eslint-disable-next-line vitest/prefer-called-times -- A single account switch unwatches the prior scope once.
    expect(unwatch).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledWith(
      `${AGENT_WORKFLOWS_STORAGE_KEY}:account-b`,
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
    const read = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    const values = new Map<string, unknown>();
    const setItem = vi.fn((key: string, value: unknown) => {
      values.set(key, value);
    });
    const storage: AgentWorkflowsStorageArea = {
      getItem: () => {
        readStarted.resolve();
        return read.promise;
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
    read.resolve();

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
