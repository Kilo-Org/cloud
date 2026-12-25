/* eslint-disable max-lines, promise/prefer-await-to-callbacks -- Scoped isolation, migration, cache fixtures, and watch callbacks share the storage contract. */
import { describe, expect, it, vi } from 'vitest';
import { setAccountScope } from './account-scope';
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
  AGENT_MEMORIES_STORAGE_KEY,
  AgentMemoryStoreFullError,
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY,
  addAgentMemory,
  clearPendingAgentMemoryDraft,
  deleteAgentMemory,
  invalidateAgentMemoriesCache,
  loadAgentMemoryById,
  loadAgentMemories,
  loadAgentMemoriesSnapshot,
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

const createWatchableStorage = () => {
  const base = createStorage();
  const watchers = new Map<string, Set<() => void>>();
  const unwatch = vi.fn();
  return {
    ...base,
    getItem: vi.fn((key: `local:${string}`) => base.getItem(key)),
    unwatch,
    watch: (key: `local:${string}`, callback: () => void) => {
      const callbacks = watchers.get(key) ?? new Set<() => void>();
      callbacks.add(callback);
      watchers.set(key, callbacks);
      return () => {
        unwatch();
        callbacks.delete(callback);
      };
    },
    watchers,
  };
};

const notifyWatchers = (storage: ReturnType<typeof createWatchableStorage>, key: string): void => {
  for (const callback of storage.watchers.get(key) ?? []) {
    callback();
  }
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

  it('reuses the validated snapshot while the raw reference is unchanged on non-watchable storage', async () => {
    const storage = createStorage();
    const stored: AgentMemory = { ...baseInput, id: 'cached' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [stored]);
    const safeParse = vi.spyOn(storedAgentMemoriesSchema, 'safeParse');
    try {
      const first = await loadAgentMemoriesSnapshot(storage);
      const second = await loadAgentMemoriesSnapshot(storage);

      expect(second).toBe(first);
      // eslint-disable-next-line vitest/prefer-called-once -- exact call count is the assertion
      expect(safeParse).toHaveBeenCalledTimes(1);
      expect(first.byId.get('cached')).toBe(first.memories[0]);
    } finally {
      safeParse.mockRestore();
      invalidateAgentMemoriesCache();
    }
  });

  it('keeps first-match byId semantics for duplicate ids', async () => {
    const storage = createStorage();
    const first: AgentMemory = { ...baseInput, id: 'duplicate', text: 'first' };
    const second: AgentMemory = { ...baseInput, id: 'duplicate', text: 'second' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [first, second]);
    try {
      const snapshot = await loadAgentMemoriesSnapshot(storage);

      expect(snapshot.memories).toStrictEqual([first, second]);
      expect(snapshot.byId.get('duplicate')).toStrictEqual(first);
      await expect(loadAgentMemoryById(storage, 'duplicate')).resolves.toStrictEqual(first);
      await expect(loadAgentMemoryById(storage, 'missing')).resolves.toBeUndefined();
    } finally {
      invalidateAgentMemoriesCache();
    }
  });

  it('skips storage reads for fresh watchable snapshots and reloads after watch events', async () => {
    const storage = createWatchableStorage();
    const initial: AgentMemory = { ...baseInput, id: 'watched', text: 'before' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [initial]);
    try {
      const first = await loadAgentMemoriesSnapshot(storage);
      const second = await loadAgentMemoriesSnapshot(storage);

      expect(second).toBe(first);
      // eslint-disable-next-line vitest/prefer-called-once -- exact call count is the assertion
      expect(storage.getItem).toHaveBeenCalledTimes(1);

      storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [{ ...initial, text: 'after' }]);
      notifyWatchers(storage, AGENT_MEMORIES_STORAGE_KEY);

      const third = await loadAgentMemoriesSnapshot(storage);
      expect(third.byId.get('watched')?.text).toBe('after');
      expect(storage.getItem).toHaveBeenCalledTimes(2);
    } finally {
      invalidateAgentMemoriesCache();
    }
  });

  it('does not serve a cached snapshot to a load started before a same-event invalidation', async () => {
    const storage = createWatchableStorage();
    const initial: AgentMemory = { ...baseInput, id: 'ordered', text: 'before' };
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [initial]);
    try {
      const cached = await loadAgentMemoriesSnapshot(storage);
      storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [{ ...initial, text: 'after' }]);

      // A watcher that runs before the cache watcher starts its load while the
      // same storage-change event has not yet invalidated the cache.
      const pending = loadAgentMemoriesSnapshot(storage);
      notifyWatchers(storage, AGENT_MEMORIES_STORAGE_KEY);
      const loaded = await pending;

      expect(loaded).not.toBe(cached);
      expect(loaded.byId.get('ordered')?.text).toBe('after');
    } finally {
      invalidateAgentMemoriesCache();
    }
  });

  it('invalidates watchable cached snapshots after local mutations', async () => {
    const storage = createWatchableStorage();
    try {
      const added = await addAgentMemory(storage, baseInput);
      const cached = await loadAgentMemoriesSnapshot(storage);
      expect(cached.byId.has(added.id)).toBe(true);

      await deleteAgentMemory(storage, added.id);
      const afterDelete = await loadAgentMemoriesSnapshot(storage);
      expect(afterDelete.memories).toStrictEqual([]);

      const addedAgain = await addAgentMemory(storage, { ...baseInput, text: 'second' });
      const afterAdd = await loadAgentMemoriesSnapshot(storage);
      expect(afterAdd.byId.get(addedAgain.id)?.text).toBe('second');

      const replacement: AgentMemory = { ...baseInput, id: 'replacement', text: 'third' };
      await saveAgentMemories(storage, [replacement]);
      const afterSave = await loadAgentMemoriesSnapshot(storage);
      expect(afterSave.memories).toStrictEqual([replacement]);
    } finally {
      invalidateAgentMemoriesCache();
    }
  });

  it('refreshes watchable snapshots after the cache ttl expires', async () => {
    vi.useFakeTimers();
    const storage = createWatchableStorage();
    storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [{ ...baseInput, id: 'ttl', text: 'old' }]);
    try {
      const first = await loadAgentMemoriesSnapshot(storage);
      // eslint-disable-next-line vitest/prefer-called-once -- exact call count is the assertion
      expect(storage.getItem).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + AGENT_MEMORIES_CACHE_TTL_MS + 1);
      storage.values.set(AGENT_MEMORIES_STORAGE_KEY, [{ ...baseInput, id: 'ttl', text: 'new' }]);
      const second = await loadAgentMemoriesSnapshot(storage);

      expect(second).not.toBe(first);
      expect(second.byId.get('ttl')?.text).toBe('new');
      expect(storage.getItem).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      invalidateAgentMemoriesCache();
    }
  });

  it('invalidates cached snapshots when the account scope changes', async () => {
    const storage = createWatchableStorage();
    try {
      setAccountScope('account-a');
      const memoryA = await addAgentMemory(storage, baseInput);
      await expect(loadAgentMemoriesSnapshot(storage)).resolves.toMatchObject({
        memories: [memoryA],
      });

      setAccountScope('account-b');
      await expect(loadAgentMemoriesSnapshot(storage)).resolves.toMatchObject({ memories: [] });

      setAccountScope('account-a');
      await expect(loadAgentMemoriesSnapshot(storage)).resolves.toMatchObject({
        memories: [memoryA],
      });
    } finally {
      setAccountScope(null);
      invalidateAgentMemoriesCache();
    }
  });

  it('bounds cached snapshot entries with LRU eviction and unwatches evicted storage', async () => {
    const storages = Array.from({ length: AGENT_MEMORIES_CACHE_MAX_SIZE + 1 }, () => {
      const storage = createWatchableStorage();
      storage.values.set(AGENT_MEMORIES_STORAGE_KEY, []);
      return storage;
    });
    try {
      for (const storage of storages) {
        // eslint-disable-next-line no-await-in-loop -- Cache eviction order depends on sequential access.
        await loadAgentMemoriesSnapshot(storage);
      }

      // eslint-disable-next-line vitest/prefer-called-once -- exact call count is the assertion
      expect(storages[0]?.unwatch).toHaveBeenCalledTimes(1);
      expect(storages[1]?.unwatch).not.toHaveBeenCalled();
    } finally {
      invalidateAgentMemoriesCache();
    }
  });
});
