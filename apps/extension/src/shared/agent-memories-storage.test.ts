/* eslint-disable max-lines, promise/prefer-await-to-callbacks, vitest/max-expects, vitest/no-conditional-in-test -- Scoped isolation, migration, and generation fencing share the storage fixtures, storage mocks branch on keys, and tests assert cache invalidation across multiple transitions. */
import { describe, expect, it, vi } from 'vitest';
import { memoryItemStoreKey, setAccountScope } from './account-scope';
import {
  MAX_MEMORY_COUNT,
  MAX_MEMORY_NOTE_LENGTH,
  MAX_MEMORY_PAGE_TITLE_LENGTH,
  agentMemoryInputSchema,
  sanitizeMemoryPageTitle,
  storedAgentMemoriesSchema,
} from './agent-memories';
import type { AgentMemory, PendingAgentMemoryDraft } from './agent-memories';
import {
  AGENT_MEMORIES_CACHE_MAX_SIZE,
  AGENT_MEMORIES_CACHE_TTL_MS,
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

  it('writes only the new item key and compact index in steady state without revalidating the list', async () => {
    const storage = createStorage();
    const initial: AgentMemory[] = [
      { ...baseInput, id: 'existing-1', text: 'one' },
      { ...baseInput, id: 'existing-2', text: 'two' },
    ];
    await saveAgentMemories(storage, initial);
    const writtenKeys: string[] = [];
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (key, value) => {
      writtenKeys.push(key);
      return setItem(key, value);
    };
    const safeParse = vi.spyOn(storedAgentMemoriesSchema, 'safeParse');
    try {
      const added = await addAgentMemory(storage, baseInput);

      expect(safeParse).not.toHaveBeenCalled();
      expect(writtenKeys).toStrictEqual([
        memoryItemStoreKey(null, added.id),
        AGENT_MEMORIES_INDEX_STORAGE_KEY,
      ]);
      expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
      expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual([
        'existing-1',
        'existing-2',
        added.id,
      ]);

      writtenKeys.length = 0;
      const removeItem = storage.removeItem.bind(storage);
      const removedKeys: string[] = [];
      storage.removeItem = key => {
        removedKeys.push(key);
        return removeItem(key);
      };
      await deleteAgentMemory(storage, added.id);

      expect(safeParse).not.toHaveBeenCalled();
      expect(writtenKeys).toStrictEqual([AGENT_MEMORIES_INDEX_STORAGE_KEY]);
      expect(removedKeys).toStrictEqual([memoryItemStoreKey(null, added.id)]);
    } finally {
      safeParse.mockRestore();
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
      expect(storage.values.get('local:kiloAgentMemoriesIndex:account-a')).toStrictEqual([
        accountAMemory.id,
      ]);
      expect(storage.values.get('local:kiloAgentMemoriesIndex:account-b')).toStrictEqual([
        accountBMemory.id,
      ]);
      expect(storage.values.get(memoryItemStoreKey('account-a', accountAMemory.id))).toStrictEqual(
        accountAMemory
      );
      expect(storage.values.get(memoryItemStoreKey('account-b', accountBMemory.id))).toStrictEqual(
        accountBMemory
      );
      expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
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
      storage.getItem = async () => {
        started.resolve();
        await gate.promise;
        return getItem('local:kiloAgentMemories:account-a');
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
    const removeItem = vi.fn((key: string) => {
      values.delete(key);
    });
    const storage: AgentMemoriesStorageArea = {
      getItem: key => getItem(key),
      removeItem: key => {
        removeItem(key);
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

      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([cachedMemory]);
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([cachedMemory]);
      await expect(loadAgentMemoryById(storage, 'cached')).resolves.toStrictEqual(cachedMemory);
      // eslint-disable-next-line vitest/prefer-called-times -- Repeated reads share one index + legacy load.
      expect(getItem).toHaveBeenCalledTimes(2);

      callbacks.get(AGENT_MEMORIES_STORAGE_KEY)?.();
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(4);

      invalidateAgentMemoriesCache(storage);
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(6);

      now.mockReturnValue(1_000_000 + AGENT_MEMORIES_CACHE_TTL_MS + 1);
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(8);
    } finally {
      now.mockRestore();
    }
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
    let reads = 0;
    storage.getItem = async key => {
      reads += 1;
      const value = await read(key);
      if (key === AGENT_MEMORIES_STORAGE_KEY) {
        started.resolve();
        await gate.promise;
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
    expect(reads).toBe(4);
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
      expect(watch).toHaveBeenCalledWith(
        'local:kiloAgentMemoriesIndex:account-a',
        expect.any(Function)
      );
      expect(watch).toHaveBeenCalledWith('local:kiloAgentMemories:account-a', expect.any(Function));

      setAccountScope('account-b');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([accountBMemory]);
      // eslint-disable-next-line vitest/prefer-called-times -- Both watchers for the previous account are torn down.
      expect(unwatch).toHaveBeenCalledTimes(2);
      expect(watch).toHaveBeenCalledWith(
        'local:kiloAgentMemoriesIndex:account-b',
        expect.any(Function)
      );
      expect(watch).toHaveBeenCalledWith('local:kiloAgentMemories:account-b', expect.any(Function));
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

    // eslint-disable-next-line vitest/prefer-called-times -- The untouched oldest entry unwatches both keys.
    expect(storages[1]?.unwatch).toHaveBeenCalledTimes(2);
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
      storage.getItem = async () => {
        started.resolve();
        await gate.promise;
        return getItem('local:kiloAgentMemories:account-a');
      };

      const add = addAgentMemory(storage, baseInput);
      await started.promise;
      setAccountScope('account-b');
      gate.resolve();
      await add;

      expect(storage.values.has('local:kiloAgentMemories:account-a')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories:account-b')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemoriesIndex:account-a')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemoriesIndex:account-b')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
    } finally {
      setAccountScope(null);
    }
  });

  it('stores each memory under its own item key and keeps an ordered compact index', async () => {
    const storage = createStorage();
    const memories: AgentMemory[] = [
      { ...baseInput, id: 'first', text: 'first text' },
      { ...baseInput, id: 'second', note: 'note', text: 'second text' },
    ];

    await saveAgentMemories(storage, memories);

    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(['first', 'second']);
    expect(storage.values.get(memoryItemStoreKey(null, 'first'))).toStrictEqual(memories[0]);
    expect(storage.values.get(memoryItemStoreKey(null, 'second'))).toStrictEqual(memories[1]);
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual(memories);
    await expect(loadAgentMemoryById(storage, 'second')).resolves.toStrictEqual(memories[1]);
  });

  it('migrates legacy array blobs to per-record keys and index on first add and delete', async () => {
    const storage = createStorage();
    const legacy: AgentMemory[] = [
      { ...baseInput, id: 'legacy-1', text: 'one' },
      { ...baseInput, id: 'legacy-2', text: 'two' },
    ];
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, legacy);

    const added = await addAgentMemory(storage, { ...baseInput, text: 'three' });

    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual([
      'legacy-1',
      'legacy-2',
      added.id,
    ]);
    expect(storage.values.get(memoryItemStoreKey(null, 'legacy-1'))).toStrictEqual(legacy[0]);
    expect(storage.values.get(memoryItemStoreKey(null, 'legacy-2'))).toStrictEqual(legacy[1]);
    expect(storage.values.get(memoryItemStoreKey(null, added.id))).toStrictEqual(added);

    const deleteStorage = createStorage();
    deleteStorage.values.set(AGENT_MEMORIES_STORAGE_KEY, legacy);
    await deleteAgentMemory(deleteStorage, 'legacy-1');

    expect(deleteStorage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(deleteStorage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(['legacy-2']);
    expect(deleteStorage.values.has(memoryItemStoreKey(null, 'legacy-1'))).toBe(false);
    expect(deleteStorage.values.get(memoryItemStoreKey(null, 'legacy-2'))).toStrictEqual(legacy[1]);
  });

  it('loads a record with a single per-record read on cache miss and falls back to legacy only without an index', async () => {
    const storage = createStorage();
    const memories: AgentMemory[] = [
      { ...baseInput, id: 'first', text: 'one' },
      { ...baseInput, id: 'second', text: 'two' },
    ];
    await saveAgentMemories(storage, memories);
    const getItem = vi.spyOn(storage, 'getItem');

    invalidateAgentMemoriesCache(storage);
    await expect(loadAgentMemoryById(storage, 'second')).resolves.toStrictEqual(memories[1]);
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      memoryItemStoreKey(null, 'second'),
    ]);

    getItem.mockClear();
    invalidateAgentMemoriesCache(storage);
    await expect(loadAgentMemoryById(storage, 'missing')).resolves.toBeUndefined();
    expect(getItem.mock.calls.map(([key]) => key)).toStrictEqual([
      memoryItemStoreKey(null, 'missing'),
      AGENT_MEMORIES_INDEX_STORAGE_KEY,
    ]);

    const legacyStorage = createStorage();
    legacyStorage.values.set(AGENT_MEMORIES_STORAGE_KEY, memories);
    const legacyGetItem = vi.spyOn(legacyStorage, 'getItem');
    await expect(loadAgentMemoryById(legacyStorage, 'first')).resolves.toStrictEqual(memories[0]);
    expect(legacyGetItem.mock.calls.map(([key]) => key)).toStrictEqual([
      memoryItemStoreKey(null, 'first'),
      AGENT_MEMORIES_INDEX_STORAGE_KEY,
      AGENT_MEMORIES_STORAGE_KEY,
    ]);
  });

  it('updates the compact index before removing the deleted per-record key', async () => {
    const storage = createStorage();
    const memories: AgentMemory[] = [
      { ...baseInput, id: 'first', text: 'one' },
      { ...baseInput, id: 'second', text: 'two' },
    ];
    await saveAgentMemories(storage, memories);
    const events: string[] = [];
    const setItem = storage.setItem.bind(storage);
    const removeItem = storage.removeItem.bind(storage);
    storage.setItem = (key, value) => {
      events.push(`set:${key}`);
      return setItem(key, value);
    };
    storage.removeItem = key => {
      events.push(`remove:${key}`);
      return removeItem(key);
    };

    await deleteAgentMemory(storage, 'first');

    expect(events).toStrictEqual([
      `set:${AGENT_MEMORIES_INDEX_STORAGE_KEY}`,
      `remove:${memoryItemStoreKey(null, 'first')}`,
    ]);
    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(['second']);
  });

  it('does not resurrect an expired snapshot after a per-record lookup', async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const original: AgentMemory = { ...baseInput, id: 'first', text: 'old text' };
      const updated: AgentMemory = { ...baseInput, id: 'first', text: 'new text' };
      const { storage } = createWatchableStorage(
        new Map<string, unknown>([
          [AGENT_MEMORIES_INDEX_STORAGE_KEY, ['first']],
          [memoryItemStoreKey(null, 'first'), original],
        ])
      );

      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([original]);
      now.mockReturnValue(1_000_000 + AGENT_MEMORIES_CACHE_TTL_MS + 1);
      await storage.setItem(memoryItemStoreKey(null, 'first'), updated);

      await expect(loadAgentMemoryById(storage, 'first')).resolves.toStrictEqual(updated);
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([updated]);
    } finally {
      now.mockRestore();
    }
  });

  it('watches both the compact index and legacy keys for cache invalidation', async () => {
    const { callbacks, getItem, storage } = createWatchableStorage(new Map());
    await loadAgentMemories(storage);
    expect([...callbacks.keys()].toSorted()).toStrictEqual(
      [AGENT_MEMORIES_INDEX_STORAGE_KEY, AGENT_MEMORIES_STORAGE_KEY].toSorted()
    );

    callbacks.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)?.();
    await loadAgentMemories(storage);
    expect(getItem).toHaveBeenCalledTimes(4);
  });

  it('rolls back a legacy migration when the index write fails', async () => {
    const storage = createStorage();
    const legacy: AgentMemory[] = [
      { ...baseInput, id: 'legacy-1', text: 'one' },
      { ...baseInput, id: 'legacy-2', text: 'two' },
    ];
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, legacy);
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (key, value) => {
      if (key === AGENT_MEMORIES_INDEX_STORAGE_KEY) {
        throw new Error('index write failed');
      }
      return setItem(key, value);
    };

    await expect(addAgentMemory(storage, { ...baseInput, text: 'three' })).rejects.toThrow(
      'index write failed'
    );

    expect(storage.values.get(AGENT_MEMORIES_STORAGE_KEY)).toStrictEqual(legacy);
    expect(storage.values.has(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toBe(false);
    expect(
      [...storage.values.keys()].filter(key => key.includes('kiloAgentMemoryItem'))
    ).toStrictEqual([]);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual(legacy);
  });

  it('rolls back a legacy migration when legacy cleanup fails so a retry does not duplicate', async () => {
    const storage = createStorage();
    const legacy: AgentMemory[] = [{ ...baseInput, id: 'legacy-1', text: 'one' }];
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, legacy);
    const removeItem = storage.removeItem.bind(storage);
    let failCleanup = true;
    storage.removeItem = key => {
      if (key === AGENT_MEMORIES_STORAGE_KEY && failCleanup) {
        failCleanup = false;
        throw new Error('cleanup failed');
      }
      return removeItem(key);
    };

    await expect(addAgentMemory(storage, { ...baseInput, text: 'two' })).rejects.toThrow(
      'cleanup failed'
    );
    expect(storage.values.get(AGENT_MEMORIES_STORAGE_KEY)).toStrictEqual(legacy);
    expect(storage.values.has(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toBe(false);
    expect(
      [...storage.values.keys()].filter(key => key.includes('kiloAgentMemoryItem'))
    ).toStrictEqual([]);

    const added = await addAgentMemory(storage, { ...baseInput, text: 'two' });
    const loaded = await loadAgentMemories(storage);
    expect(loaded.map(memory => memory.text)).toStrictEqual(['one', 'two']);
    expect(loaded.filter(memory => memory.id === added.id)).toHaveLength(1);
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
  });

  it('serializes concurrent writes so none are lost', async () => {
    const storage = createStorage();
    const getItem = storage.getItem.bind(storage);
    const setItem = storage.setItem.bind(storage);
    storage.getItem = async key => {
      await Promise.resolve();
      return getItem(key);
    };
    storage.setItem = async (key, value) => {
      await Promise.resolve();
      return setItem(key, value);
    };

    const [first, second] = await Promise.all([
      addAgentMemory(storage, { ...baseInput, text: 'first' }),
      addAgentMemory(storage, { ...baseInput, text: 'second' }),
    ]);

    const loaded = await loadAgentMemories(storage);
    expect(loaded.map(memory => memory.id).toSorted()).toStrictEqual(
      [first.id, second.id].toSorted()
    );
  });

  it('rolls back a delete when record removal fails', async () => {
    const storage = createStorage();
    const memories: AgentMemory[] = [
      { ...baseInput, id: 'first', text: 'one' },
      { ...baseInput, id: 'second', text: 'two' },
    ];
    await saveAgentMemories(storage, memories);
    const removeItem = storage.removeItem.bind(storage);
    storage.removeItem = key => {
      if (key === memoryItemStoreKey(null, 'first')) {
        throw new Error('record removal failed');
      }
      return removeItem(key);
    };

    await expect(deleteAgentMemory(storage, 'first')).rejects.toThrow('record removal failed');

    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(['first', 'second']);
    expect(storage.values.get(memoryItemStoreKey(null, 'first'))).toStrictEqual(memories[0]);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual(memories);
  });

  it('rolls back a save when stale record cleanup fails', async () => {
    const storage = createStorage();
    const initial: AgentMemory[] = [{ ...baseInput, id: 'initial', text: 'initial' }];
    await saveAgentMemories(storage, initial);
    const removeItem = storage.removeItem.bind(storage);
    storage.removeItem = key => {
      if (key === memoryItemStoreKey(null, 'initial')) {
        throw new Error('stale cleanup failed');
      }
      return removeItem(key);
    };
    const replacement: AgentMemory = { ...baseInput, id: 'replacement', text: 'replacement' };

    await expect(saveAgentMemories(storage, [replacement])).rejects.toThrow('stale cleanup failed');

    expect(storage.values.get(AGENT_MEMORIES_INDEX_STORAGE_KEY)).toStrictEqual(['initial']);
    expect(storage.values.has(memoryItemStoreKey(null, 'replacement'))).toBe(false);
    expect(storage.values.get(memoryItemStoreKey(null, 'initial'))).toStrictEqual(initial[0]);
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual(initial);
  });
});
