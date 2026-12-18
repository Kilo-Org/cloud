import { describe, expect, it, vi } from 'vitest';
import { createSharedWorktreeChanges } from './worktree-changes.js';

const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001';

const snapshot = {
  schemaVersion: 2,
  capturedAt: '2026-12-10T00:00:00.000Z',
  revision: 101,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  files: [
    {
      path: 'src/a.ts',
      scope: 'uncommitted',
      status: 'modified',
      additions: 2,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
      revision: 9,
    },
    {
      path: 'src/b.ts',
      status: 'added',
      additions: 3,
      deletions: 0,
      tracked: false,
      binary: false,
      countsComplete: true,
      revision: 101,
    },
  ],
  truncated: false,
};

const fileRecord = {
  schemaVersion: 1,
  revision: 9,
  path: 'src/a.ts',
  scope: 'uncommitted',
  diff: { status: 'available', patch: '@@ -1 +1 @@' },
  content: { status: 'available', source: 'current', text: 'export const a = 1;\n' },
};

function createStore(entries: Record<string, unknown>) {
  const data = new Map(Object.entries(entries));
  const get = vi.fn((key: string) => data.get(key));
  const put = vi.fn();
  const del = vi.fn();
  const list = vi.fn(() => {
    throw new Error('Pure reads must not list file records');
  });
  const transactionSync = vi.fn(<T>(callback: () => T): T => callback());
  return {
    store: {
      kv: { get, put, delete: del, list },
      transactionSync,
    } as unknown as DurableObjectStorage,
    get,
    put,
    del,
    list,
    transactionSync,
  };
}

function createChanges(store: DurableObjectStorage) {
  return createSharedWorktreeChanges({
    storage: store,
    capture: async () => ({ ok: true, result: null }),
    onSnapshot: () => {},
  });
}

const prefix = `worktree_changes/${worktreeId}/`;

describe('shared worktree changes pure reads', () => {
  it('reads only the snapshot manifest without listing or touching file records', () => {
    const fixture = createStore({ [`${prefix}worktree_changes`]: snapshot });
    const changes = createChanges(fixture.store);

    expect(changes.readSnapshot(worktreeId)).toEqual(snapshot);
    expect(fixture.get).toHaveBeenCalledExactlyOnceWith(`${prefix}worktree_changes`);
    expect(fixture.put).not.toHaveBeenCalled();
    expect(fixture.del).not.toHaveBeenCalled();
    expect(fixture.list).not.toHaveBeenCalled();
    expect(fixture.transactionSync).not.toHaveBeenCalled();
  });

  it('answers null for a missing or malformed snapshot', () => {
    expect(createChanges(createStore({}).store).readSnapshot(worktreeId)).toBeNull();
    expect(
      createChanges(createStore({ [`${prefix}worktree_changes`]: { revision: 0 } }).store)
        .readSnapshot(worktreeId)
    ).toBeNull();
  });

  it('reads the manifest and one file record in one read-only transaction, regardless of file count', () => {
    const fixture = createStore({
      [`${prefix}worktree_changes`]: snapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: fileRecord,
    });
    const changes = createChanges(fixture.store);

    const result = changes.readFile(worktreeId, {
      path: 'src/a.ts',
      scope: 'uncommitted',
      expectedRevision: 9,
    });

    expect(result).toMatchObject({
      status: 'available',
      file: fileRecord,
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    });
    expect(fixture.transactionSync).toHaveBeenCalledTimes(1);
    expect(fixture.get).toHaveBeenCalledTimes(2);
    expect(fixture.put).not.toHaveBeenCalled();
    expect(fixture.del).not.toHaveBeenCalled();
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it('answers not_captured, no_longer_listed and stale without reading a file record', () => {
    const none = createStore({});
    expect(
      createChanges(none.store).readFile(worktreeId, { path: 'src/a.ts', expectedRevision: 9 })
    ).toEqual({ status: 'not_captured' });
    expect(none.get).toHaveBeenCalledTimes(1);

    const unlisted = createStore({ [`${prefix}worktree_changes`]: snapshot });
    expect(
      createChanges(unlisted.store).readFile(worktreeId, {
        path: 'src/gone.ts',
        expectedRevision: 101,
      })
    ).toEqual({ status: 'no_longer_listed', currentRevision: 101 });
    expect(unlisted.get).toHaveBeenCalledTimes(1);

    const stale = createStore({ [`${prefix}worktree_changes`]: snapshot });
    expect(
      createChanges(stale.store).readFile(worktreeId, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        expectedRevision: 4,
      })
    ).toEqual({ status: 'stale', currentRevision: 9 });
    expect(stale.get).toHaveBeenCalledTimes(1);
  });

  it('answers not_captured when the stored file record disagrees with the manifest', () => {
    const fixture = createStore({
      [`${prefix}worktree_changes`]: snapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: { ...fileRecord, revision: 8 },
    });

    expect(
      createChanges(fixture.store).readFile(worktreeId, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        expectedRevision: 9,
      })
    ).toEqual({ status: 'not_captured' });
  });
});
