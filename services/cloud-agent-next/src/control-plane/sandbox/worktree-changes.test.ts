import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import { retryableMethodNames } from '../../utils/retryable-registry.js';
import { SandboxControlV2 } from './sandbox-do.js';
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
      createChanges(
        createStore({ [`${prefix}worktree_changes`]: { revision: 0 } }).store
      ).readSnapshot(worktreeId)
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

  it.each([
    ['revision', { ...fileRecord, revision: 8 }],
    ['path', { ...fileRecord, path: 'src/other.ts' }],
    ['scope', { ...fileRecord, scope: 'against-base-branch' }],
    [
      'content source',
      {
        ...fileRecord,
        content: { status: 'available', source: 'deleted-original', text: 'stale' },
      },
    ],
  ])('answers not_captured when the stored file record has a mismatched %s', (_field, record) => {
    const fixture = createStore({
      [`${prefix}worktree_changes`]: snapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: record,
    });

    expect(
      createChanges(fixture.store).readFile(worktreeId, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        expectedRevision: 9,
      })
    ).toEqual({ status: 'not_captured' });
  });

  it('requires deleted-original content for a deleted summary entry and rejects current content', () => {
    const deletedSnapshot = {
      ...snapshot,
      files: [{ ...snapshot.files[0], status: 'deleted' }],
    };
    const query = { path: 'src/a.ts', scope: 'uncommitted', expectedRevision: 9 };
    const valid = createStore({
      [`${prefix}worktree_changes`]: deletedSnapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: {
        ...fileRecord,
        content: { status: 'available', source: 'deleted-original', text: 'original\n' },
      },
    });
    expect(createChanges(valid.store).readFile(worktreeId, query)).toMatchObject({
      status: 'available',
      file: { content: { source: 'deleted-original', text: 'original\n' } },
    });

    const invalid = createStore({
      [`${prefix}worktree_changes`]: deletedSnapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: {
        ...fileRecord,
        content: { status: 'available', source: 'current', text: 'current\n' },
      },
    });
    expect(createChanges(invalid.store).readFile(worktreeId, query)).toEqual({
      status: 'not_captured',
    });
  });

  it('accepts unavailable content without a source and returns an omitted diff status', () => {
    const fixture = createStore({
      [`${prefix}worktree_changes`]: snapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: {
        ...fileRecord,
        diff: { status: 'omitted', reason: 'too_large' },
        content: { status: 'unavailable', reason: 'capture_failed' },
      },
    });

    expect(
      createChanges(fixture.store).readFile(worktreeId, {
        path: 'src/a.ts',
        scope: 'uncommitted',
        expectedRevision: 9,
      })
    ).toMatchObject({
      status: 'omitted',
      file: {
        diff: { status: 'omitted', reason: 'too_large' },
        content: { status: 'unavailable', reason: 'capture_failed' },
      },
    });
  });

  it('answers not_captured for a malformed manifest or a malformed stored record', () => {
    const query = { path: 'src/a.ts', scope: 'uncommitted', expectedRevision: 9 };
    const malformedSnapshot = createStore({
      [`${prefix}worktree_changes`]: { revision: 0 },
    });
    expect(createChanges(malformedSnapshot.store).readFile(worktreeId, query)).toEqual({
      status: 'not_captured',
    });
    expect(malformedSnapshot.get).toHaveBeenCalledTimes(1);

    const malformedRecord = createStore({
      [`${prefix}worktree_changes`]: snapshot,
      [`${prefix}worktree_file:uncommitted\0src/a.ts`]: { ...fileRecord, revision: 'nope' },
    });
    expect(createChanges(malformedRecord.store).readFile(worktreeId, query)).toEqual({
      status: 'not_captured',
    });
    expect(malformedRecord.get).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid query before touching storage', () => {
    const fixture = createStore({ [`${prefix}worktree_changes`]: snapshot });

    expect(() =>
      createChanges(fixture.store).readFile(worktreeId, { path: '../escape', expectedRevision: 9 })
    ).toThrow('Invalid worktree file query');
    expect(fixture.get).not.toHaveBeenCalled();
    expect(fixture.transactionSync).not.toHaveBeenCalled();
  });
});

describe('SandboxControl worktree read RPCs', () => {
  it('reads the shared snapshot and one file record directly and marks both retryable', async () => {
    const queries: unknown[] = [];
    const instance = {
      initialized: Promise.resolve(),
      worktreeChanges: {
        readSnapshot: (id: string) => (id === worktreeId ? snapshot : null),
        readFile: (id: string, query: unknown) => {
          queries.push([id, query]);
          return {
            status: 'available',
            file: fileRecord,
            capturedAt: snapshot.capturedAt,
            comparison: snapshot.comparison,
          };
        },
      },
    } as unknown as SandboxControlV2;
    const query = { path: 'src/a.ts', scope: 'uncommitted', expectedRevision: 9 };

    await expect(
      SandboxControlV2.prototype.readWorkspaceChanges.call(instance, worktreeId)
    ).resolves.toEqual(snapshot);
    await expect(
      SandboxControlV2.prototype.readWorkspaceChangeFile.call(instance, worktreeId, query)
    ).resolves.toMatchObject({ status: 'available', file: fileRecord });
    expect(queries).toEqual([[worktreeId, query]]);
    const retryable = retryableMethodNames(SandboxControlV2.prototype);
    expect(retryable).toContain('readWorkspaceChanges');
    expect(retryable).toContain('readWorkspaceChangeFile');
  });

  it('waits for initialization before reading stored worktree changes', async () => {
    const initialized = Promise.withResolvers<void>();
    const readSnapshot = vi.fn(() => snapshot);
    const readFile = vi.fn(() => ({
      status: 'available' as const,
      file: fileRecord,
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    }));
    const instance = {
      initialized: initialized.promise,
      worktreeChanges: { readSnapshot, readFile },
    } as unknown as SandboxControlV2;
    const query = { path: 'src/a.ts', scope: 'uncommitted', expectedRevision: 9 };

    const changes = SandboxControlV2.prototype.readWorkspaceChanges.call(instance, worktreeId);
    const file = SandboxControlV2.prototype.readWorkspaceChangeFile.call(
      instance,
      worktreeId,
      query
    );
    await Promise.resolve();
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();

    initialized.resolve();
    await expect(changes).resolves.toEqual(snapshot);
    await expect(file).resolves.toMatchObject({ status: 'available', file: fileRecord });
    expect(readSnapshot).toHaveBeenCalledExactlyOnceWith(worktreeId);
    expect(readFile).toHaveBeenCalledExactlyOnceWith(worktreeId, query);
  });
});
