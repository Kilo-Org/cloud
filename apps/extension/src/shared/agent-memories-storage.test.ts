/* eslint-disable vitest/max-expects, vitest/no-conditional-in-test -- The account-isolation cases assert writes, reads, and drafts together, and the owner-marker fake branches on keys. */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_CLEANUP_KEY, ACCOUNT_OWNER_KEY, ACCOUNT_STORES_LOCK } from './account-lifecycle';
import type { MarkerStorageArea } from './account-lifecycle';
import { AccountScopeChangedError, setAccountScope } from './account-scope';
import { MAX_MEMORY_COUNT, MAX_MEMORY_NOTE_LENGTH, agentMemoryInputSchema } from './agent-memories';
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
  saveAgentMemories,
  savePendingAgentMemoryDraft,
  savePendingAgentMemoryDraftForActiveOwner,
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

  it('isolates memories and pending drafts per account', async () => {
    const storage = createStorage();
    setAccountScope('account-a');
    try {
      const saved = await addAgentMemory(storage, baseInput);
      const draft: PendingAgentMemoryDraft = {
        createdAt: 1,
        pageTitle: 'Draft',
        pageUrl: 'https://example.com',
        text: 'account a draft',
      };
      await savePendingAgentMemoryDraft(storage, draft);
      expect(storage.values.get(`${AGENT_MEMORIES_STORAGE_KEY}:account-a`)).toStrictEqual([saved]);
      expect(
        storage.values.get(`${PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY}:account-a`)
      ).toStrictEqual(draft);
      expect(storage.values.has(AGENT_MEMORIES_STORAGE_KEY)).toBe(false);

      setAccountScope('account-b');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([]);
      await expect(loadPendingAgentMemoryDraft(storage)).resolves.toBeUndefined();
      await deleteAgentMemory(storage, saved.id);
      expect(storage.values.get(`${AGENT_MEMORIES_STORAGE_KEY}:account-a`)).toStrictEqual([saved]);

      setAccountScope('account-a');
      await expect(loadAgentMemories(storage)).resolves.toStrictEqual([saved]);
      await expect(loadPendingAgentMemoryDraft(storage)).resolves.toStrictEqual(draft);
    } finally {
      setAccountScope(null);
    }
  });

  it('returns empty reads and drops writes superseded by an account switch', async () => {
    const { promise: load, resolve: resolveLoad } = Promise.withResolvers<unknown>();
    const sets = { calls: 0 };
    const storage: AgentMemoriesStorageArea = {
      getItem: () => load,
      removeItem: () => {},
      setItem: () => {
        sets.calls += 1;
      },
    };

    setAccountScope('account-a');
    try {
      const pendingAdd = addAgentMemory(storage, baseInput);
      setAccountScope('account-b');
      resolveLoad([]);
      await expect(pendingAdd).rejects.toBeInstanceOf(AccountScopeChangedError);
      expect(sets.calls).toBe(0);
    } finally {
      setAccountScope(null);
    }
  });

  it('writes a pending draft only while the captured owner still owns the stores', async () => {
    const grantId = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff';
    const draft: PendingAgentMemoryDraft = {
      createdAt: 1,
      pageTitle: 'Draft',
      pageUrl: 'https://example.test',
      text: 'account a draft',
    };
    const values = new Map<string, unknown>();
    const ownerRead = Promise.withResolvers<void>();
    let ownerReads = 0;
    const storage: AgentMemoriesStorageArea & MarkerStorageArea = {
      getItem: (key: string) => {
        if (key === ACCOUNT_OWNER_KEY && ownerReads === 0) {
          ownerReads += 1;
          ownerRead.resolve();
        }
        const value = values.get(key);
        return typeof value === 'string' ||
          typeof value === 'boolean' ||
          value === null ||
          value === undefined
          ? value
          : undefined;
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
      setItem: (key: string, value: unknown) => {
        values.set(key, value);
      },
    };
    values.set(ACCOUNT_OWNER_KEY, JSON.stringify({ grantId, subject: 'account-a' }));

    const lockAcquired = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const holder = navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
      lockAcquired.resolve();
      await releaseLock.promise;
    });
    await lockAcquired.promise;

    const pending = savePendingAgentMemoryDraftForActiveOwner(storage, draft);
    await ownerRead.promise;
    await Promise.resolve();
    values.delete(ACCOUNT_OWNER_KEY);
    values.set(ACCOUNT_CLEANUP_KEY, JSON.stringify({ grant: grantId, reason: 'switch' }));
    releaseLock.resolve();
    await holder;

    await expect(pending).resolves.toBe(false);
    expect(values.has(`${PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY}:account-a`)).toBe(false);

    values.set(ACCOUNT_OWNER_KEY, JSON.stringify({ grantId, subject: 'account-a' }));
    values.delete(ACCOUNT_CLEANUP_KEY);
    await expect(savePendingAgentMemoryDraftForActiveOwner(storage, draft)).resolves.toBe(true);
    expect(values.get(`${PENDING_AGENT_MEMORY_DRAFT_STORAGE_KEY}:account-a`)).toStrictEqual(draft);
  });
});
