/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks -- Per-account isolation tests assert each account's keys together and reset the scope after each case. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_MEMORY_COUNT,
  MAX_MEMORY_NOTE_LENGTH,
  MAX_MEMORY_PAGE_TITLE_LENGTH,
  agentMemoryInputSchema,
  sanitizeMemoryPageTitle,
} from './agent-memories';
import type { AgentMemory, PendingAgentMemoryDraft } from './agent-memories';
import {
  AGENT_MEMORIES_STORAGE_KEY,
  AgentMemoryStoreFullError,
  PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY,
  addAgentMemory,
  clearPendingAgentMemoryDraft,
  deleteAgentMemory,
  loadAgentMemories,
  loadPendingAgentMemoryDraft,
  captureMemoryWriteScope,
  saveAgentMemories,
  savePendingAgentMemoryDraft,
  savePendingAgentMemoryDraftForSubject,
} from './agent-memories-storage';
import type { AgentMemoriesStorageArea } from './agent-memories-storage';
import { accountStoreKey, setAccountScope } from './account-scope';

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
  afterEach(() => {
    setAccountScope(null);
  });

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

  it('isolates memories and pending drafts by account', async () => {
    const storage = createStorage();
    const draftA: PendingAgentMemoryDraft = {
      createdAt: 1,
      pageTitle: 'Page A',
      pageUrl: 'https://example.com/a',
      text: 'Account A draft',
    };

    setAccountScope('account-a');
    const memoryA = await addAgentMemory(storage, { ...baseInput, text: 'Account A memory' });
    await savePendingAgentMemoryDraft(storage, draftA);

    expect(storage.values.has(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-a'))).toBe(true);
    expect(
      storage.values.has(accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-a'))
    ).toBe(true);
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(storage.values.has(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY)).toBe(false);

    setAccountScope('account-b');
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);
    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toBeUndefined();

    const memoryB = await addAgentMemory(storage, { ...baseInput, text: 'Account B memory' });
    setAccountScope('account-a');
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([memoryA]);
    await expect(loadPendingAgentMemoryDraft(storage)).resolves.toStrictEqual(draftA);
    setAccountScope('account-b');
    await expect(loadAgentMemories(storage)).resolves.toStrictEqual([memoryB]);
  });

  it('writes a pending draft only to the named subject key', async () => {
    const storage = createStorage();
    const draft: PendingAgentMemoryDraft = {
      createdAt: 1,
      pageTitle: 'Subject A page',
      pageUrl: 'https://example.com/a',
      text: 'Subject A draft',
    };

    setAccountScope('account-b');
    await savePendingAgentMemoryDraftForSubject(storage, 'account-a', draft);

    expect(
      storage.values.get(accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-a'))
    ).toStrictEqual(draft);
    expect(storage.values.has(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-a'))).toBe(
      false
    );
    expect(
      storage.values.has(accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-b'))
    ).toBe(false);
    expect(storage.values.has(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY)).toBe(false);
  });

  it('returns defaults with no storage side effects when an account switch supersedes a read', async () => {
    const memoriesRead = Promise.withResolvers<unknown>();
    const draftRead = Promise.withResolvers<unknown>();
    const getItem = vi.fn((key: string) =>
      key.startsWith(AGENT_MEMORIES_STORAGE_KEY) ? memoriesRead.promise : draftRead.promise
    );
    const removeItem = vi.fn();
    const guarded: AgentMemoriesStorageArea = {
      getItem,
      removeItem,
      setItem: vi.fn(),
    };

    setAccountScope('account-a');
    const pendingMemories = loadAgentMemories(guarded);
    const pendingDraft = loadPendingAgentMemoryDraft(guarded);
    setAccountScope('account-b');
    memoriesRead.resolve([{ ...baseInput, id: 'memory-a' }]);
    draftRead.resolve({ bad: true });

    await expect(pendingMemories).resolves.toStrictEqual([]);
    await expect(pendingDraft).resolves.toBeUndefined();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it('drops memory operations captured for an account after the account switches', async () => {
    const storage = createStorage();
    const memoryB: AgentMemory = { ...baseInput, id: 'memory-b', text: 'Account B memory' };
    const draftB: PendingAgentMemoryDraft = {
      createdAt: 1,
      pageTitle: 'Page B',
      pageUrl: 'https://example.com/b',
      text: 'Account B draft',
    };
    const draftA: PendingAgentMemoryDraft = {
      ...draftB,
      text: 'Account A draft',
    };

    setAccountScope('account-a');
    const scope = captureMemoryWriteScope();
    setAccountScope('account-b');
    storage.values.set(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-b'), [memoryB]);
    storage.values.set(
      accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-b'),
      draftB
    );

    await saveAgentMemories(storage, [], scope);
    await addAgentMemory(storage, { ...baseInput, text: 'Stale write' }, scope);
    await savePendingAgentMemoryDraft(storage, draftA, scope);
    await clearPendingAgentMemoryDraft(storage, scope);

    expect(
      storage.values.get(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-b'))
    ).toStrictEqual([memoryB]);
    expect(
      storage.values.get(accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-b'))
    ).toStrictEqual(draftB);
    expect(storage.values.has(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-a'))).toBe(
      false
    );
    expect(
      storage.values.has(accountStoreKey(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY, 'account-a'))
    ).toBe(false);
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
    expect(storage.values.has(PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY)).toBe(false);
  });

  it('drops an in-flight load-modify-save when the account switches before persistence', async () => {
    const storage = createStorage();
    const read = Promise.withResolvers<unknown>();
    const readStarted = Promise.withResolvers<void>();
    storage.getItem = () => {
      readStarted.resolve();
      return read.promise;
    };
    const memoryA: AgentMemory = { ...baseInput, id: 'memory-a' };

    setAccountScope('account-a');
    const pendingAdd = addAgentMemory(storage, { ...baseInput, text: 'Account A write' });
    await readStarted.promise;
    setAccountScope('account-b');
    read.resolve([memoryA]);

    await pendingAdd;
    expect(storage.values.has(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-a'))).toBe(
      false
    );
    expect(storage.values.has(accountStoreKey(AGENT_MEMORIES_STORAGE_KEY, 'account-b'))).toBe(
      false
    );
    expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);
  });
});
