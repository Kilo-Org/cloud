/* eslint-disable max-lines -- account-scope isolation cases share the module mock and storage fixture. */
import { describe, expect, it, vi } from 'vitest';

const draftStorage = new Map<string, unknown>();
const storageWrites: {
  deferred?: (() => Promise<void>) | undefined;
  onReject?: (() => void) | undefined;
  rejectNext: boolean;
  values: unknown[];
} = { rejectNext: false, values: [] };
const storageRead: { deferred?: (() => unknown) | undefined } = {};

// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  storage: {
    getItem: (key: string) => storageRead.deferred?.() ?? draftStorage.get(key) ?? null,
    removeItem: (key: string) => {
      draftStorage.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      if (storageWrites.rejectNext) {
        storageWrites.rejectNext = false;
        const { onReject } = storageWrites;
        if (onReject) {
          storageWrites.onReject = undefined;
          // Run after the flushed write's own rejection handler has settled.
          // Before a pending flush promise's microtasks clear its in-flight flag.
          queueMicrotask(() => {
            queueMicrotask(onReject);
          });
        }

        return Promise.reject(new Error('quota exceeded'));
      }

      storageWrites.values.push(value);
      draftStorage.set(key, value);
      return storageWrites.deferred?.() ?? Promise.resolve();
    },
  },
}));

const draftStorageKey = 'local:kiloAgentDrafts';
interface DraftStorage {
  DRAFT_PERSIST_DEBOUNCE_MS: number;
  clearStoredDrafts: () => Promise<void>;
  flushStoredDrafts: () => Promise<void>;
  hydrateStoredDrafts: () => Promise<Record<string, string>>;
  persistDraft: (conversationId: string, text: string) => void;
  schedulePersistDraft: (conversationId: string, text: string) => void;
  setAccountScope: (subject: string | null) => void;
}
const loadDraftStorage = async (): Promise<DraftStorage> => {
  vi.resetModules();
  const drafts = await import('./agent-draft-storage');
  const { setAccountScope } = await import('@/src/shared/account-scope');

  return { ...drafts, setAccountScope };
};

describe('agent draft storage', () => {
  it('keeps a draft across a module reload', async () => {
    draftStorage.clear();
    const before = await loadDraftStorage();
    await before.hydrateStoredDrafts();
    before.persistDraft('conversation-1', 'half typed question');

    const after = await loadDraftStorage();

    await expect(after.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-1': 'half typed question',
    });
  });

  it('drops a cleared draft', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();
    drafts.persistDraft('conversation-1', 'sent text');
    drafts.persistDraft('conversation-1', '');

    await vi.waitFor(() => {
      expect(draftStorage.get(draftStorageKey)).toStrictEqual({});
    });
  });

  it('keeps stored drafts when an edit lands before hydration finishes', async () => {
    draftStorage.clear();
    draftStorage.set(draftStorageKey, { 'conversation-1': 'typed before reload' });
    const drafts = await loadDraftStorage();
    drafts.persistDraft('conversation-2', 'typed immediately');

    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-1': 'typed before reload',
      'conversation-2': 'typed immediately',
    });
    expect(draftStorage.get(draftStorageKey)).toStrictEqual({
      'conversation-1': 'typed before reload',
      'conversation-2': 'typed immediately',
    });
  });

  it('ignores a malformed store instead of throwing', async () => {
    draftStorage.clear();
    draftStorage.set(draftStorageKey, ['not', 'a', 'map']);
    const drafts = await loadDraftStorage();

    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({});
  });

  it('leaves nothing for the next account after a sign-out clears the drafts', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();
    drafts.persistDraft('conversation-1', 'first account draft');

    await drafts.clearStoredDrafts();

    expect(draftStorage.has(draftStorageKey)).toBe(false);
    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({});
    expect(draftStorage.has(draftStorageKey)).toBe(false);
  });

  it('serializes a burst of edits and ends on the latest draft', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();
    storageWrites.values.length = 0;

    drafts.persistDraft('conversation-1', 'a');
    drafts.persistDraft('conversation-1', 'ab');
    drafts.persistDraft('conversation-1', 'abc');

    await vi.waitFor(() => {
      expect(storageWrites.values).toStrictEqual([
        { 'conversation-1': 'a' },
        { 'conversation-1': 'abc' },
      ]);
    });
  });

  it('keeps the in-memory draft when the write rejects', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();

    storageWrites.rejectNext = true;
    drafts.persistDraft('conversation-1', 'typed');

    await vi.waitFor(() => {
      expect(storageWrites.rejectNext).toBe(false);
    });
    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-1': 'typed',
    });
  });

  it('coalesces a burst of scheduled edits into one write after the debounce', async () => {
    vi.useFakeTimers();
    try {
      draftStorage.clear();
      const drafts = await loadDraftStorage();
      await drafts.hydrateStoredDrafts();
      storageWrites.values.length = 0;

      drafts.schedulePersistDraft('conversation-1', 'a');
      drafts.schedulePersistDraft('conversation-1', 'ab');
      drafts.schedulePersistDraft('conversation-1', 'abc');

      expect(storageWrites.values).toStrictEqual([]);

      await vi.advanceTimersByTimeAsync(drafts.DRAFT_PERSIST_DEBOUNCE_MS);

      expect(storageWrites.values).toStrictEqual([{ 'conversation-1': 'abc' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes a pending scheduled draft immediately and cancels its timer', async () => {
    vi.useFakeTimers();
    try {
      draftStorage.clear();
      const drafts = await loadDraftStorage();
      await drafts.hydrateStoredDrafts();
      storageWrites.values.length = 0;

      drafts.schedulePersistDraft('conversation-1', 'pending');
      await drafts.flushStoredDrafts();

      expect(storageWrites.values).toStrictEqual([{ 'conversation-1': 'pending' }]);

      await vi.advanceTimersByTimeAsync(drafts.DRAFT_PERSIST_DEBOUNCE_MS);

      expect(storageWrites.values).toStrictEqual([{ 'conversation-1': 'pending' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not write when flushing clean state or persisting an unchanged draft', async () => {
    draftStorage.clear();
    draftStorage.set(draftStorageKey, { 'conversation-1': 'saved text' });
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();
    storageWrites.values.length = 0;

    await drafts.flushStoredDrafts();
    drafts.persistDraft('conversation-1', 'saved text');

    expect(storageWrites.values).toStrictEqual([]);
  });

  it('cancels a pending debounced draft on sign-out', async () => {
    vi.useFakeTimers();
    try {
      draftStorage.clear();
      const drafts = await loadDraftStorage();
      await drafts.hydrateStoredDrafts();
      storageWrites.values.length = 0;

      drafts.schedulePersistDraft('conversation-1', 'first account draft');
      await drafts.clearStoredDrafts();
      await vi.advanceTimersByTimeAsync(drafts.DRAFT_PERSIST_DEBOUNCE_MS * 2);

      expect(storageWrites.values).toStrictEqual([]);
      expect(draftStorage.has(draftStorageKey)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('buffers pre-hydration scheduled edits and merges them once hydration completes', async () => {
    draftStorage.clear();
    draftStorage.set(draftStorageKey, { 'conversation-1': 'stored text' });
    const drafts = await loadDraftStorage();
    drafts.schedulePersistDraft('conversation-2', 'typed immediately');

    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-1': 'stored text',
      'conversation-2': 'typed immediately',
    });
    expect(draftStorage.get(draftStorageKey)).toStrictEqual({
      'conversation-1': 'stored text',
      'conversation-2': 'typed immediately',
    });
  });

  it('retries with the latest draft after a write rejection', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    await drafts.hydrateStoredDrafts();
    const pendingFlushes: Promise<void>[] = [];
    storageWrites.rejectNext = true;
    storageWrites.onReject = () => {
      drafts.persistDraft('conversation-1', 'latest draft');
      pendingFlushes.push(drafts.flushStoredDrafts());
    };

    drafts.persistDraft('conversation-1', 'first attempt');
    await vi.waitFor(() => {
      expect(pendingFlushes).toHaveLength(1);
    });
    await Promise.all(pendingFlushes);

    expect(draftStorage.get(draftStorageKey)).toStrictEqual({
      'conversation-1': 'latest draft',
    });
  });

  it('ignores a read that was in flight when a sign-out cleared the drafts', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    const { promise: pendingRead, resolve: releaseRead } = Promise.withResolvers<unknown>();
    storageRead.deferred = () => pendingRead;

    const hydration = drafts.hydrateStoredDrafts();
    await drafts.clearStoredDrafts();
    releaseRead({ 'conversation-1': 'first account draft' });

    await expect(hydration).resolves.toStrictEqual({});
    storageRead.deferred = undefined;
    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({});
    expect(draftStorage.has(draftStorageKey)).toBe(false);
  });

  it('drops a pending sign-out flush instead of writing prior-account drafts', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    drafts.setAccountScope('account-a');
    await drafts.hydrateStoredDrafts();
    storageWrites.values.length = 0;

    drafts.schedulePersistDraft('conversation-1', 'first account draft');
    drafts.setAccountScope(null);
    await drafts.flushStoredDrafts();

    expect(storageWrites.values).toStrictEqual([]);
    expect(draftStorage.has(draftStorageKey)).toBe(false);
  });

  it('drops a pending debounce timer after switching accounts', async () => {
    vi.useFakeTimers();
    try {
      draftStorage.clear();
      const drafts = await loadDraftStorage();
      drafts.setAccountScope('account-a');
      await drafts.hydrateStoredDrafts();
      storageWrites.values.length = 0;

      drafts.schedulePersistDraft('conversation-1', 'first account draft');
      drafts.setAccountScope('account-b');
      await vi.advanceTimersByTimeAsync(drafts.DRAFT_PERSIST_DEBOUNCE_MS);

      expect(storageWrites.values).toStrictEqual([]);
      expect(draftStorage.has(draftStorageKey)).toBe(false);
      expect(draftStorage.has(`${draftStorageKey}:account-b`)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops an in-flight write loop after switching accounts', async () => {
    draftStorage.clear();
    const drafts = await loadDraftStorage();
    drafts.setAccountScope('account-a');
    await drafts.hydrateStoredDrafts();
    storageWrites.values.length = 0;

    const { promise: pendingWrite, resolve: releaseWrite } = Promise.withResolvers<void>();
    storageWrites.deferred = () => pendingWrite;
    drafts.persistDraft('conversation-1', 'first account draft');
    await vi.waitFor(() => {
      expect(storageWrites.values).toHaveLength(1);
    });
    drafts.persistDraft('conversation-1', 'second account draft');
    drafts.setAccountScope('account-b');
    storageWrites.deferred = undefined;
    releaseWrite();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(storageWrites.values).toStrictEqual([{ 'conversation-1': 'first account draft' }]);
    expect(draftStorage.has(draftStorageKey)).toBe(false);
    expect(draftStorage.has(`${draftStorageKey}:account-b`)).toBe(false);
  });

  it('ignores an in-flight draft read after switching accounts', async () => {
    draftStorage.clear();
    draftStorage.set(`${draftStorageKey}:account-b`, { 'conversation-2': 'account-b draft' });
    const drafts = await loadDraftStorage();
    drafts.setAccountScope('account-a');
    const { promise: pendingRead, resolve: releaseRead } = Promise.withResolvers<unknown>();
    storageRead.deferred = () => pendingRead;

    const hydration = drafts.hydrateStoredDrafts();
    drafts.setAccountScope('account-b');
    releaseRead({ 'conversation-1': 'account-a draft' });

    await expect(hydration).resolves.toStrictEqual({});
    storageRead.deferred = undefined;
    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-2': 'account-b draft',
    });
    expect(draftStorage.has(draftStorageKey)).toBe(false);
  });

  it('hydrates the next account scoped drafts after switching accounts', async () => {
    draftStorage.clear();
    draftStorage.set(`${draftStorageKey}:account-a`, { 'conversation-1': 'account-a draft' });
    draftStorage.set(`${draftStorageKey}:account-b`, { 'conversation-2': 'account-b draft' });
    const drafts = await loadDraftStorage();
    drafts.setAccountScope('account-a');
    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-1': 'account-a draft',
    });

    drafts.setAccountScope('account-b');

    await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
      'conversation-2': 'account-b draft',
    });
  });

  it('drops prior-account buffered drafts when persisting under a new account scope', async () => {
    vi.useFakeTimers();
    try {
      draftStorage.clear();
      const drafts = await loadDraftStorage();
      drafts.setAccountScope('account-a');
      await drafts.hydrateStoredDrafts();

      drafts.schedulePersistDraft('conversation-1', 'account-a draft');
      drafts.setAccountScope('account-b');
      drafts.persistDraft('conversation-2', 'account-b draft');

      await expect(drafts.hydrateStoredDrafts()).resolves.toStrictEqual({
        'conversation-2': 'account-b draft',
      });
      expect(draftStorage.get(`${draftStorageKey}:account-b`)).toStrictEqual({
        'conversation-2': 'account-b draft',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not return previous-account drafts when the account switches during hydration flush', async () => {
    draftStorage.clear();
    storageWrites.values.length = 0;
    const drafts = await loadDraftStorage();
    drafts.setAccountScope('account-a');
    drafts.schedulePersistDraft('conversation-1', 'account-a draft');
    const { promise: pendingWrite, resolve: releaseWrite } = Promise.withResolvers<void>();
    storageWrites.deferred = () => pendingWrite;

    const hydration = drafts.hydrateStoredDrafts();
    await vi.waitFor(() => {
      expect(storageWrites.values).toHaveLength(1);
    });
    drafts.setAccountScope('account-b');
    storageWrites.deferred = undefined;
    releaseWrite();

    await expect(hydration).resolves.toStrictEqual({});
    expect(draftStorage.has(`${draftStorageKey}:account-b`)).toBe(false);
  });
});
