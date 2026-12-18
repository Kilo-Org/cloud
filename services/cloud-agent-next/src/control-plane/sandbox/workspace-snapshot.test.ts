import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_SNAPSHOT_CACHE_MAX_ENTRIES,
  WORKSPACE_SNAPSHOT_CACHE_TTL_MS,
  clearWorkspaceSnapshotAllocation,
  deleteWorkspaceSnapshot,
  discardedWorkspaceDisk,
  invalidateWorkspaceSnapshotCache,
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotRaw,
  retainedWorkspaceRestore,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
  type WorkspaceSnapshotAllocation,
  type WorkspaceSnapshotDescriptor,
} from './workspace-snapshot.js';
import { workspaceDiskAllocation } from './sqlite-schema.js';
import type { RouteDatabase } from './routes.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('retainedWorkspaceRestore', () => {
  const owner = {
    sandboxId: 'sbx-1',
    workspaceId: 'worktree_00000000-0000-4000-8000-000000000000' as const,
    directory: '/workspace/app',
    userId: 'user-1',
  };
  const disk = (
    allocationId: string,
    fields: Partial<WorkspaceSnapshotAllocation> = {}
  ): WorkspaceSnapshotAllocation => ({
    allocationId,
    runtimeIdentity: 'runtime-1',
    owner,
    invalidationGeneration: 0,
    lastMutationAt: 0,
    ...fields,
  });
  const restoredFrom = (sourceAllocationId: string) => ({ sourceAllocationId, confirmed: true });

  it('restores from the previous allocation when it prepared and went idle', () => {
    const previous = disk('alloc-b', {
      prepared: true,
      idleConnectionId: 'conn-b',
      restore: restoredFrom('alloc-a'),
    });
    expect(retainedWorkspaceRestore(previous, owner)).toEqual(restoredFrom('alloc-b'));
  });

  it('carries the source past an allocation that never prepared', () => {
    const previous = disk('alloc-b', {
      idleConnectionId: 'conn-b',
      restore: restoredFrom('alloc-a'),
    });
    expect(retainedWorkspaceRestore(previous, owner)).toEqual(restoredFrom('alloc-a'));
  });

  it('does not restore from an unprepared allocation without a source', () => {
    const previous = disk('alloc-a', { idleConnectionId: 'conn-a' });
    expect(retainedWorkspaceRestore(previous, owner)).toBeUndefined();
    expect(retainedWorkspaceRestore(previous, owner, previous.allocationId)).toBeUndefined();
  });

  it('does not restore from a prepared allocation that stopped while busy', () => {
    expect(retainedWorkspaceRestore(disk('alloc-a', { prepared: true }), owner)).toBeUndefined();
  });

  it('does not restore after Start fresh discards a prepared, idle allocation', () => {
    const previous = disk('alloc-b', {
      prepared: true,
      idleConnectionId: 'conn-b',
      restore: { ...restoredFrom('alloc-a'), retained: true },
      recovery: { allocationId: 'alloc-b', reason: 'workspace_wrapper_failed', failedAt: 1 },
    });
    expect(retainedWorkspaceRestore(discardedWorkspaceDisk(previous), owner)).toBeUndefined();
  });

  it('does not restore another owner', () => {
    const previous = disk('alloc-a', { prepared: true, idleConnectionId: 'conn-a' });
    expect(
      retainedWorkspaceRestore(previous, { ...owner, directory: '/workspace/other' })
    ).toBeUndefined();
  });
});

const WORKSPACE_ID = 'worktree_00000000-0000-4000-8000-000000000000';

function workspaceIdFor(index: number): `worktree_${string}` {
  return `worktree_00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function allocationFixture(
  overrides: Partial<WorkspaceSnapshotAllocation> = {}
): WorkspaceSnapshotAllocation {
  return {
    allocationId: 'alloc-1',
    runtimeIdentity: 'runtime-1',
    owner: {
      sandboxId: 'sbx-1',
      workspaceId: WORKSPACE_ID,
      directory: '/workspace/app',
      userId: 'user-1',
    },
    invalidationGeneration: 0,
    lastMutationAt: 0,
    ...overrides,
  };
}

function descriptorFixture(
  overrides: Partial<WorkspaceSnapshotDescriptor> = {}
): WorkspaceSnapshotDescriptor {
  return {
    sandboxId: 'sbx-1',
    workspaceId: WORKSPACE_ID,
    directory: '/workspace/app',
    userId: 'user-1',
    provider: 'cloudflare-containers',
    sourceAllocationId: 'alloc-1',
    snapshotId: 'snap-1',
    baseImage: 'image-1',
    runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
    capturedAt: 1_000,
    ...overrides,
  };
}

function conditionValue(condition: unknown): string | undefined {
  if (typeof condition === 'string') return condition;
  if (condition === null || typeof condition !== 'object') return undefined;
  const record = condition as { value?: unknown; queryChunks?: unknown };
  if (typeof record.value === 'string') return record.value;
  if (Array.isArray(record.queryChunks)) {
    for (const chunk of record.queryChunks) {
      const value = conditionValue(chunk);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

type FakeDatabaseState = { allocation?: unknown; snapshots: Map<string, unknown> };
type FakeDatabaseOps = { selects: number; upserts: number; deletes: number };

function fakeDatabase(
  initial?: { allocation?: unknown; snapshots?: Record<string, unknown> },
  shared?: { state: FakeDatabaseState; ops: FakeDatabaseOps; client: object }
) {
  const state: FakeDatabaseState = shared?.state ?? {
    allocation: initial?.allocation,
    snapshots: new Map(Object.entries(initial?.snapshots ?? {})),
  };
  const ops: FakeDatabaseOps = shared?.ops ?? { selects: 0, upserts: 0, deletes: 0 };
  const db = {
    $client: shared?.client ?? {},
    select() {
      return {
        from(table: unknown) {
          let condition: unknown;
          const query = {
            where(next: unknown) {
              condition = next;
              return query;
            },
            get() {
              ops.selects += 1;
              if (table === workspaceDiskAllocation) {
                return state.allocation === undefined
                  ? undefined
                  : { data: structuredClone(state.allocation) };
              }
              const id = conditionValue(condition);
              const value =
                id === undefined ? state.snapshots.values().next().value : state.snapshots.get(id);
              return value === undefined ? undefined : { data: structuredClone(value) };
            },
          };
          return query;
        },
      };
    },
    insert(table: unknown) {
      return {
        values(row: { data: unknown; workspace_id?: string }) {
          return {
            onConflictDoUpdate() {
              return {
                run() {
                  ops.upserts += 1;
                  if (table === workspaceDiskAllocation) {
                    state.allocation = structuredClone(row.data);
                  } else if (row.workspace_id !== undefined) {
                    state.snapshots.set(row.workspace_id, structuredClone(row.data));
                  }
                },
              };
            },
          };
        },
      };
    },
    delete(table: unknown) {
      return {
        where(condition: unknown) {
          return {
            run() {
              ops.deletes += 1;
              if (table === workspaceDiskAllocation) {
                state.allocation = undefined;
              } else {
                const id = conditionValue(condition);
                if (id === undefined) state.snapshots.clear();
                else state.snapshots.delete(id);
              }
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as RouteDatabase, state, ops };
}

describe('workspace snapshot metadata cache', () => {
  it('caches allocation reads and skips identical upserts while persisting changes', () => {
    const { db, ops } = fakeDatabase();
    const disk = allocationFixture();

    writeWorkspaceSnapshotAllocation(db, disk);
    expect(ops).toEqual({ selects: 0, upserts: 1, deletes: 0 });

    expect(readWorkspaceSnapshotAllocation(db)).toEqual(disk);
    expect(readWorkspaceSnapshotAllocation(db)).toEqual(disk);
    expect(ops.selects).toBe(0);

    writeWorkspaceSnapshotAllocation(db, { ...disk });
    expect(ops.upserts).toBe(1);

    const changed = { ...disk, idleConnectionId: 'conn-1' };
    writeWorkspaceSnapshotAllocation(db, changed);
    expect(ops.upserts).toBe(2);
    expect(readWorkspaceSnapshotAllocation(db)).toEqual(changed);
    expect(ops.selects).toBe(0);
  });

  it('validates allocation and descriptor writes before touching SQLite', () => {
    const { db, ops } = fakeDatabase();
    writeWorkspaceSnapshotAllocation(db, allocationFixture());
    writeWorkspaceSnapshot(db, descriptorFixture());
    const before = { ...ops };

    expect(() =>
      writeWorkspaceSnapshotAllocation(db, { ...allocationFixture(), allocationId: '' })
    ).toThrow();
    expect(() => writeWorkspaceSnapshot(db, { ...descriptorFixture(), snapshotId: '' })).toThrow();
    expect(ops).toEqual(before);
  });

  it('caches descriptor reads and skips identical writes while persisting changes', () => {
    const { db, ops } = fakeDatabase();
    const first = descriptorFixture();

    writeWorkspaceSnapshot(db, first);
    expect(ops.upserts).toBe(1);

    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(first);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(first);
    expect(ops.selects).toBe(0);

    writeWorkspaceSnapshot(db, { ...first });
    expect(ops.upserts).toBe(1);

    const changed = descriptorFixture({ snapshotId: 'snap-2', capturedAt: 2_000 });
    writeWorkspaceSnapshot(db, changed);
    expect(ops.upserts).toBe(2);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(changed);
    expect(ops.selects).toBe(0);
  });

  it('reads raw descriptors directly from SQLite and refreshes the cached descriptor', () => {
    const { db, state, ops } = fakeDatabase();
    const initial = descriptorFixture();
    writeWorkspaceSnapshot(db, initial);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(initial);
    expect(ops.selects).toBe(0);

    const external = descriptorFixture({ snapshotId: 'snap-external', capturedAt: 2_000 });
    state.snapshots.set(WORKSPACE_ID, external);

    expect(readWorkspaceSnapshotRaw(db, WORKSPACE_ID)).toEqual(external);
    expect(ops.selects).toBe(1);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(external);
    expect(ops.selects).toBe(1);

    readWorkspaceSnapshotRaw(db, WORKSPACE_ID);
    expect(ops.selects).toBe(2);
  });

  it('isolates cached snapshot metadata per storage database', () => {
    const first = fakeDatabase();
    const second = fakeDatabase();
    const disk = allocationFixture();
    const descriptor = descriptorFixture();

    writeWorkspaceSnapshotAllocation(first.db, disk);
    writeWorkspaceSnapshot(first.db, descriptor);
    expect(readWorkspaceSnapshotAllocation(first.db)).toEqual(disk);
    expect(readWorkspaceSnapshot(first.db, WORKSPACE_ID)).toEqual(descriptor);

    expect(readWorkspaceSnapshotAllocation(second.db)).toBeUndefined();
    expect(readWorkspaceSnapshot(second.db, WORKSPACE_ID)).toBeNull();
    expect(first.ops.selects).toBe(0);
    expect(second.ops.selects).toBe(2);
  });

  it('shares cached metadata across RouteDatabase wrappers for one storage', () => {
    const shared = {
      state: { snapshots: new Map() },
      ops: { selects: 0, upserts: 0, deletes: 0 },
      client: {},
    };
    const first = fakeDatabase(undefined, shared);
    const second = fakeDatabase(undefined, shared);
    const disk = allocationFixture();
    const descriptor = descriptorFixture();

    writeWorkspaceSnapshotAllocation(first.db, disk);
    writeWorkspaceSnapshot(first.db, descriptor);
    expect(readWorkspaceSnapshotAllocation(second.db)).toEqual(disk);
    expect(readWorkspaceSnapshot(second.db, WORKSPACE_ID)).toEqual(descriptor);
    expect(shared.ops.selects).toBe(0);

    const changed = { ...disk, idleConnectionId: 'conn-2' };
    writeWorkspaceSnapshotAllocation(second.db, changed);
    expect(readWorkspaceSnapshotAllocation(first.db)).toEqual(changed);
    expect(shared.ops.upserts).toBe(3);
    expect(shared.ops.selects).toBe(0);

    const updatedDescriptor = descriptorFixture({ snapshotId: 'snap-2' });
    writeWorkspaceSnapshot(second.db, updatedDescriptor);
    expect(readWorkspaceSnapshot(first.db, WORKSPACE_ID)).toEqual(updatedDescriptor);
    expect(deleteWorkspaceSnapshot(second.db, WORKSPACE_ID)).toBe(true);
    expect(readWorkspaceSnapshot(first.db, WORKSPACE_ID)).toBeNull();

    invalidateWorkspaceSnapshotCache(second.db);
    expect(readWorkspaceSnapshotAllocation(first.db)).toEqual(changed);
    clearWorkspaceSnapshotAllocation(second.db);
    expect(readWorkspaceSnapshotAllocation(first.db)).toBeUndefined();
  });

  it('does not cache a missing descriptor so a later write becomes visible', () => {
    const { db, state, ops } = fakeDatabase();
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toBeNull();
    expect(ops.selects).toBe(1);

    const descriptor = descriptorFixture();
    state.snapshots.set(WORKSPACE_ID, descriptor);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(descriptor);
    expect(ops.selects).toBe(2);
  });

  it('expires cached allocation and descriptor entries after the cache TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { db, ops } = fakeDatabase();
    const disk = allocationFixture();
    const descriptor = descriptorFixture();

    writeWorkspaceSnapshotAllocation(db, disk);
    writeWorkspaceSnapshot(db, descriptor);
    readWorkspaceSnapshotAllocation(db);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(0);

    vi.setSystemTime(10_000 + WORKSPACE_SNAPSHOT_CACHE_TTL_MS);
    expect(readWorkspaceSnapshotAllocation(db)).toEqual(disk);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(descriptor);
    expect(ops.selects).toBe(2);

    readWorkspaceSnapshotAllocation(db);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(2);
  });

  it('invalidates cached metadata explicitly', () => {
    const { db, ops } = fakeDatabase();
    writeWorkspaceSnapshotAllocation(db, allocationFixture());
    writeWorkspaceSnapshot(db, descriptorFixture());
    readWorkspaceSnapshotAllocation(db);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(0);

    invalidateWorkspaceSnapshotCache(db);
    readWorkspaceSnapshotAllocation(db);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(2);

    readWorkspaceSnapshotAllocation(db);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(2);

    invalidateWorkspaceSnapshotCache(db, WORKSPACE_ID);
    readWorkspaceSnapshot(db, WORKSPACE_ID);
    expect(ops.selects).toBe(3);
    readWorkspaceSnapshotAllocation(db);
    expect(ops.selects).toBe(3);
  });

  it('invalidates the allocation cache when clearing the allocation', () => {
    const { db, ops } = fakeDatabase();
    writeWorkspaceSnapshotAllocation(db, allocationFixture());
    readWorkspaceSnapshotAllocation(db);
    expect(ops.selects).toBe(0);

    clearWorkspaceSnapshotAllocation(db);
    expect(readWorkspaceSnapshotAllocation(db)).toBeUndefined();
    expect(ops).toEqual({ selects: 1, upserts: 1, deletes: 1 });
  });

  it('invalidates the descriptor cache when deleting a workspace snapshot', () => {
    const { db, ops } = fakeDatabase();
    writeWorkspaceSnapshotAllocation(db, allocationFixture());
    writeWorkspaceSnapshot(db, descriptorFixture());
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).not.toBeNull();
    expect(ops.selects).toBe(0);

    expect(deleteWorkspaceSnapshot(db, WORKSPACE_ID)).toBe(true);
    expect(ops.selects).toBe(1);
    expect(ops.deletes).toBe(1);

    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toBeNull();
    expect(ops.selects).toBe(2);
  });

  it('bounds cached descriptors and evicts the oldest entry', () => {
    const { db, ops } = fakeDatabase();
    const count = WORKSPACE_SNAPSHOT_CACHE_MAX_ENTRIES + 1;
    const ids = Array.from({ length: count }, (_, index) => workspaceIdFor(index));
    ids.forEach((workspaceId, index) => {
      writeWorkspaceSnapshot(db, descriptorFixture({ workspaceId, snapshotId: `snap-${index}` }));
    });
    expect(ops.upserts).toBe(ids.length);

    const newestId = ids[ids.length - 1];
    const oldestId = ids[0];
    if (newestId === undefined || oldestId === undefined) throw new Error('missing ids');
    expect(readWorkspaceSnapshot(db, newestId)).not.toBeNull();
    expect(ops.selects).toBe(0);

    const oldest = readWorkspaceSnapshot(db, oldestId);
    expect(oldest?.snapshotId).toBe('snap-0');
    expect(ops.selects).toBe(1);
  });
});
