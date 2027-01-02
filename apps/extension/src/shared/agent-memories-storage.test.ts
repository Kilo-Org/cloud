/* eslint-disable max-lines, promise/prefer-await-to-callbacks, vitest/max-expects, vitest/no-conditional-in-test -- Scoped isolation, migration, and generation fencing share the storage fixtures, storage mocks branch on keys, and tests assert cache invalidation across multiple transitions. */
import { describe, expect, it, vi } from 'vitest';
import { setAccountScope } from './account-scope';
import {
  MAX_MEMORY_COUNT,
  MAX_MEMORY_NOTE_LENGTH,
  MAX_MEMORY_PAGE_TITLE_LENGTH,
  agentMemoryInputSchema,
  sanitizeMemoryPageTitle,
  searchAgentMemories,
  storedAgentMemoriesSchema,
} from './agent-memories';
import type { AgentMemory, PendingAgentMemoryDraft } from './agent-memories';
import {
  AGENT_MEMORIES_CACHE_MAX_SIZE,
  AGENT_MEMORIES_CACHE_TTL_MS,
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

  it('does not revalidate the full list when adding or deleting a memory', async () => {
    const storage = createStorage();
    const safeParse = vi.spyOn(storedAgentMemoriesSchema, 'safeParse');
    try {
      const added = await addAgentMemory(storage, baseInput);
      // eslint-disable-next-line vitest/prefer-called-once -- exact parse count is the assertion
      expect(safeParse).toHaveBeenCalledTimes(1);

      safeParse.mockClear();
      await deleteAgentMemory(storage, added.id);
      // eslint-disable-next-line vitest/prefer-called-once -- exact parse count is the assertion
      expect(safeParse).toHaveBeenCalledTimes(1);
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
      expect(storage.values.get('local:kiloAgentMemories:account-a')).toHaveLength(1);
      expect(storage.values.get('local:kiloAgentMemories:account-b')).toHaveLength(1);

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
    const storage: AgentMemoriesStorageArea = {
      getItem: key => getItem(key),
      removeItem: vi.fn(),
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
      // eslint-disable-next-line vitest/prefer-called-once -- Repeated reads share one storage load.
      expect(getItem).toHaveBeenCalledTimes(1);

      callbacks.get(AGENT_MEMORIES_STORAGE_KEY)?.();
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(2);

      invalidateAgentMemoriesCache(storage);
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(3);

      now.mockReturnValue(1_000_000 + AGENT_MEMORIES_CACHE_TTL_MS + 1);
      await loadAgentMemories(storage);
      expect(getItem).toHaveBeenCalledTimes(4);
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

  it('reuses unrelated search tokens across local add, delete, and save mutations', async () => {
    const storage = createStorage();
    const keep = await addAgentMemory(storage, {
      ...baseInput,
      text: 'unchanged related token memory',
    });
    const doomed = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 1,
      text: 'removable marker memory',
    });
    await searchAgentMemories(await loadAgentMemories(storage), 'unchanged');

    const originalToLowerCase = String.prototype.toLowerCase;
    const lowerCased: string[] = [];
    const toLowerCase = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
      this: string
    ) {
      lowerCased.push(this);
      return originalToLowerCase.call(this);
    });

    const tokenized = (memory: AgentMemory): boolean =>
      lowerCased.some(value => value.includes(memory.text));

    try {
      lowerCased.length = 0;
      const added = await addAgentMemory(storage, {
        ...baseInput,
        createdAt: baseInput.createdAt + 2,
        text: 'fresh added memory',
      });
      await searchAgentMemories(await loadAgentMemories(storage), 'unchanged');
      expect(tokenized(keep)).toBe(false);
      expect(tokenized(doomed)).toBe(false);
      expect(tokenized(added)).toBe(true);

      lowerCased.length = 0;
      await deleteAgentMemory(storage, doomed.id);
      await searchAgentMemories(await loadAgentMemories(storage), 'unchanged');
      expect(tokenized(keep)).toBe(false);
      expect(tokenized(doomed)).toBe(false);

      lowerCased.length = 0;
      const updatedKeep: AgentMemory = { ...keep, text: 'updated related token memory' };
      await saveAgentMemories(storage, [updatedKeep, added]);
      await searchAgentMemories(await loadAgentMemories(storage), 'updated');
      expect(tokenized(keep)).toBe(false);
      expect(tokenized(added)).toBe(false);
      expect(tokenized(updatedKeep)).toBe(true);
    } finally {
      toLowerCase.mockRestore();
    }
  });

  it('invalidates only changed memories when saving edits and deletions', async () => {
    const storage = createStorage();
    const untouched = await addAgentMemory(storage, {
      ...baseInput,
      text: 'untouched stable memory',
    });
    const noteChanged = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 1,
      text: 'note change target memory',
    });
    const urlChanged = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 2,
      text: 'url change target memory',
    });
    const createdAtChanged = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 3,
      text: 'createdAt change target memory',
    });
    const truncatedChanged = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 4,
      text: 'truncated change target memory',
    });
    const doomed = await addAgentMemory(storage, {
      ...baseInput,
      createdAt: baseInput.createdAt + 5,
      text: 'deleted target memory',
    });
    await searchAgentMemories(await loadAgentMemories(storage), 'target');

    const originalToLowerCase = String.prototype.toLowerCase;
    const lowerCased: string[] = [];
    const toLowerCase = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
      this: string
    ) {
      lowerCased.push(this);
      return originalToLowerCase.call(this);
    });

    const tokenized = (memory: AgentMemory): boolean =>
      lowerCased.some(value => value.includes(memory.text));

    try {
      lowerCased.length = 0;
      await saveAgentMemories(storage, [
        untouched,
        { ...noteChanged, note: 'updated note' },
        { ...urlChanged, pageUrl: 'https://example.com/updated' },
        { ...createdAtChanged, createdAt: createdAtChanged.createdAt + 100 },
        { ...truncatedChanged, truncated: true },
      ]);
      await searchAgentMemories(await loadAgentMemories(storage), 'target');
      expect(tokenized(untouched)).toBe(false);
      expect(tokenized(noteChanged)).toBe(true);
      expect(tokenized(urlChanged)).toBe(true);
      expect(tokenized(createdAtChanged)).toBe(true);
      expect(tokenized(truncatedChanged)).toBe(true);

      lowerCased.length = 0;
      await searchAgentMemories([doomed], 'target');
      expect(tokenized(doomed)).toBe(true);
    } finally {
      toLowerCase.mockRestore();
    }
  });

  it('clears all search tokens when the cache is invalidated without memory ids', async () => {
    const storage = createStorage();
    const memory = await addAgentMemory(storage, {
      ...baseInput,
      text: 'explicit invalidation marker',
    });
    await searchAgentMemories([memory], 'explicit');

    const originalToLowerCase = String.prototype.toLowerCase;
    let tokenized = false;
    const toLowerCase = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
      this: string
    ) {
      if (this.includes(memory.text)) {
        tokenized = true;
      }
      return originalToLowerCase.call(this);
    });

    try {
      invalidateAgentMemoriesCache(storage);
      await searchAgentMemories([memory], 'explicit');
      expect(tokenized).toBe(true);
    } finally {
      toLowerCase.mockRestore();
    }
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
      if (reads === 1) {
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
    expect(reads).toBe(2);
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

      setAccountScope('account-b');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([accountBMemory]);
      // eslint-disable-next-line vitest/prefer-called-times -- Single watcher teardown is the assertion.
      expect(unwatch).toHaveBeenCalledOnce();
      expect(watch).toHaveBeenCalledWith('local:kiloAgentMemories:account-b', expect.any(Function));
      expect(getItem).toHaveBeenCalledTimes(2);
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

    // eslint-disable-next-line vitest/prefer-called-times -- The untouched oldest entry unwatches exactly once.
    expect(storages[1]?.unwatch).toHaveBeenCalledOnce();
    expect(storages[0]?.unwatch).not.toHaveBeenCalled();
    expect(storages.at(-1)?.unwatch).not.toHaveBeenCalled();
  });

  it('does not persist an in-flight save when the account switches', async () => {
    const storage = createStorage();
    try {
      setAccountScope('account-a');
      const existing = await addAgentMemory(storage, baseInput);

      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const getItem = storage.getItem.bind(storage);
      storage.getItem = async () => {
        started.resolve();
        await gate.promise;
        return getItem('local:kiloAgentMemories:account-a');
      };

      const save = saveAgentMemories(storage, [{ ...existing, text: 'updated text' }]);
      await started.promise;
      setAccountScope('account-b');
      gate.resolve();
      await save;

      expect(storage.values.get('local:kiloAgentMemories:account-a')).toStrictEqual([existing]);
      expect(storage.values.has('local:kiloAgentMemories:account-b')).toBe(false);
      expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
    } finally {
      setAccountScope(null);
    }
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
      expect(storage.values.has('local:kiloAgentMemories')).toBe(false);
    } finally {
      setAccountScope(null);
    }
  });
});
