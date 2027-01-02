import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { atom, createStore } from 'jotai/vanilla';
import { MiniDb } from 'jotai-minidb';
import type { PersistedWorktreeReviewDraft } from './worktree-review-state';
import type { StoredWorktreeReviewDraft } from './worktree-review-persistence-contract';

const require = createRequire(import.meta.url);

const emptyDraft: PersistedWorktreeReviewDraft = {
  version: 1,
  comments: [],
  editor: null,
  overall: '',
  destinationKiloSessionId: null,
  allowOlderCapture: false,
};

function persistenceModule(): typeof import('./worktree-review-persistence') {
  return require('./worktree-review-persistence');
}

async function withBrowser<T>(callback: () => T | Promise<T>): Promise<T> {
  const previousWindow = globalThis.window;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  try {
    return await callback();
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow });
  }
}

const scopeKey = JSON.stringify(['user-one', null, 'worktree-one']);

function createFakeDatabase(initial: Record<string, unknown> = {}) {
  const valuesAtom = atom<Record<string, unknown>>(initial);
  const store = createStore();
  const deleted: string[] = [];
  let cleared = false;
  const fakeDatabase = {
    items: valuesAtom,
    item: (key: string) => atom(get => get(valuesAtom)[key]),
    set: atom(null, (get, set, key: string, value: unknown) => {
      set(valuesAtom, { ...get(valuesAtom), [key]: value });
    }),
    delete: atom(null, (get, set, key: string) => {
      deleted.push(key);
      const next = { ...get(valuesAtom) };
      delete next[key];
      set(valuesAtom, next);
    }),
    clear: atom(null, () => {
      cleared = true;
    }),
  } as unknown as MiniDb<StoredWorktreeReviewDraft>;
  return { valuesAtom, store, deleted, fakeDatabase, wasCleared: () => cleared };
}

function createFakeStorage(initial?: Record<string, string>) {
  const entries = new Map(Object.entries(initial ?? {}));
  return {
    entries,
    getItem(key: string) {
      return entries.has(key) ? entries.get(key)! : null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
    removeItem(key: string) {
      entries.delete(key);
    },
  };
}

function createCountingDatabase(initial: Record<string, unknown> = {}) {
  const valuesAtom = atom<Record<string, unknown>>(initial);
  const store = createStore();
  const scans = { count: 0 };
  const itemsAtom = atom(get => {
    scans.count += 1;
    return get(valuesAtom);
  });
  const deleted: string[] = [];
  const fakeDatabase = {
    items: itemsAtom,
    item: (key: string) => atom(get => get(itemsAtom)[key]),
    set: atom(null, (get, set, key: string, value: unknown) => {
      set(valuesAtom, { ...get(valuesAtom), [key]: value });
    }),
    delete: atom(null, (get, set, key: string) => {
      deleted.push(key);
      const next = { ...get(valuesAtom) };
      delete next[key];
      set(valuesAtom, next);
    }),
    clear: atom(null, () => {}),
  } as unknown as MiniDb<StoredWorktreeReviewDraft>;
  return { valuesAtom, store, scans, deleted, fakeDatabase };
}

function draftWithFixtureText(text: string): PersistedWorktreeReviewDraft {
  return {
    ...emptyDraft,
    overall: `overall ${text}`,
    comments: [
      {
        id: 'comment-one',
        text: `comment ${text}`,
        anchor: {
          capture: {
            userId: 'user-one',
            organizationId: undefined,
            workspaceScope: 'worktree-one',
            sourceCloudAgentSessionId: 'source-one',
            revision: 3,
            capturedAt: '2026-09-01T10:00:00Z',
            comparison: {
              baseRef: 'origin/main',
              mergeBase: 'a'.repeat(40),
              head: 'b'.repeat(40),
            },
          },
          path: 'src/example.ts',
          range: { side: 'additions', startLine: 1, endLine: 1 },
          quote: {
            source: 'saved-patch',
            lines: [{ lineNumber: 1, kind: 'addition', text }],
          },
        },
      },
    ],
  };
}

describe('worktree review IndexedDB persistence', () => {
  it('turns synchronous MiniDb construction failure into an in-memory no-op', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence } = persistenceModule();
      const persistence = createWorktreeReviewPersistence({
        createDb: () => {
          throw new Error('BroadcastChannel unavailable');
        },
      });
      assert.equal(await persistence.load('scope'), null);
      await persistence.save('scope', emptyDraft);
      await persistence.clear('scope');
    });
  });

  it('bounds an initialization that never completes and makes later operations no-ops', async () => {
    const previousIndexedDb = globalThis.indexedDB;
    const previousBroadcastChannel = globalThis.BroadcastChannel;
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: { open: () => ({}) },
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: class {
        close() {}
        postMessage() {}
      },
    });
    await withBrowser(async () => {
      try {
        const { createWorktreeReviewPersistence } = persistenceModule();
        const persistence = createWorktreeReviewPersistence({
          timeoutMs: 5,
          createDb: () => new MiniDb({ name: 'review-timeout-test' }),
        });
        assert.equal(await persistence.load('scope'), null);
        await persistence.save('scope', emptyDraft);
        await persistence.clear('scope');
      } finally {
        Object.defineProperty(globalThis, 'indexedDB', {
          configurable: true,
          value: previousIndexedDb,
        });
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          configurable: true,
          value: previousBroadcastChannel,
        });
      }
    });
  });

  it('maps per-key clear to MiniDb delete rather than database-wide clear', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence } = persistenceModule();
      const valuesAtom = atom<Record<string, StoredWorktreeReviewDraft>>({});
      const store = createStore();
      const deleted: string[] = [];
      let cleared = false;
      const fakeDatabase = {
        items: valuesAtom,
        item: (key: string) => atom(get => get(valuesAtom)[key]),
        set: atom(null, (get, set, key: string, value: StoredWorktreeReviewDraft) => {
          set(valuesAtom, { ...get(valuesAtom), [key]: value });
        }),
        delete: atom(null, (get, set, key: string) => {
          deleted.push(key);
          const next = { ...get(valuesAtom) };
          delete next[key];
          set(valuesAtom, next);
        }),
        clear: atom(null, () => {
          cleared = true;
        }),
      } as unknown as MiniDb<StoredWorktreeReviewDraft>;
      const firstScopeKey = JSON.stringify(['user-one', null, 'first-scope']);
      const otherScopeKey = JSON.stringify(['user-one', null, 'other-scope']);
      store.set(valuesAtom, {
        [firstScopeKey]: emptyDraft,
        [otherScopeKey]: emptyDraft,
      });
      const now = 1_800_000_000_000;
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });
      await persistence.clear(firstScopeKey);
      assert.deepEqual(deleted, [firstScopeKey]);
      assert.equal(cleared, false);
      assert.equal(store.get(valuesAtom)[firstScopeKey], undefined);
      assert.deepEqual(store.get(valuesAtom)[otherScopeKey], { ...emptyDraft, savedAt: now });

      const configurationOnlyKey = JSON.stringify(['user-one', null, 'configuration-only']);
      const configurationOnly = {
        ...emptyDraft,
        destinationKiloSessionId: 'destination-only',
        allowOlderCapture: true,
      };
      await persistence.save(configurationOnlyKey, configurationOnly);
      assert.deepEqual(store.get(valuesAtom)[configurationOnlyKey], {
        ...configurationOnly,
        savedAt: now,
      });

      for (const scope of [undefined, 'uncommitted', 'against-base-branch'] as const) {
        const saved: PersistedWorktreeReviewDraft = {
          ...emptyDraft,
          comments: [
            {
              id: 'comment-one',
              text: 'Please simplify this.',
              anchor: {
                capture: {
                  userId: 'user-one',
                  organizationId: undefined,
                  workspaceScope: 'worktree-one',
                  sourceCloudAgentSessionId: 'source-one',
                  revision: 3,
                  capturedAt: '2026-09-01T10:00:00Z',
                  comparison: {
                    baseRef: 'origin/main',
                    mergeBase: 'a'.repeat(40),
                    head: 'b'.repeat(40),
                  },
                  ...(scope === undefined ? {} : { scope }),
                },
                path: 'src/example.ts',
                range: { side: 'additions', startLine: 1, endLine: 1 },
                quote: {
                  source: 'saved-patch',
                  lines: [{ lineNumber: 1, kind: 'addition', text: 'new\n' }],
                },
              },
            },
          ],
        };
        await persistence.save(scopeKey, saved);
        const restored = await persistence.load(scopeKey);
        assert.deepEqual(restored, saved);
        assert.equal(restored?.comments[0].anchor.capture.scope, scope);
      }
    });
  });

  it('deletes an expired draft during the initial sweep without loading its key', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const expiredSavedAt = now - WORKTREE_REVIEW_DRAFT_RETENTION_MS;
      const { valuesAtom, store, deleted, fakeDatabase } = createFakeDatabase({
        [scopeKey]: { ...emptyDraft, savedAt: expiredSavedAt },
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });
      assert.equal(await persistence.load('unrelated-scope'), null);
      assert.deepEqual(deleted, [scopeKey]);
      assert.equal(store.get(valuesAtom)[scopeKey], undefined);
    });
  });

  it('keeps a draft just inside the retention window during the sweep', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const savedAt = now - WORKTREE_REVIEW_DRAFT_RETENTION_MS + 1;
      const { valuesAtom, store, deleted, fakeDatabase } = createFakeDatabase({
        [scopeKey]: { ...emptyDraft, savedAt },
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });
      assert.equal(await persistence.load('unrelated-scope'), null);
      assert.deepEqual(deleted, []);
      assert.deepEqual(store.get(valuesAtom)[scopeKey], { ...emptyDraft, savedAt });
    });
  });

  it('stamps legacy drafts on the first sweep and expires them once the window passes', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      let now = 1_800_000_000_000;
      const legacyDraft = draftWithFixtureText('legacy draft body');
      const { valuesAtom, store, deleted, fakeDatabase } = createFakeDatabase({
        [scopeKey]: legacyDraft,
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });

      assert.deepEqual(await persistence.load(scopeKey), legacyDraft);
      assert.deepEqual(store.get(valuesAtom)[scopeKey], { ...legacyDraft, savedAt: now });

      now += WORKTREE_REVIEW_DRAFT_RETENTION_MS;
      const nextPersistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });
      assert.equal(await nextPersistence.load(scopeKey), null);
      assert.deepEqual(deleted, [scopeKey]);
      assert.equal(store.get(valuesAtom)[scopeKey], undefined);
    });
  });

  it('stamps savedAt on save and omits it from loaded drafts', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence } = persistenceModule();
      const now = 1_800_000_000_000;
      const { valuesAtom, store, fakeDatabase } = createFakeDatabase();
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });
      const draft = draftWithFixtureText('saved draft body');
      await persistence.save(scopeKey, draft);

      assert.deepEqual(store.get(valuesAtom)[scopeKey], { ...draft, savedAt: now });
      const restored = await persistence.load(scopeKey);
      assert.deepEqual(restored, draft);
      assert.equal(Object.prototype.hasOwnProperty.call(restored ?? {}, 'savedAt'), false);
    });
  });

  it('does not return an expired draft from load after initialization', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      let now = 1_800_000_000_000;
      const draft = draftWithFixtureText('load expiry draft body');
      const { store, deleted, fakeDatabase } = createFakeDatabase({
        [scopeKey]: { ...draft, savedAt: now },
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });

      assert.deepEqual(await persistence.load(scopeKey), draft);

      now += WORKTREE_REVIEW_DRAFT_RETENTION_MS;
      assert.equal(await persistence.load(scopeKey), null);
      assert.deepEqual(deleted, [scopeKey]);
    });
  });

  it('logs only the static message when the sweep delete rejects with draft content', async () => {
    await withBrowser(async () => {
      const fixtureText = 'sweep failure draft body one';
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const valuesAtom = atom<Record<string, unknown>>({
        [scopeKey]: {
          ...draftWithFixtureText(fixtureText),
          savedAt: now - WORKTREE_REVIEW_DRAFT_RETENTION_MS,
        },
      });
      const store = createStore();
      const fakeDatabase = {
        items: valuesAtom,
        item: (key: string) => atom(get => get(valuesAtom)[key]),
        set: atom(null, () => {}),
        delete: atom(null, () => {
          throw new Error(`delete rejected ${fixtureText}`);
        }),
        clear: atom(null, () => {}),
      } as unknown as MiniDb<StoredWorktreeReviewDraft>;

      const previousError = console.error;
      const logged: unknown[][] = [];
      console.error = (...args: unknown[]) => {
        logged.push(args);
      };
      try {
        const persistence = createWorktreeReviewPersistence({
          store,
          createDb: () => fakeDatabase,
          now: () => now,
        });
        assert.equal(await persistence.load('unrelated-scope'), null);
        assert.equal(logged.length, 1);
        assert.deepEqual(logged[0], [
          '[worktree-review] IndexedDB persistence unavailable; using in-memory drafts.',
        ]);
        assert.equal(String(logged[0][0]).includes(fixtureText), false);
      } finally {
        console.error = previousError;
      }
    });
  });

  it('keeps persistence usable when one sweep cleanup fails', async () => {
    await withBrowser(async () => {
      const fixtureText = 'cleanup failure draft body two';
      const { createWorktreeReviewPersistence, WORKTREE_REVIEW_DRAFT_RETENTION_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const otherKey = JSON.stringify(['user-one', null, 'worktree-two']);
      const expiredBase = draftWithFixtureText(fixtureText);
      const expiredDraft = {
        ...expiredBase,
        comments: expiredBase.comments.map(comment => ({
          ...comment,
          anchor: {
            ...comment.anchor,
            capture: { ...comment.anchor.capture, workspaceScope: 'worktree-two' },
          },
        })),
        savedAt: now - WORKTREE_REVIEW_DRAFT_RETENTION_MS,
      };
      const healthyDraft = draftWithFixtureText('healthy draft body');
      const valuesAtom = atom<Record<string, unknown>>({
        [otherKey]: expiredDraft,
        [scopeKey]: { ...healthyDraft, savedAt: now },
      });
      const store = createStore();
      const fakeDatabase = {
        items: valuesAtom,
        item: (key: string) => atom(get => get(valuesAtom)[key]),
        set: atom(null, (get, set, key: string, value: unknown) => {
          set(valuesAtom, { ...get(valuesAtom), [key]: value });
        }),
        delete: atom(null, (get, set, key: string) => {
          if (key === otherKey) throw new Error(`delete rejected ${fixtureText}`);
          const next = { ...get(valuesAtom) };
          delete next[key];
          set(valuesAtom, next);
        }),
        clear: atom(null, () => {}),
      } as unknown as MiniDb<StoredWorktreeReviewDraft>;

      const previousError = console.error;
      const logged: unknown[][] = [];
      console.error = (...args: unknown[]) => {
        logged.push(args);
      };
      try {
        const persistence = createWorktreeReviewPersistence({
          store,
          createDb: () => fakeDatabase,
          now: () => now,
        });
        assert.deepEqual(await persistence.load(scopeKey), healthyDraft);

        const updatedDraft = draftWithFixtureText('updated draft body');
        await persistence.save(scopeKey, updatedDraft);
        assert.deepEqual(store.get(valuesAtom)[scopeKey], { ...updatedDraft, savedAt: now });
        assert.deepEqual(await persistence.load(scopeKey), updatedDraft);
        assert.equal(logged.length, 1);
        assert.equal(String(logged[0][0]).includes(fixtureText), false);
      } finally {
        console.error = previousError;
      }
    });
  });

  it('deletes stored drafts with an unsupported schema version during the sweep', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence } = persistenceModule();
      const now = 1_800_000_000_000;
      const { valuesAtom, store, deleted, fakeDatabase } = createFakeDatabase({
        [scopeKey]: { ...draftWithFixtureText('future schema body'), version: 2 },
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });

      assert.equal(await persistence.load('unrelated-scope'), null);
      assert.deepEqual(deleted, [scopeKey]);
      assert.equal(store.get(valuesAtom)[scopeKey], undefined);
    });
  });

  it('deletes semantically invalid legacy drafts during the sweep instead of stamping them', async () => {
    await withBrowser(async () => {
      const { createWorktreeReviewPersistence } = persistenceModule();
      const now = 1_800_000_000_000;
      const badScopeKey = 'not a valid scope key';
      const mismatched = draftWithFixtureText('invalid legacy draft body');
      const invalidLegacyDraft = {
        ...mismatched,
        comments: mismatched.comments.map(comment => ({
          ...comment,
          anchor: {
            ...comment.anchor,
            capture: { ...comment.anchor.capture, workspaceScope: 'worktree-two' },
          },
        })),
      };
      const { valuesAtom, store, deleted, fakeDatabase } = createFakeDatabase({
        [badScopeKey]: draftWithFixtureText('bad scope draft body'),
        [scopeKey]: invalidLegacyDraft,
      });
      const persistence = createWorktreeReviewPersistence({
        store,
        createDb: () => fakeDatabase,
        now: () => now,
      });

      assert.equal(await persistence.load('unrelated-scope'), null);
      assert.deepEqual([...deleted].sort(), [badScopeKey, scopeKey].sort());
      assert.equal(store.get(valuesAtom)[badScopeKey], undefined);
      assert.equal(store.get(valuesAtom)[scopeKey], undefined);
    });
  });

  it('skips database construction and scans on repeated shell loads before the marker is due', async () => {
    await withBrowser(async () => {
      const { sweepWorktreeReviewDraftsIfDue, WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const storage = createFakeStorage();
      const { store, scans, fakeDatabase } = createCountingDatabase({
        [scopeKey]: { ...emptyDraft, savedAt: now },
      });
      let constructions = 0;
      const createDb = () => {
        constructions += 1;
        return fakeDatabase;
      };
      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now,
        store,
        createDb,
      });
      assert.equal(constructions, 1);
      assert.ok(scans.count > 0);
      assert.equal(storage.entries.size, 1);
      const scansAfterFirstSweep = scans.count;

      for (let load = 0; load < 4; load += 1) {
        await sweepWorktreeReviewDraftsIfDue({
          storage,
          now: () => now + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS - 1,
          store,
          createDb,
        });
      }
      assert.equal(constructions, 1);
      assert.equal(scans.count, scansAfterFirstSweep);

      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS,
        store,
        createDb,
      });
      assert.equal(constructions, 2);
    });
  });

  it('schedules the next sweep at the earliest surviving draft expiration', async () => {
    await withBrowser(async () => {
      const { sweepWorktreeReviewDraftsIfDue, WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const expiresInOneHour = 60 * 60 * 1000;
      const storage = createFakeStorage();
      const { store, valuesAtom, deleted, fakeDatabase } = createCountingDatabase({
        [scopeKey]: {
          ...emptyDraft,
          savedAt: now - 30 * 24 * 60 * 60 * 1000 + expiresInOneHour,
        },
      });
      let constructions = 0;
      const createDb = () => {
        constructions += 1;
        return fakeDatabase;
      };
      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now,
        store,
        createDb,
      });
      const marker = JSON.parse([...storage.entries.values()][0]!);
      assert.equal(marker.nextDueAt, now + expiresInOneHour);
      assert.equal(constructions, 1);

      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now + expiresInOneHour - 1,
        store,
        createDb,
      });
      assert.equal(constructions, 1);
      assert.deepEqual(deleted, []);

      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now + expiresInOneHour,
        store,
        createDb,
      });
      assert.equal(constructions, 2);
      assert.deepEqual(deleted, [scopeKey]);
      assert.equal(store.get(valuesAtom)[scopeKey], undefined);
      const nextMarker = JSON.parse([...storage.entries.values()][0]!);
      assert.equal(
        nextMarker.nextDueAt,
        now + expiresInOneHour + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS
      );
    });
  });

  it('treats malformed markers and clock rollback as due and retries after marker expiry', async () => {
    await withBrowser(async () => {
      const { sweepWorktreeReviewDraftsIfDue, WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const { store, fakeDatabase } = createCountingDatabase();
      let constructions = 0;
      const createDb = () => {
        constructions += 1;
        return fakeDatabase;
      };
      const baseOptions = { store, createDb };
      const validStorage = createFakeStorage();
      await sweepWorktreeReviewDraftsIfDue({
        ...baseOptions,
        storage: validStorage,
        now: () => now,
      });
      assert.equal(constructions, 1);
      const [markerKey, markerRaw] = [...validStorage.entries.entries()][0]!;

      for (const raw of [
        '{not-json',
        JSON.stringify({ version: 1, nextDueAt: -1 }),
        JSON.stringify({ version: 2, nextDueAt: now + 1000 }),
      ]) {
        const malformedStorage = createFakeStorage({ [markerKey]: raw });
        const beforeMalformed: number = constructions;
        await sweepWorktreeReviewDraftsIfDue({
          ...baseOptions,
          storage: malformedStorage,
          now: () => now,
        });
        assert.equal(constructions, beforeMalformed + 1);
      }

      const rollbackStorage = createFakeStorage({ [markerKey]: markerRaw });
      const beforeRollback = constructions;
      await sweepWorktreeReviewDraftsIfDue({
        ...baseOptions,
        storage: rollbackStorage,
        now: () => now - WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS,
      });
      assert.equal(constructions, beforeRollback + 1);
      const rolledMarker = JSON.parse([...rollbackStorage.entries.values()][0]!);
      assert.ok(rolledMarker.nextDueAt <= now + 1);
    });
  });

  it('sweeps and persists drafts when marker storage is inaccessible or failing', async () => {
    await withBrowser(async () => {
      const { sweepWorktreeReviewDraftsIfDue, createWorktreeReviewPersistence } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const storage = {
        getItem() {
          throw new Error('storage unavailable');
        },
        setItem() {
          throw new Error('storage unavailable');
        },
        removeItem() {
          throw new Error('storage unavailable');
        },
      };
      const draft = draftWithFixtureText('failing storage draft body');
      const { store, valuesAtom, fakeDatabase } = createCountingDatabase({
        [scopeKey]: { ...draft, savedAt: now },
      });
      let constructions = 0;
      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now,
        store,
        createDb: () => {
          constructions += 1;
          return fakeDatabase;
        },
      });
      assert.equal(constructions, 1);
      const persistence = createWorktreeReviewPersistence({
        storage,
        now: () => now,
        store,
        createDb: () => fakeDatabase,
      });
      assert.deepEqual(await persistence.load(scopeKey), draft);
      const savedDraft = draftWithFixtureText('saved with failing storage');
      await persistence.save(scopeKey, savedDraft);
      assert.deepEqual(store.get(valuesAtom)[scopeKey], { ...savedDraft, savedAt: now });
    });
  });

  it('invalidates an incomplete sweep marker and retries cleanup on a later load', async () => {
    await withBrowser(async () => {
      const {
        sweepWorktreeReviewDraftsIfDue,
        WORKTREE_REVIEW_DRAFT_RETENTION_MS,
        WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS,
      } = persistenceModule();
      const now = 1_800_000_000_000;
      const markerKey = 'kilocode-worktree-review-draft-maintenance';
      const storage = createFakeStorage({
        [markerKey]: JSON.stringify({ version: 1, nextDueAt: now - 1 }),
      });
      const valuesAtom = atom<Record<string, unknown>>({
        [scopeKey]: { ...emptyDraft, savedAt: now - WORKTREE_REVIEW_DRAFT_RETENTION_MS },
      });
      const store = createStore();
      let shouldFail = true;
      const deleted: string[] = [];
      const fakeDatabase = {
        items: atom(get => get(valuesAtom)),
        item: (key: string) => atom(get => get(valuesAtom)[key]),
        set: atom(null, (get, set, key: string, value: unknown) => {
          set(valuesAtom, { ...get(valuesAtom), [key]: value });
        }),
        delete: atom(null, (get, set, key: string) => {
          if (shouldFail) throw new Error('delete failed');
          deleted.push(key);
          const next = { ...get(valuesAtom) };
          delete next[key];
          set(valuesAtom, next);
        }),
        clear: atom(null, () => {}),
      } as unknown as MiniDb<StoredWorktreeReviewDraft>;
      let constructions = 0;
      const previousError = console.error;
      console.error = () => {};
      try {
        const createDb = () => {
          constructions += 1;
          return fakeDatabase;
        };
        await sweepWorktreeReviewDraftsIfDue({
          storage,
          now: () => now,
          store,
          createDb,
        });
        assert.equal(constructions, 1);
        assert.equal(storage.entries.has(markerKey), false);
        assert.deepEqual(deleted, []);

        shouldFail = false;
        await sweepWorktreeReviewDraftsIfDue({
          storage,
          now: () => now,
          store,
          createDb,
        });
        assert.equal(constructions, 2);
        assert.deepEqual(deleted, [scopeKey]);
        assert.equal(store.get(valuesAtom)[scopeKey], undefined);
        const marker = JSON.parse([...storage.entries.values()][0]!);
        assert.equal(marker.nextDueAt, now + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS);
      } finally {
        console.error = previousError;
      }
    });
  });

  it('still validates requested drafts when the full sweep is skipped', async () => {
    await withBrowser(async () => {
      const { sweepWorktreeReviewDraftsIfDue, createWorktreeReviewPersistence } =
        persistenceModule();
      const now = 1_800_000_000_000;
      const storage = createFakeStorage();
      const { store, fakeDatabase } = createCountingDatabase();
      await sweepWorktreeReviewDraftsIfDue({
        storage,
        now: () => now,
        store,
        createDb: () => fakeDatabase,
      });
      const otherKey = JSON.stringify(['user-one', null, 'worktree-two']);
      const {
        store: nextStore,
        valuesAtom,
        deleted,
        fakeDatabase: nextDatabase,
      } = createCountingDatabase({
        [scopeKey]: {
          ...emptyDraft,
          savedAt: now - 30 * 24 * 60 * 60 * 1000,
        },
        [otherKey]: {
          ...emptyDraft,
          savedAt: now - 30 * 24 * 60 * 60 * 1000,
        },
      });
      const persistence = createWorktreeReviewPersistence({
        storage,
        now: () => now,
        store: nextStore,
        createDb: () => nextDatabase,
      });
      assert.equal(await persistence.load(scopeKey), null);
      assert.deepEqual(deleted, [scopeKey]);
      assert.ok(nextStore.get(valuesAtom)[otherKey]);
    });
  });
});
