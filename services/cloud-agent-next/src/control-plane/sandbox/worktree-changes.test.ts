import { describe, expect, it, vi } from 'vitest';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  WORKTREE_FILE_SCHEMA_VERSION,
  worktreeFileIdentity,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
  WORKTREE_STATES_KEY,
  type WorktreeChangesContext,
  type WorktreeSnapshotCacheOptions,
} from '../../sandbox-session/worktree-changes.js';
import type { ControlPlaneControlResult } from '../../shared/control-plane-protocol.js';
import { createSharedWorktreeChanges } from './worktree-changes.js';

const WORKTREE_ID = 'worktree_test';
const PREFIX = `worktree_changes/${WORKTREE_ID}/`;
const CHANGES_KEY = `${PREFIX}${WORKTREE_CHANGES_KEY}`;
const DELETION_KEY = `worktree_deletion/${WORKTREE_ID}`;
const SOURCE_KEY = `${PREFIX}source`;

const context: WorktreeChangesContext = {
  session: { sessionId: 'workspace_test', kiloSessionId: 'kilo_test', directory: '/app' },
  ownerId: 'user_test',
  sandboxId: 'sandbox_test',
  worktreeId: WORKTREE_ID,
  provider: 'cloudflare',
  repository: { type: 'github', source: 'test/repo' },
  baseRef: 'refs/remotes/origin/main',
};

const comparison = {
  baseRef: 'refs/remotes/origin/main',
  head: 'b'.repeat(40),
  mergeBase: 'a'.repeat(40),
};

function listedFile(path: string, revision: number) {
  return {
    path,
    status: 'modified' as const,
    additions: 1,
    deletions: 1,
    tracked: true,
    binary: false,
    countsComplete: true,
    revision,
  };
}

function snapshot(
  revision: number,
  capturedAt = '2026-08-26T12:00:00.000Z',
  files: WorktreeChangesSnapshot['files'] = [listedFile('src/example.ts', revision)]
): WorktreeChangesSnapshot {
  return {
    schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
    capturedAt,
    revision,
    comparison,
    files,
    truncated: false,
  };
}

function record(path: string, revision: number): WorktreeFileRecord {
  return {
    schemaVersion: WORKTREE_FILE_SCHEMA_VERSION,
    revision,
    path,
    diff: { status: 'available', patch: `diff ${path}` },
    content: { status: 'available', source: 'current', text: `text ${path}` },
  };
}

function savedInput(snapshotValue: WorktreeChangesSnapshot, files: WorktreeFileRecord[]) {
  return { context, saved: { snapshot: snapshotValue, files } };
}

function fakeStorage(seed: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(seed));
  const reads: string[] = [];
  const lists: string[] = [];
  const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];
  const transactions = { count: 0 };
  const transactionDeletes: number[] = [];
  let transactionDepth = 0;
  let deletesOutsideTransaction = 0;
  const deleted: string[] = [];
  let failNextTransactionCommit = false;
  let transactionMiddleware: <T>(callback: () => T) => T = callback => callback();
  let failTransactionCommitOnCall: number | undefined;
  const restore = (before: Map<string, unknown>) => {
    values.clear();
    for (const [key, value] of before) values.set(key, value);
  };
  const storage = {
    kv: {
      get: (key: string) => {
        reads.push(key);
        return values.get(key);
      },
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => {
        if (transactionDepth === 0) deletesOutsideTransaction++;
        else transactionDeletes[transactionDeletes.length - 1]++;
        deleted.push(key);
        return values.delete(key);
      },
      list: (options: { prefix?: string; limit?: number; startAfter?: string } = {}) => {
        const { prefix, limit, startAfter } = options;
        lists.push(prefix ?? '');
        listCalls.push({ ...options });
        let entries = [...values]
          .filter(([key]) => prefix === undefined || key.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        if (startAfter !== undefined) entries = entries.filter(([key]) => key > startAfter);
        if (limit !== undefined) entries = entries.slice(0, limit);
        return entries;
      },
    },
    transactionSync: <T>(callback: () => T) => {
      transactions.count++;
      transactionDeletes.push(0);
      transactionDepth++;
      const before = new Map(values);
      try {
        const result = transactionMiddleware(callback);
        if (failNextTransactionCommit || failTransactionCommitOnCall === transactions.count) {
          failNextTransactionCommit = false;
          failTransactionCommitOnCall = undefined;
          restore(before);
          throw new Error('transaction commit failed');
        }
        return result;
      } catch (error) {
        restore(before);
        throw error;
      } finally {
        transactionDepth--;
      }
    },
  };
  return {
    values,
    reads,
    lists,
    listCalls,
    transactions,
    transactionDeletes,
    readCount: (key: string) => reads.filter(read => read === key).length,
    deletesOutsideTransaction: () => deletesOutsideTransaction,
    deleted: () => deleted,
    failNextTransactionCommit: () => {
      failNextTransactionCommit = true;
    },
    withTransactionMiddleware: (middleware: (callback: () => unknown) => unknown) => {
      transactionMiddleware = middleware as <T>(callback: () => T) => T;
    },
    failTransactionCommitOnCall: (call: number) => {
      failTransactionCommitOnCall = call;
    },
    storage: storage as unknown as DurableObjectStorage,
  };
}

function fixture(
  options: {
    seed?: Record<string, unknown>;
    capture?: () => Promise<ControlPlaneControlResult>;
    snapshotCache?: WorktreeSnapshotCacheOptions;
  } = {}
) {
  const fake = fakeStorage(options.seed);
  const onSnapshot = vi.fn();
  const capture = vi.fn(
    options.capture ??
      (async (): Promise<ControlPlaneControlResult> => ({
        ok: false,
        error: { code: 'failed', message: 'capture failed', retryable: true },
      }))
  );
  const changes = createSharedWorktreeChanges({
    storage: fake.storage,
    capture,
    onSnapshot,
    snapshotCache: options.snapshotCache,
  });
  return { ...fake, changes, capture, onSnapshot };
}

const steadyStateCalls: [
  string,
  (changes: ReturnType<typeof createSharedWorktreeChanges>) => unknown,
][] = [
  ['get', changes => changes.get({ context })],
  [
    'getFile',
    changes =>
      changes.getFile(
        { context },
        { path: 'src/example.ts', expectedRevision: 1, scope: 'against-base-branch' }
      ),
  ],
  ['savedStates', changes => changes.savedStates({ context })],
  ['recovery', changes => changes.recovery({ context })],
];

describe('shared worktree changes', () => {
  it('reads only the saved snapshot key for getSavedSnapshot', () => {
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [SOURCE_KEY]: 'live',
        [DELETION_KEY]: { worktreeId: WORKTREE_ID },
      },
    });

    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toEqual(snapshot(3));
    expect(f.reads).toEqual([CHANGES_KEY]);
    expect(f.lists).toEqual([]);
    expect(f.values.get(CHANGES_KEY)).toEqual(snapshot(3));
  });

  it('reads only the snapshot and targeted file record for getSavedFile', () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [fileKey]: record('src/example.ts', 3),
        [SOURCE_KEY]: 'live',
        [DELETION_KEY]: { worktreeId: WORKTREE_ID },
      },
    });

    expect(
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 3 })
    ).toMatchObject({ status: 'available', file: { path: 'src/example.ts', revision: 3 } });
    expect(f.reads).toEqual([CHANGES_KEY, fileKey]);
    expect(f.lists).toEqual([]);
    expect(f.transactions.count).toBe(1);
  });

  it('returns null for getSavedSnapshot when no capture or an invalid snapshot is stored', () => {
    const missing = fixture();
    expect(missing.changes.getSavedSnapshot(WORKTREE_ID)).toBeNull();
    expect(() => missing.changes.getSavedSnapshot('')).toThrow(
      'Shared worktree changes require a worktree'
    );
    const invalid = fixture({ seed: { [CHANGES_KEY]: { invalid: true } } });
    expect(invalid.changes.getSavedSnapshot(WORKTREE_ID)).toBeNull();
  });

  it('rejects an invalid getSavedFile query', () => {
    const f = fixture();
    expect(() =>
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 0 })
    ).toThrow('Invalid worktree file query');
    expect(() =>
      f.changes.getSavedFile(WORKTREE_ID, { path: '../escape', expectedRevision: 1 })
    ).toThrow('Invalid worktree file query');
    expect(() =>
      f.changes.getSavedFile('', { path: 'src/example.ts', expectedRevision: 1 })
    ).toThrow('Shared worktree changes require a worktree');
  });

  it('returns not_captured for getSavedFile when the saved snapshot is missing or invalid', () => {
    const query = { path: 'src/example.ts', expectedRevision: 3 };
    const missing = fixture();
    expect(missing.changes.getSavedFile(WORKTREE_ID, query)).toEqual({ status: 'not_captured' });
    const invalid = fixture({ seed: { [CHANGES_KEY]: { invalid: true } } });
    expect(invalid.changes.getSavedFile(WORKTREE_ID, query)).toEqual({ status: 'not_captured' });
  });

  it('returns no_longer_listed for a file outside the saved capture', () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });

    expect(
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/other.ts', expectedRevision: 3 })
    ).toEqual({ status: 'no_longer_listed', currentRevision: 3 });
    expect(
      f.changes.getSavedFile(WORKTREE_ID, {
        path: 'src/example.ts',
        scope: 'against-base-branch',
        expectedRevision: 3,
      })
    ).toEqual({ status: 'no_longer_listed', currentRevision: 3 });
  });

  it('returns stale with the listed revision when the expected revision differs', () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });

    expect(
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 2 })
    ).toEqual({ status: 'stale', currentRevision: 3 });
    expect(f.reads).toEqual([CHANGES_KEY]);
  });

  it('returns not_captured when the stored file record is missing or invalid', () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const query = { path: 'src/example.ts', expectedRevision: 3 };

    const missing = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });
    expect(missing.changes.getSavedFile(WORKTREE_ID, query)).toEqual({ status: 'not_captured' });

    const invalid = fixture({
      seed: { [CHANGES_KEY]: snapshot(3), [fileKey]: { invalid: true } },
    });
    expect(invalid.changes.getSavedFile(WORKTREE_ID, query)).toEqual({ status: 'not_captured' });
  });

  it.each([
    ['revision', record('src/example.ts', 2)],
    ['path', { ...record('src/example.ts', 3), path: 'src/other.ts' }],
    ['scope', { ...record('src/example.ts', 3), scope: 'uncommitted' }],
    [
      'content source',
      {
        ...record('src/example.ts', 3),
        content: { status: 'available' as const, source: 'deleted-original' as const, text: 'old' },
      },
    ],
  ] as const)(
    'returns not_captured when the stored record mismatches the listing on %s',
    (_field, stored) => {
      const listed = listedFile('src/example.ts', 3);
      const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
      const f = fixture({
        seed: { [CHANGES_KEY]: snapshot(3), [fileKey]: stored },
      });

      expect(
        f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 3 })
      ).toEqual({ status: 'not_captured' });
    }
  );

  it('requires deleted-original content for a listed deletion', () => {
    const listed = { ...listedFile('src/example.ts', 3), status: 'deleted' as const };
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const query = { path: 'src/example.ts', expectedRevision: 3 };
    const deletedOriginal = {
      ...record('src/example.ts', 3),
      content: { status: 'available' as const, source: 'deleted-original' as const, text: 'old' },
    };

    const accepted = fixture({
      seed: { [CHANGES_KEY]: snapshot(3, undefined, [listed]), [fileKey]: deletedOriginal },
    });
    expect(accepted.changes.getSavedFile(WORKTREE_ID, query)).toMatchObject({
      status: 'available',
      file: { content: { source: 'deleted-original' } },
    });

    const rejected = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3, undefined, [listed]),
        [fileKey]: record('src/example.ts', 3),
      },
    });
    expect(rejected.changes.getSavedFile(WORKTREE_ID, query)).toEqual({ status: 'not_captured' });
  });

  it.each(steadyStateCalls)(
    'does not read deletion or migration state on steady-state %s',
    (_name, call) => {
      const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3), [SOURCE_KEY]: 'live' } });

      call(f.changes);

      expect(f.readCount(DELETION_KEY)).toBe(0);
      expect(f.readCount(CHANGES_KEY)).toBe(1);
    }
  );

  it('reads the stored snapshot once during migration evaluation and promotes matching files', async () => {
    const files = [listedFile('src/example.ts', 7), listedFile('src/stale.ts', 7)];
    const f = fixture();

    await f.changes.get(
      savedInput(snapshot(7, undefined, files), [
        record('src/example.ts', 7),
        record('src/stale.ts', 6),
      ])
    );

    // One migration read plus the steady-state read performed by get().
    expect(f.readCount(CHANGES_KEY)).toBe(2);
    expect(f.onSnapshot).toHaveBeenCalledWith(context, 7);
    expect(f.values.get(CHANGES_KEY)).toMatchObject({ revision: 7 });
    const persistedFiles = [...f.values.keys()].filter(key =>
      key.startsWith(`${PREFIX}${WORKTREE_FILE_PREFIX}`)
    );
    expect(persistedFiles).toEqual([
      `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listedFile('src/example.ts', 7))}`,
    ]);
    expect(f.values.get(SOURCE_KEY)).toBe('migration');
    expect(f.values.has(`${PREFIX}${WORKTREE_RECOVERY_KEY}`)).toBe(false);
  });

  it('deletes only obsolete file keys when promoting a migration', async () => {
    const retained = listedFile('src/example.ts', 7);
    const obsolete = listedFile('src/obsolete.ts', 7);
    const retainedKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(retained)}`;
    const obsoleteKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(obsolete)}`;
    const f = fixture({
      seed: {
        [retainedKey]: record('src/example.ts', 6),
        [obsoleteKey]: record('src/obsolete.ts', 6),
      },
    });

    await f.changes.get(savedInput(snapshot(7), [record('src/example.ts', 7)]));

    expect(f.deleted().filter(key => key.startsWith(`${PREFIX}${WORKTREE_FILE_PREFIX}`))).toEqual([
      obsoleteKey,
    ]);
    expect(f.values.get(retainedKey)).toEqual(record('src/example.ts', 7));
    expect(f.values.has(obsoleteKey)).toBe(false);
  });

  it('skips migration without reading stored changes when deletion has started', async () => {
    const f = fixture({ seed: { [DELETION_KEY]: { worktreeId: WORKTREE_ID } } });
    const initialKeys = [...f.values.keys()];

    await f.changes.get(savedInput(snapshot(7), [record('src/example.ts', 7)]));

    expect(f.readCount(DELETION_KEY)).toBe(1);
    // Only get()'s steady-state read; no pre-migration read.
    expect(f.readCount(CHANGES_KEY)).toBe(1);
    expect(f.onSnapshot).not.toHaveBeenCalled();
    expect([...f.values.keys()]).toEqual(initialKeys);
  });

  it('preserves recomputed revision rebasing against a newer live snapshot', async () => {
    const previous = snapshot(2, '2026-08-27T12:00:00.000Z');
    const f = fixture({ seed: { [CHANGES_KEY]: previous, [SOURCE_KEY]: 'migration' } });

    await f.changes.get(savedInput(snapshot(5), [record('src/example.ts', 5)]));

    expect(f.onSnapshot).toHaveBeenCalledWith(context, 6);
    expect(f.values.get(CHANGES_KEY)).toMatchObject({
      revision: 6,
      capturedAt: previous.capturedAt,
      files: previous.files,
    });
    expect(f.values.get(`${PREFIX}${WORKTREE_STATES_KEY}`)).toEqual({
      revision: 6,
      states: [
        {
          path: 'src/example.ts',
          revision: 2,
          diff: { status: 'omitted', reason: 'inconsistent' },
          content: { status: 'unavailable', reason: 'inconsistent' },
        },
      ],
    });
  });

  it('parses legacy records and derives rebased states outside the transaction', async () => {
    const previous = snapshot(2, '2026-08-27T12:00:00.000Z');
    const listed = previous.files[0]!;
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const f = fixture({
      seed: {
        [CHANGES_KEY]: previous,
        [SOURCE_KEY]: 'migration',
        [fileKey]: {
          ...record('src/example.ts', 2),
          diff: { status: 'available', patch: 'x'.repeat(50_000) },
          content: { status: 'available', source: 'current', text: 'y'.repeat(20_000) },
        },
      },
    });
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    let insideTransaction = 0;
    f.withTransactionMiddleware(callback => {
      const before = charCodeAt.mock.calls.length;
      try {
        return callback();
      } finally {
        insideTransaction += charCodeAt.mock.calls.length - before;
      }
    });
    try {
      charCodeAt.mockClear();
      await f.changes.get(savedInput(snapshot(5), [record('src/example.ts', 5)]));
    } finally {
      charCodeAt.mockRestore();
    }

    expect(insideTransaction).toBe(0);
    expect(f.values.get(`${PREFIX}${WORKTREE_STATES_KEY}`)).toEqual({
      revision: 6,
      states: [
        {
          path: 'src/example.ts',
          revision: 2,
          diff: { status: 'available' },
          content: { status: 'available', source: 'current' },
        },
      ],
    });
  });

  it('preserves invalid stored snapshot semantics', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: { invalid: true }, [SOURCE_KEY]: 'migration' } });

    const output = await f.changes.get(savedInput(snapshot(3), [record('src/example.ts', 3)]));

    expect(output).toEqual({ snapshot: null });
    expect(f.readCount(CHANGES_KEY)).toBe(2);
    expect(f.onSnapshot).not.toHaveBeenCalled();
    expect(f.values.get(CHANGES_KEY)).toEqual({ invalid: true });
  });

  it('returns capture errors without reading stored changes', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });

    const output = await f.changes.refresh({ context });

    expect(output.status).toBe('failed');
    // Only capture()'s initial steady-state read.
    expect(f.readCount(CHANGES_KEY)).toBe(1);
  });

  it('fences successful captures superseded by a newer stored revision', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });
    f.capture.mockImplementation(async () => {
      // Simulate a concurrent snapshot advance to the capture's requested revision.
      f.values.set(CHANGES_KEY, snapshot(4));
      return { ok: true, result: {} };
    });

    const output = await f.changes.refresh({ context });

    expect(output.status).toBe('failed');
    expect(f.capture).toHaveBeenCalledTimes(1);
  });

  it('reuses a bounded parsed snapshot cache across saved reads and keeps cached state immutable', () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const f = fixture({
      seed: { [CHANGES_KEY]: snapshot(3), [fileKey]: record('src/example.ts', 3) },
    });

    const first = f.changes.getSavedSnapshot(WORKTREE_ID);
    expect(first).toEqual(snapshot(3));
    expect(f.readCount(CHANGES_KEY)).toBe(1);
    expect(
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 3 })
    ).toMatchObject({ status: 'available' });
    expect(f.readCount(CHANGES_KEY)).toBe(1);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toEqual(snapshot(3));
    expect(f.readCount(CHANGES_KEY)).toBe(1);
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => first?.files.push(listedFile('src/other.ts', 3))).toThrow();
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.files).toHaveLength(1);
  });

  it('evicts the oldest cached snapshot and expires entries after the ttl', () => {
    const other = 'worktree_other';
    const otherChangesKey = `worktree_changes/${other}/${WORKTREE_CHANGES_KEY}`;
    const now = 1_000;
    let clock = now;
    const f = fixture({
      seed: { [CHANGES_KEY]: snapshot(3), [otherChangesKey]: snapshot(4) },
      snapshotCache: { maxSize: 1, ttlMs: 100, now: () => clock },
    });

    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    expect(f.readCount(CHANGES_KEY)).toBe(1);

    expect(f.changes.getSavedSnapshot(other)?.revision).toBe(4);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    expect(f.readCount(CHANGES_KEY)).toBe(2);

    clock += 100;
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    expect(f.readCount(CHANGES_KEY)).toBe(3);
  });

  it('writes a compact projection atomically during migration, including inconsistent entries', async () => {
    const files = [listedFile('src/example.ts', 7), listedFile('src/missing.ts', 7)];
    const f = fixture();

    await f.changes.get(savedInput(snapshot(7, undefined, files), [record('src/example.ts', 7)]));

    expect(f.values.get(`${PREFIX}${WORKTREE_STATES_KEY}`)).toEqual({
      revision: 7,
      states: [
        {
          path: 'src/example.ts',
          revision: 7,
          diff: { status: 'available' },
          content: { status: 'available', source: 'current' },
        },
        {
          path: 'src/missing.ts',
          revision: 7,
          diff: { status: 'omitted', reason: 'inconsistent' },
          content: { status: 'unavailable', reason: 'inconsistent' },
        },
      ],
    });

    const listsBefore = f.lists.length;
    const states = f.changes.savedStates({ context }).states;
    expect(states).toHaveLength(2);
    expect(states[1]).toMatchObject({
      path: 'src/missing.ts',
      diff: { status: 'omitted', reason: 'inconsistent' },
    });
    expect(f.lists.length).toBe(listsBefore);
  });

  it('serves repeated change-state polls from the projection without rescanning file records', async () => {
    const files = Array.from({ length: 32 }, (_, index) => listedFile(`src/f-${index}.ts`, 3));
    const seed: Record<string, unknown> = {
      [CHANGES_KEY]: snapshot(3, undefined, files),
    };
    for (const listed of files) {
      seed[`${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`] = record(
        listed.path,
        3
      );
    }
    const f = fixture({ seed });

    const first = f.changes.savedStates({ context });
    expect(first.states).toHaveLength(files.length);
    const listsAfterFirst = f.lists.length;
    const readsAfterFirst = f.reads.length;

    const second = f.changes.savedStates({ context });
    expect(second.states).toEqual(first.states);
    expect(f.lists.length).toBe(listsAfterFirst);
    expect(f.reads.length - readsAfterFirst).toBe(1);
    expect(f.values.get(`${PREFIX}${WORKTREE_STATES_KEY}`)).toEqual({
      revision: 3,
      states: first.states,
    });
  });

  it('does not publish or cache snapshot or projection writes from a failed migration transaction', async () => {
    const f = fixture();
    f.failNextTransactionCommit();

    expect(() => f.changes.get(savedInput(snapshot(7), [record('src/example.ts', 7)]))).toThrow(
      'transaction commit failed'
    );

    expect(f.values.has(CHANGES_KEY)).toBe(false);
    expect(f.values.has(`${PREFIX}${WORKTREE_STATES_KEY}`)).toBe(false);
    expect(await f.changes.get({ context })).toEqual({ snapshot: null });
  });

  it('purges only the requested worktree prefix inside one bounded transaction and invalidates its cache', async () => {
    const other = 'worktree_other';
    const otherPrefix = `worktree_changes/${other}/`;
    const otherChangesKey = `${otherPrefix}${WORKTREE_CHANGES_KEY}`;
    const otherFileKey = `${otherPrefix}${WORKTREE_FILE_PREFIX}src/other.ts`;
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [`${PREFIX}${WORKTREE_FILE_PREFIX}src/example.ts`]: record('src/example.ts', 3),
        [SOURCE_KEY]: 'live',
        [otherChangesKey]: snapshot(2),
        [otherFileKey]: record('src/other.ts', 2),
      },
    });
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    expect(f.changes.getSavedSnapshot(other)?.revision).toBe(2);

    await f.changes.purge(WORKTREE_ID);

    expect(f.transactions.count).toBe(1);
    expect(f.deletesOutsideTransaction()).toBe(0);
    expect(f.listCalls).toEqual([{ prefix: PREFIX, limit: 128 }]);
    expect([...f.values.keys()].sort()).toEqual([otherChangesKey, otherFileKey].sort());
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toBeNull();
    expect(f.changes.getSavedSnapshot(other)?.revision).toBe(2);
  });

  it('purges many worktree keys in bounded pages using startAfter cursors', async () => {
    const other = 'worktree_other';
    const otherChangesKey = `worktree_changes/${other}/${WORKTREE_CHANGES_KEY}`;
    const ownKeys = Array.from(
      { length: 300 },
      (_, index) => `${PREFIX}${WORKTREE_FILE_PREFIX}file-${String(index).padStart(4, '0')}`
    );
    const seed: Record<string, unknown> = {
      [CHANGES_KEY]: snapshot(3),
      [otherChangesKey]: snapshot(2),
    };
    for (const key of ownKeys) seed[key] = record('src/example.ts', 3);
    const f = fixture({ seed });
    const sortedOwnKeys = [...ownKeys, CHANGES_KEY].sort();
    const firstPageLast = sortedOwnKeys[127];
    const secondPageLast = sortedOwnKeys[255];

    await f.changes.purge(WORKTREE_ID);

    expect(f.listCalls).toEqual([
      { prefix: PREFIX, limit: 128 },
      { prefix: PREFIX, limit: 128, startAfter: firstPageLast },
      { prefix: PREFIX, limit: 128, startAfter: secondPageLast },
    ]);
    expect(f.transactionDeletes).toEqual([128, 128, 45]);
    expect(f.transactions.count).toBe(3);
    expect(f.deletesOutsideTransaction()).toBe(0);
    expect([...f.values.keys()]).toEqual([otherChangesKey]);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toBeNull();
  });

  it('resolves cleanly when the worktree prefix is missing or empty', async () => {
    const f = fixture({
      seed: {
        [`worktree_changes/other/${WORKTREE_CHANGES_KEY}`]: snapshot(2),
      },
    });

    await expect(f.changes.purge(WORKTREE_ID)).resolves.toBeUndefined();
    expect(f.listCalls).toEqual([{ prefix: PREFIX, limit: 128 }]);
    expect(f.transactions.count).toBe(0);
    expect(f.values.has(`worktree_changes/other/${WORKTREE_CHANGES_KEY}`)).toBe(true);
  });

  it('invalidates its cache on a failed page and retries only the remaining keys', async () => {
    const prefixKeys = Array.from(
      { length: 200 },
      (_, index) => `${PREFIX}a-file-${String(index).padStart(4, '0')}`
    );
    const seed: Record<string, unknown> = { [CHANGES_KEY]: snapshot(3) };
    for (const key of prefixKeys) seed[key] = record('src/example.ts', 3);
    const f = fixture({ seed });
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(3);
    f.values.set(CHANGES_KEY, snapshot(2));
    f.failTransactionCommitOnCall(2);

    await expect(f.changes.purge(WORKTREE_ID)).rejects.toThrow('transaction commit failed');
    expect(f.values.has(prefixKeys[0])).toBe(false);
    expect(f.values.has(prefixKeys[199])).toBe(true);
    expect(f.values.has(CHANGES_KEY)).toBe(true);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)?.revision).toBe(2);

    await f.changes.purge(WORKTREE_ID);
    expect([...f.values.keys()]).toEqual([]);
    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toBeNull();
  });

  it('returns bundled states with the shared refresh when requested', async () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [fileKey]: record('src/example.ts', 3),
      },
    });

    const output = await f.changes.refresh({ context }, { includeChangeStates: true });

    expect(output).toEqual({
      status: 'failed',
      snapshot: snapshot(3),
      states: [
        {
          path: 'src/example.ts',
          revision: 3,
          diff: { status: 'available' },
          content: { status: 'available', source: 'current' },
        },
      ],
    });
    expect(await f.changes.refresh({ context })).toEqual({
      status: 'failed',
      snapshot: snapshot(3),
    });
    expect(f.values.get(`${PREFIX}${WORKTREE_STATES_KEY}`)).toEqual({
      revision: 3,
      states: output.states,
    });
  });

  it('serves failed refresh states without scanning file records', async () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const states = [
      {
        path: 'src/example.ts',
        revision: 3,
        diff: { status: 'available' as const },
        content: { status: 'available' as const, source: 'current' as const },
      },
    ];
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [fileKey]: record('src/example.ts', 3),
        [`${PREFIX}${WORKTREE_STATES_KEY}`]: { revision: 3, states },
      },
    });

    const output = await f.changes.refresh({ context }, { includeChangeStates: true });

    expect(output).toEqual({ status: 'failed', snapshot: snapshot(3), states });
    expect(f.lists.filter(prefix => prefix === `${PREFIX}${WORKTREE_FILE_PREFIX}`)).toEqual([]);
  });

  it('returns bundled inconsistent states when a saved file record is missing', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });

    const output = await f.changes.refresh({ context }, { includeChangeStates: true });

    expect(output.states).toEqual([
      {
        path: 'src/example.ts',
        revision: 3,
        diff: { status: 'omitted', reason: 'inconsistent' },
        content: { status: 'unavailable', reason: 'inconsistent' },
      },
    ]);
  });

  it('returns bundled empty states for an empty saved snapshot', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3, undefined, []) } });

    const output = await f.changes.refresh({ context }, { includeChangeStates: true });

    expect(output.states).toEqual([]);
  });

  it('never pairs an earlier requested state bundle with a trailing capture snapshot', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let captureCalls = 0;
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listedFile('src/example.ts', 4))}`;
    const f = fixture({
      seed: { [CHANGES_KEY]: snapshot(3) },
      capture: async () => {
        captureCalls += 1;
        if (captureCalls === 1) await gate;
        return {
          ok: false,
          error: { code: 'failed', message: 'capture failed', retryable: true },
        };
      },
    });
    const initialized = f.changes.refresh({ context }, { includeChangeStates: true });
    await vi.waitFor(() => expect(f.capture).toHaveBeenCalledTimes(1));
    const trailing = f.changes.refresh({ context });
    f.values.set(CHANGES_KEY, snapshot(4));
    f.values.set(fileKey, record('src/example.ts', 4));
    release();

    const [first, second] = await Promise.all([initialized, trailing]);
    expect(second.snapshot?.revision).toBe(4);
    expect(second).not.toHaveProperty('states');
    expect(first).toEqual(second);
  });

  it('returns trailing bundled states only for the trailing capture snapshot', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let captureCalls = 0;
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listedFile('src/example.ts', 4))}`;
    const f = fixture({
      seed: { [CHANGES_KEY]: snapshot(3) },
      capture: async () => {
        captureCalls += 1;
        if (captureCalls === 1) await gate;
        return {
          ok: false,
          error: { code: 'failed', message: 'capture failed', retryable: true },
        };
      },
    });
    const first = f.changes.refresh({ context });
    await vi.waitFor(() => expect(f.capture).toHaveBeenCalledTimes(1));
    const trailing = f.changes.refresh({ context }, { includeChangeStates: true });
    f.values.set(CHANGES_KEY, snapshot(4));
    f.values.set(fileKey, record('src/example.ts', 4));
    release();

    const [firstResult, secondResult] = await Promise.all([first, trailing]);
    expect(secondResult.snapshot?.revision).toBe(4);
    expect(secondResult.states).toEqual([
      {
        path: 'src/example.ts',
        revision: 4,
        diff: { status: 'available' },
        content: { status: 'available', source: 'current' },
      },
    ]);
    expect(firstResult.snapshot?.revision).toBe(4);
    expect(firstResult).not.toHaveProperty('states');
  });
});
