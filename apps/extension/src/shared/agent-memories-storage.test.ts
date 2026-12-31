/* eslint-disable max-lines, promise/prefer-await-to-callbacks, vitest/max-expects, vitest/no-conditional-in-test -- Scoped isolation, migration, rollback, and generation fencing share the storage fixtures, storage mocks branch on keys, and tests assert behavior across multiple transitions. */
import { describe, expect, it, vi } from 'vitest';
import { memoryItemStoreKey, setAccountScope } from './account-scope';
import {
  MAX_MEMORY_COUNT,
  MAX_MEMORY_NOTE_LENGTH,
  MAX_MEMORY_PAGE_TITLE_LENGTH,
  agentMemoryInputSchema,
  sanitizeMemoryPageTitle,
  storedAgentMemoriesSchema,
  storedMemoryIndexSchema,
} from './agent-memories';
import type { AgentMemory, PendingAgentMemoryDraft } from './agent-memories';
import {
  AGENT_MEMORIES_CACHE_MAX_SIZE,
  AGENT_MEMORIES_CACHE_TTL_MS,
  AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY,
  AGENT_MEMORIES_INDEX_STORAGE_KEY,
  AGENT_MEMORIES_STORAGE_KEY,
  AgentMemoryStoreFullError,
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY,
  addAgentMemory,
  clearPendingAgentMemoryDraft,
  deleteAgentMemory,
  invalidateAgentMemoriesCache,
  loadAgentMemories,
  loadAgentMemoryById,
  loadPendingAgentMemoryDraft,
  saveAgentMemories,
  savePendingAgentMemoryDraft,
} from './agent-memories-storage';
import type { AgentMemoriesStorageArea } from './agent-memories-storage';

const createStorage = (): AgentMemoriesStorageArea & {
  values: Map<string, unknown>;
  getItemCalls: string[];
  removeItemCalls: string[];
  setItemCalls: { key: string; value: unknown }[];
} => {
  const values = new Map<string, unknown>();
  const getItemCalls: string[] = [];
  const removeItemCalls: string[] = [];
  const setItemCalls: { key: string; value: unknown }[] = [];

  return {
    getItem: key => {
      getItemCalls.push(key);
      return values.get(key);
    },
    getItemCalls,
    removeItem: key => {
      removeItemCalls.push(key);
      values.delete(key);
    },
    removeItemCalls,
    setItem: (key, value) => {
      setItemCalls.push({ key, value });
      values.set(key, value);
    },
    setItemCalls,
    values,
  };
};

const baseInput = {
  createdAt: 1_700_000_000_000,
  pageTitle: 'Example',
  pageUrl: 'https://example.com/path',
  text: 'selected text',
};

describe('agent memories storage', () => {
  it('loads an empty list for missing or malformed storage and drops invalid entries', async () => {
    const storage = createStorage();
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);

    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, { wrong: true });
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);

    const valid: AgentMemory = {
      ...baseInput,
      id: 'keep-me',
    };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [
      valid,
      { id: '', text: 'bad' },
      { ...valid, id: 'note-too-long', note: 'n'.repeat(MAX_MEMORY_NOTE_LENGTH + 1) },
    ]);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([valid]);
  });

  it('normalizes legacy stored page titles without dropping the memory', async () => {
    const storage = createStorage();
    const legacyTitle = `\u202E  Legacy\u0007\nTitle  ${'t'.repeat(250)}`;
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [
      { ...baseInput, id: 'legacy', pageTitle: legacyTitle },
    ]);

    const loaded = await loadAgentMemories(storage);

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe('legacy');
    expect(loaded[0]?.pageTitle).toBe(sanitizeMemoryPageTitle(legacyTitle));
    expect(loaded[0]?.pageTitle).toHaveLength(MAX_MEMORY_PAGE_TITLE_LENGTH);
    expect(loaded[0]?.pageTitle).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  it('sanitizes page titles when adding a memory and saving a pending draft', async () => {
    const storage = createStorage();
    const rawTitle = `\u202EDraft\u0007  Title ${'x'.repeat(250)}`;
    const saved = await addAgentMemory(storage, { ...baseInput, pageTitle: rawTitle });
    expect(saved.pageTitle).toBe(sanitizeMemoryPageTitle(rawTitle));
    expect(saved.pageTitle).toHaveLength(MAX_MEMORY_PAGE_TITLE_LENGTH);

    await savePendingAgentMemoryDraft(storage, {
      createdAt: 1,
      pageTitle: rawTitle,
      pageUrl: 'https://example.com',
      text: 'pending',
    });
    const loadedDraft = await loadPendingAgentMemoryDraft(storage);
    expect(loadedDraft?.pageTitle).toBe(sanitizeMemoryPageTitle(rawTitle));
    expect(loadedDraft?.pageTitle).toHaveLength(MAX_MEMORY_PAGE_TITLE_LENGTH);
  });

  it('assigns id, copies createdAt, and trims blank notes', async () => {
    const storage = createStorage();
    const saved = await addAgentMemory(storage, {
      ...baseInput,
      note: '  keep me  ',
    });

    expect(saved.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(saved.createdAt).toBe(baseInput.createdAt);
    expect(saved.note).toBe('keep me');

    const blankNote = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 1,
      note: '   ',
      text: 'second',
    });
    expect(blankNote).not.toHaveProperty('note');
  });

  it('enforces the note length cap at the schema boundary', async () => {
    const storage = createStorage();

    expect(() =>
      agentMemoryInputSchema.parse({
        ...baseInput,
        note: 'n'.repeat(MAX_MEMORY_NOTE_LENGTH + 1),
      })
    ).toThrow(/too_big|max/i);

    const atCap = await addAgentMemory(storage, {
      ...baseInput,
      note: 'n'.repeat(MAX_MEMORY_NOTE_LENGTH),
      text: 'third',
    });
    expect(atCap.note).toHaveLength(MAX_MEMORY_NOTE_LENGTH);

    await expect(
      addAgentMemory(storage, {
        ...baseInput,
        note: 'n'.repeat(MAX_MEMORY_NOTE_LENGTH + 1),
        text: 'fail',
      })
    ).rejects.toThrow(/too_big|max/i);
  });

  it('throws AgentMemoryStoreFullError at the 200-memory cap', async () => {
    const storage = createStorage();
    const full: AgentMemory[] = Array.from({ length: MAX_MEMORY_COUNT }, (_unused, index) => ({
      ...baseInput,
      createdAt: index,
      id: `id-${index}`,
      text: `text ${index}`,
    }));
    await saveAgentMemories(storage, full);

    await expect(addAgentMemory(storage, baseInput)).rejects.toBeInstanceOf(
      AgentMemoryStoreFullError
    );
    await expect(addAgentMemory(storage, baseInput)).rejects.toMatchObject({
      name: 'AgentMemoryStoreFullError',
    });
  });

  it('deletes by id and round-trips pending drafts', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    const second = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 1,
      text: 'second',
    });

    await deleteAgentMemory(storage, first.id);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([second]);

    const draft: PendingAgentMemoryDraft = {
      createdAt: 99,
      pageTitle: 'Draft page',
      pageUrl: 'https://example.com/draft',
      text: 'pending selection',
      truncated: true,
    };
    await savePendingAgentMemoryDraft(storage, draft);
    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toStrictEqual(draft);

    const replacement: PendingAgentMemoryDraft = {
      createdAt: 100,
      pageTitle: 'Next',
      pageUrl: 'https://example.com/next',
      text: 'replacement',
    };
    await savePendingAgentMemoryDraft(storage, replacement);
    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toStrictEqual(replacement);

    await clearPendingAgentMemoryDraft(storage);
    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toBeUndefined();
  });

  it('returns undefined and clears an invalid pending draft', async () => {
    const storage = createStorage();
    storage.values.set(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, { bad: true });

    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toBeUndefined();
    expect(storage.values.has(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY)).toBe(false);
  });

  it('stores a compact index without memory payloads', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    const second = await addAgentMemory(storage, { ...baseInput, text: 'second' });

    const index = storedMemoryIndexSchema.parse(
      storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)
    );
    expect(index.ids).toStrictEqual([first.id, second.id]);
    expect(index.revision).toBeTypeOf('string');
    expect(storage.values.get(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY)).toBe(index.revision);
    expect(storage.values.get(memoryItemStoreKey(null, first.id))).toStrictEqual(first);
    expect(storage.values.get(memoryItemStoreKey(null, second.id))).toStrictEqual(second);
  });

  it('adds and deletes single records without rewriting sibling payloads', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    const second = await addAgentMemory(storage, { ...baseInput, text: 'second' });
    const siblingRaw = storage.values.get(memoryItemStoreKey(null, first.id));

    storage.setItemCalls.length = 0;
    storage.removeItemCalls.length = 0;
    const third = await addAgentMemory(storage, { ...baseInput, text: 'third' });

    const addedKeys = storage.setItemCalls.map(call => call.key);
    expect(addedKeys).toHaveLength(3);
    expect(addedKeys).toContain(memoryItemStoreKey(null, third.id));
    expect(addedKeys).toContain(AGENT_MEMORIES_INDEX_STORAGE_KEY);
    expect(addedKeys).toContain(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
    expect(addedKeys).not.toContain(memoryItemStoreKey(null, first.id));
    expect(addedKeys).not.toContain(memoryItemStoreKey(null, second.id));
    expect(addedKeys).not.toContain(AGENT_MEMORIES_STORAGE_KEY);
    expect(storage.values.get(memoryItemStoreKey(null, first.id))).toBe(siblingRaw);

    storage.setItemCalls.length = 0;
    storage.removeItemCalls.length = 0;
    await deleteAgentMemory(storage, second.id);

    expect(storage.removeItemCalls).toContain(memoryItemStoreKey(null, second.id));
    const deletedWriteKeys = storage.setItemCalls.map(call => call.key);
    expect(deletedWriteKeys).toContain(AGENT_MEMORIES_INDEX_STORAGE_KEY);
    expect(deletedWriteKeys).toContain(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);
    expect(deletedWriteKeys).not.toContain(memoryItemStoreKey(null, first.id));
    expect(deletedWriteKeys).not.toContain(memoryItemStoreKey(null, third.id));
    expect(storage.values.get(memoryItemStoreKey(null, first.id))).toBe(siblingRaw);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([first, third]);
  });

  it('migrates a legacy array blob on first add and removes the legacy key', async () => {
    const storage = createStorage();
    const legacyFirst: AgentMemory = { ...baseInput, id: 'legacy-first' };
    const legacySecond: AgentMemory = { ...baseInput, id: 'legacy-second', text: 'second' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [legacyFirst, legacySecond]);

    await expect(loadAgentMemoryById(storage, 'legacy-first')).resolves.toStrictEqual(legacyFirst);

    const added = await addAgentMemory(storage, { ...baseInput, text: 'third' });
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(storage.values.get(memoryItemStoreKey(null, 'legacy-first'))).toStrictEqual(legacyFirst);
    expect(storage.values.get(memoryItemStoreKey(null, 'legacy-second'))).toStrictEqual(
      legacySecond
    );
    expect(storage.values.get(memoryItemStoreKey(null, added.id))).toStrictEqual(added);
    const index = storedMemoryIndexSchema.parse(
      storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)
    );
    expect(index.ids).toStrictEqual(['legacy-first', 'legacy-second', added.id]);
    expect(storage.values.get(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY)).toBe(index.revision);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([
      legacyFirst,
      legacySecond,
      added,
    ]);
  });

  it('migrates a legacy array blob on delete and keeps the remaining records', async () => {
    const storage = createStorage();
    const legacyFirst: AgentMemory = { ...baseInput, id: 'legacy-first' };
    const legacySecond: AgentMemory = { ...baseInput, id: 'legacy-second', text: 'second' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [legacyFirst, legacySecond]);

    await deleteAgentMemory(storage, 'legacy-first');

    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(storage.values.has(memoryItemStoreKey(null, 'legacy-first'))).toBe(false);
    expect(storage.values.get(memoryItemStoreKey(null, 'legacy-second'))).toStrictEqual(
      legacySecond
    );
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([legacySecond]);
  });

  it('loads one memory by id from its single record key without scanning storage', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    const second = await addAgentMemory(storage, { ...baseInput, text: 'second' });
    invalidateAgentMemoriesCache(storage);
    storage.getItemCalls.length = 0;

    await expect(loadAgentMemoryById(storage, second.id)).resolves.toStrictEqual(second);
    expect(storage.getItemCalls).toStrictEqual([memoryItemStoreKey(null, second.id)]);
    expect(storage.getItemCalls).not.toContain(AGENT_MEMORIES_STORAGE_KEY);
    expect(storage.getItemCalls).not.toContain(AGENT_MEMORIES_INDEX_STORAGE_KEY);
    expect(first.id).not.toBe(second.id);
  });

  it('does not revalidate the full legacy array on single-record mutations', async () => {
    const storage = createStorage();
    const safeParse = vi.spyOn(storedAgentMemoriesSchema, 'safeParse');
    try {
      const added = await addAgentMemory(storage, baseInput);
      expect(safeParse).not.toHaveBeenCalled();

      safeParse.mockClear();
      await deleteAgentMemory(storage, added.id);
      expect(safeParse).not.toHaveBeenCalled();
    } finally {
      safeParse.mockRestore();
    }
  });

  it('does not trust an index whose revision marker does not match', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    storage.values.set(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY, 'stale-revision');

    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);
    await expect(loadAgentMemoryById(storage, first.id)).resolves.toStrictEqual(first);
  });

  it('falls through to the record key when a cached watchable list misses the id', async () => {
    const memory: AgentMemory = { ...baseInput, id: 'memory-1' };
    const values = new Map<string, unknown>([
      [AGENT_MEMORIES_INDEX_STORAGE_KEY, { ids: ['memory-1'], revision: 'current' }],
      [AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY, 'stale-revision'],
      [AGENT_MEMORIES_STORAGE_KEY, []],
      [memoryItemStoreKey(null, 'memory-1'), memory],
    ]);
    const { storage } = createWatchableStorage(values);

    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);
    await expect(loadAgentMemoryById(storage, 'memory-1')).resolves.toStrictEqual(memory);
  });

  it('rolls back touched records and index when a write fails', async () => {
    const storage = createStorage();
    const first = await addAgentMemory(storage, baseInput);
    const originalIndex = storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY);
    const originalRevision = storage.values.get(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY);

    const setItem = storage.setItem.bind(storage);
    let failIndexWrite = true;
    storage.setItem = (key, value) => {
      if (key === AGENT_MEMORIES_INDEX_STORAGE_KEY && failIndexWrite) {
        failIndexWrite = false;
        throw new Error('index write failed');
      }
      void setItem(key, value);
    };

    await expect(addAgentMemory(storage, { ...baseInput, text: 'failing' })).rejects.toThrow(
      'index write failed'
    );
    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(originalIndex);
    expect(storage.values.get(AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY)).toBe(originalRevision);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([first]);
  });

  it('rolls back a write when the account switches mid-write', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      const setItem = storage.setItem.bind(storage);
      let switched = false;
      storage.setItem = (key, value) => {
        void setItem(key, value);
        if (!switched && key === `${AGENT_MEMORIES_INDEX_REVISION_STORAGE_KEY}:account-a`) {
          switched = true;
          setAccountScope('account-b');
        }
      };

      await addAgentMemory(storage, baseInput);
      expect(switched).toBe(true);
      expect([...storage.values.keys()].filter(key => key.includes('account-a'))).toStrictEqual([]);
      expect([...storage.values.keys()].filter(key => key.includes('account-b'))).toStrictEqual([]);
      expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
      expect(storage.values.has(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toBe(false);
    } finally {
      setAccountScope(null);
    }
  });

  it('isolates memories per account', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      const accountAMemory = await addAgentMemory(storage, baseInput);

      setAccountScope('account-b');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);

      const accountBMemory = await addAgentMemory(storage, {
        ...baseInput,
        text: 'account b text',
      });
      expect(storage.values.get(memoryItemStoreKey('account-a', accountAMemory.id))).toStrictEqual(
        accountAMemory
      );
      expect(storage.values.get(memoryItemStoreKey('account-b', accountBMemory.id))).toStrictEqual(
        accountBMemory
      );
      expect(storage.values.has('local:kiloAgentMemories:account-a')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories:account-b')).toBe(false);

      setAccountScope('account-a');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([accountAMemory]);
      expect(accountBMemory.id).not.toBe(accountAMemory.id);
    } finally {
      setAccountScope(null);
    }
  });

  it('isolates pending drafts per account', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      const draftA: PendingAgentMemoryDraft = {
        createdAt: 1,
        pageTitle: 'A draft',
        pageUrl: 'https://example.com/a',
        text: 'a selection',
      };
      await savePendingAgentMemoryDraft(storage, draftA);
      expect(storage.values.get('local:kiloPendingAgentMemoryDraft:account-a')).toStrictEqual(
        draftA
      );

      setAccountScope('account-b');
      await expect(loadPendingAgentMemoryDraft(storage)).resolves.toBeUndefined();
      const draftB: PendingAgentMemoryDraft = {
        createdAt: 2,
        pageTitle: 'B draft',
        pageUrl: 'https://example.com/b',
        text: 'b selection',
      };
      await savePendingAgentMemoryDraft(storage, draftB);
      expect(storage.values.get('local:kiloPendingAgentMemoryDraft:account-b')).toStrictEqual(
        draftB
      );

      setAccountScope('account-a');
      await expect(loadPendingAgentMemoryDraft(storage)).resolves.toStrictEqual(draftA);
      expect(storage.values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    } finally {
      setAccountScope(null);
    }
  });

  it('discards an in-flight memory read when the account switches', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      await addAgentMemory(storage, baseInput);

      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();

      const getItem = storage.getItem.bind(storage);
      storage.getItem = async key => {
        started.resolve();
        await gate.promise;
        return getItem(key);
      };

      const load = loadAgentMemories(storage);
      await started.promise;
      setAccountScope('account-b');
      gate.resolve();

      await expect(load).resolves.toStrictEqual([]);
    } finally {
      setAccountScope(null);
    }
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
    const storage: AgentMemoriesStorageArea = {
      getItem: key => getItem(key),
      removeItem: key => {
        values.delete(key);
      },
      setItem: (key, value) => {
        setItem(key, value);
      },
      watch: (key, callback) => watch(key, callback),
    };
    return { callbacks, getItem, storage, unwatch, watch };
  };

  it('reuses one watchable snapshot for repeated reads and O(1) id lookups until invalidated', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const cachedMemory: AgentMemory = { ...baseInput, id: 'cached' };
      const values = new Map<string, unknown>([[AGENT_MEMORIES_STORAGE_KEY, [cachedMemory]]]);
      const { callbacks, getItem, storage } = createWatchableStorage(values);

      const firstLoad = await loadAgentMemories(storage);
      const secondLoad = await loadAgentMemories(storage);
      expect(firstLoad).toStrictEqual([cachedMemory]);
      expect(secondLoad).toBe(firstLoad);
      await expect(loadAgentMemoryById(storage, 'cached')).resolves.toStrictEqual(cachedMemory);
      // Index read plus legacy array read, reused for repeated reads and id lookups.
      // eslint-disable-next-line vitest/prefer-called-times -- Exact read count proves the cache is shared.
      expect(getItem).toHaveBeenCalledTimes(2);

      callbacks.get(AGENT_MEMORIES_STORAGE_KEY)?.();
      await loadAgentMemories(storage);
      // eslint-disable-next-line vitest/prefer-called-times -- Invalidation forces one fresh reload.
      expect(getItem).toHaveBeenCalledTimes(4);

      invalidateAgentMemoriesCache(storage);
      await loadAgentMemories(storage);
      // eslint-disable-next-line vitest/prefer-called-times -- Explicit invalidation forces one fresh reload.
      expect(getItem).toHaveBeenCalledTimes(6);

      now.mockReturnValue(1_000_000 + AGENT_MEMORIES_CACHE_TTL_MS + 1);
      await loadAgentMemories(storage);
      // eslint-disable-next-line vitest/prefer-called-times -- TTL expiry forces one fresh reload.
      expect(getItem).toHaveBeenCalledTimes(8);
    } finally {
      now.mockRestore();
    }
  });

  it('clears cached by-id lookups when the cached list is refreshed', async () => {
    const values = new Map<string, unknown>();
    const { storage } = createWatchableStorage(values);
    const created = await addAgentMemory(storage, baseInput);
    const updated: AgentMemory = { ...created, text: 'updated' };

    await expect(loadAgentMemoryById(storage, created.id)).resolves.toStrictEqual(created);
    values.set(memoryItemStoreKey(null, created.id), updated);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([updated]);
    await expect(loadAgentMemoryById(storage, created.id)).resolves.toStrictEqual(updated);
  });

  it('invalidates snapshot cache on local memory mutations', async () => {
    // Watchable storage would serve the cached snapshot without local invalidation because setItem does not fire watchers.
    const { storage } = createWatchableStorage(new Map<string, unknown>());
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);

    const added = await addAgentMemory(storage, baseInput);
    await expect(loadAgentMemoryById(storage, added.id)).resolves.toStrictEqual(added);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([added]);

    await deleteAgentMemory(storage, added.id);
    await expect(loadAgentMemoryById(storage, added.id)).resolves.toBeUndefined();
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);

    const replacement: AgentMemory = { ...baseInput, id: 'replacement' };
    await saveAgentMemories(storage, [replacement]);
    await expect(loadAgentMemoryById(storage, 'replacement')).resolves.toStrictEqual(replacement);
  });

  it('does not commit a stale in-flight snapshot read after invalidation', async () => {
    // Watchable storage serves a committed stale snapshot without re-reading, so the fence must block the commit.
    const stale: AgentMemory = { ...baseInput, id: 'stale' };
    const fresh: AgentMemory = { ...baseInput, id: 'fresh' };
    const values = new Map<string, unknown>([[AGENT_MEMORIES_STORAGE_KEY, [stale]]]);
    const { storage } = createWatchableStorage(values);

    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const read = storage.getItem.bind(storage);
    let legacyReads = 0;
    storage.getItem = async key => {
      const value = await read(key);
      if (key === AGENT_MEMORIES_STORAGE_KEY) {
        legacyReads += 1;
        if (legacyReads === 1) {
          started.resolve();
          await gate.promise;
        }
      }
      return value;
    };

    const load = loadAgentMemories(storage);
    await started.promise;
    invalidateAgentMemoriesCache(storage);
    values.set(AGENT_MEMORIES_STORAGE_KEY, [fresh]);
    gate.resolve();
    await expect(load).resolves.toStrictEqual([stale]);

    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([fresh]);
  });

  it('invalidates cached snapshots and rewires watchers on account switch', async () => {
    try {
      setAccountScope('account-a');
      const accountAMemory: AgentMemory = { ...baseInput, id: 'a-memory' };
      const accountBMemory: AgentMemory = { ...baseInput, id: 'b-memory', text: 'b text' };
      const values = new Map<string, unknown>([
        ['local:kiloAgentMemories:account-a', [accountAMemory]],
        ['local:kiloAgentMemories:account-b', [accountBMemory]],
      ]);
      const { getItem, storage, unwatch, watch } = createWatchableStorage(values);

      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([accountAMemory]);
      expect(watch).toHaveBeenCalledWith('local:kiloAgentMemories:account-a', expect.any(Function));
      expect(watch).toHaveBeenCalledWith(
        'local:kiloAgentMemoriesIndex:account-a',
        expect.any(Function)
      );

      setAccountScope('account-b');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([accountBMemory]);
      // Three watched keys per account share the fixture's unwatch spy.
      // eslint-disable-next-line vitest/prefer-called-times -- Single watcher teardown is the assertion.
      expect(unwatch).toHaveBeenCalledTimes(3);
      expect(watch).toHaveBeenCalledWith('local:kiloAgentMemories:account-b', expect.any(Function));
      expect(watch).toHaveBeenCalledWith(
        'local:kiloAgentMemoriesIndex:account-b',
        expect.any(Function)
      );
      // Index plus legacy read for each account load.
      // eslint-disable-next-line vitest/prefer-called-times -- Exact read count proves account cache isolation.
      expect(getItem).toHaveBeenCalledTimes(4);
    } finally {
      setAccountScope(null);
    }
  });

  it('bounds the number of cached storage areas and unwatches evicted entries', async () => {
    const storages = Array.from({ length: AGENT_MEMORIES_CACHE_MAX_SIZE + 1 }, (_unused, index) =>
      createWatchableStorage(
        new Map<string, unknown>([
          [
            AGENT_MEMORIES_STORAGE_KEY,
            [{ ...baseInput, id: `memory-${index}`, text: `text ${index}` }],
          ],
        ])
      )
    );

    for (const item of storages.slice(0, AGENT_MEMORIES_CACHE_MAX_SIZE)) {
      // eslint-disable-next-line no-await-in-loop -- Cache eviction order depends on sequential access.
      await loadAgentMemories(item.storage);
    }

    // Touch the oldest cached storage so LRU refreshes it instead of evicting it first.
    await loadAgentMemories(storages[0]!.storage);

    await loadAgentMemories(storages[AGENT_MEMORIES_CACHE_MAX_SIZE]!.storage);

    // The evicted entry tears down its three watched keys.
    // eslint-disable-next-line vitest/prefer-called-times -- The untouched oldest entry unwatches exactly once per key.
    expect(storages[1]?.unwatch).toHaveBeenCalledTimes(3);
    expect(storages[0]?.unwatch).not.toHaveBeenCalled();
    expect(storages.at(-1)?.unwatch).not.toHaveBeenCalled();
  });

  it('does not persist an in-flight add when the account switches', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');

      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const getItem = storage.getItem.bind(storage);
      storage.getItem = async key => {
        started.resolve();
        await gate.promise;
        return getItem(key);
      };

      const add = addAgentMemory(storage, baseInput);
      await started.promise;
      setAccountScope('account-b');
      gate.resolve();
      await add;

      expect(storage.values.has('local:kiloAgentMemories:account-a')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories:account-b')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
      expect([...storage.values.keys()].filter(key => key.includes('account-a'))).toStrictEqual([]);
      expect([...storage.values.keys()].filter(key => key.includes('account-b'))).toStrictEqual([]);
    } finally {
      setAccountScope(null);
    }
  });
});
