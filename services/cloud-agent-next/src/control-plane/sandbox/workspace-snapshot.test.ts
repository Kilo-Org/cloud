import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_SNAPSHOT_CACHE_MAX_ENTRIES,
  WORKSPACE_SNAPSHOT_CACHE_TTL_MS,
  captureIdleWorkspaceSnapshot,
  clearWorkspaceSnapshotAllocation,
  createWorkspaceSnapshotRouteEligibility,
  createWorkspaceSnapshotState,
  deleteWorkspaceSnapshot,
  discardedWorkspaceDisk,
  invalidateWorkspaceSnapshotCache,
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotRaw,
  retainedWorkspaceRestore,
  runIdleSnapshotCapture,
  selectWorkspaceSnapshot,
  workspaceSnapshotStatus,
  workspaceSpecSnapshotOwner,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
  type CaptureOwners,
  type WorkspaceSnapshotAllocation,
  type WorkspaceSnapshotDescriptor,
  type WorkspaceSnapshotIdentity,
} from './workspace-snapshot.js';
import {
  routes as routesTable,
  workspaceDiskAllocation,
  workspaceSpec as workspaceSpecTable,
} from './sqlite-schema.js';
import type { WorkspaceSpecRecord } from './workspace-spec.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import type { RouteDatabase, RouteRecord } from './routes.js';
import type { Platform } from './platform.js';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../sandbox-control/snapshots.js';
import { runtimeImageSchema, startupModeSchema } from '../../sandbox-control/startup-selection.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';

vi.mock('../../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(logControlDiagnostic).mockClear();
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

describe('workspaceSpecSnapshotOwner', () => {
  it('owns the snapshot identity from the workspace spec', () => {
    expect(
      workspaceSpecSnapshotOwner('sbx-1', {
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000000',
        spec: {
          directory: '/workspace/app',
          owner: { userId: 'user-1', orgId: 'org-1' },
        },
      } as never)
    ).toEqual({
      sandboxId: 'sbx-1',
      directory: '/workspace/app',
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000000',
      userId: 'user-1',
      orgId: 'org-1',
    });
  });

  it('omits an absent org and leaves legacy workspaces to routes', () => {
    expect(
      workspaceSpecSnapshotOwner('sbx-1', {
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000000',
        spec: {
          directory: '/workspace/app',
          owner: { userId: 'user-1', orgId: null },
        },
      } as never)
    ).toEqual({
      sandboxId: 'sbx-1',
      directory: '/workspace/app',
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000000',
      userId: 'user-1',
    });
    expect(workspaceSpecSnapshotOwner('sbx-1', null)).toBeNull();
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

function workspaceSpecRow(
  repositoryPolicy?: 'isolated-read-only',
  contract: 'sandbox_v1' | 'legacy_chat_workspace' = 'sandbox_v1'
) {
  const isolated = repositoryPolicy === 'isolated-read-only';
  return {
    id: 'current',
    workspace_id: WORKSPACE_ID,
    contract,
    harness: 'kilo2',
    origin: null,
    idle_timeout_ms: null,
    spec_json: JSON.stringify({
      mode: 'repository',
      directory: '/workspace/app',
      owner: { userId: 'user-1', orgId: isolated ? 'org-1' : null },
      provider: 'kilo-managed',
      providerBinding: {},
      allocation: 'cloudflare-containers-standard-3',
      payer: isolated ? { type: 'org', id: 'org-1' } : { type: 'user', id: 'user-1' },
      repositories: [{ fullName: 'acme/repo' }],
      ...(isolated
        ? {
            repositoryPolicy,
            repositoryAuthority: {
              integrationId: '00000000-0000-4000-8000-000000000001',
              repositoryId: 1,
            },
          }
        : {}),
    }),
    prepare_spec_json: null,
    spec_revision: 1,
    desired_state: 'ready',
    allocation_generation: 'gen-1',
    prepare_attempt: 0,
    prepare_deadline_at: null,
    ready_generation: 'gen-1',
    setup_executed_generation: null,
    last_error: null,
    updated_at: 1,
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

type FakeDatabaseState = {
  allocation?: unknown;
  snapshots: Map<string, unknown>;
  routes?: unknown[];
  workspaceSpec?: unknown;
};
type FakeDatabaseOps = { selects: number; upserts: number; deletes: number };

function fakeDatabase(
  initial?: {
    allocation?: unknown;
    snapshots?: Record<string, unknown>;
    routes?: unknown[];
    workspaceSpec?: unknown;
  },
  shared?: { state: FakeDatabaseState; ops: FakeDatabaseOps; client: object }
) {
  const state: FakeDatabaseState = shared?.state ?? {
    allocation: initial?.allocation,
    snapshots: new Map(Object.entries(initial?.snapshots ?? {})),
    routes: initial?.routes ?? [],
    workspaceSpec: initial?.workspaceSpec,
  };
  const ops: FakeDatabaseOps = shared?.ops ?? { selects: 0, upserts: 0, deletes: 0 };
  const queriedTables: unknown[] = [];
  const db = {
    $client: shared?.client ?? {},
    select(fields?: unknown) {
      return {
        from(table: unknown) {
          queriedTables.push(table);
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
              if (table === workspaceSpecTable) {
                if (state.workspaceSpec === undefined) return undefined;
                const row = structuredClone(state.workspaceSpec as Record<string, unknown>);
                const selected =
                  fields !== null && typeof fields === 'object'
                    ? (fields as Record<string, unknown>)
                    : null;
                if (selected === null || !('specValid' in selected)) return row;
                let spec: Record<string, unknown> | null = null;
                try {
                  const parsed: unknown = JSON.parse(String(row.spec_json));
                  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                    spec = parsed as Record<string, unknown>;
                  }
                } catch {
                  spec = null;
                }
                return {
                  idleTimeoutMs: row.idle_timeout_ms,
                  specIdleTimeoutMs: spec?.idleTimeoutMs ?? null,
                  repositoryPolicy: spec?.repositoryPolicy ?? null,
                  specType: spec === null ? null : 'object',
                  specValid: spec === null ? 0 : 1,
                };
              }
              const id = conditionValue(condition);
              const value =
                id === undefined ? state.snapshots.values().next().value : state.snapshots.get(id);
              return value === undefined ? undefined : { data: structuredClone(value) };
            },
            then(resolve: (rows: unknown[]) => void) {
              resolve(table === routesTable ? (state.routes ?? []) : []);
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
  return { db: db as unknown as RouteDatabase, state, ops, queriedTables };
}

const statusIdentity: WorkspaceSnapshotIdentity = {
  sandboxId: 'sbx-1',
  workspaceId: WORKSPACE_ID,
  directory: '/workspace/app',
  userId: 'user-1',
};

describe('workspace snapshot status', () => {
  it('returns no snapshot for a null identity without reading storage', () => {
    const { db, ops } = fakeDatabase({ workspaceSpec: workspaceSpecRow() });
    writeWorkspaceSnapshot(db, descriptorFixture());

    expect(workspaceSnapshotStatus(db, null)).toEqual({});
    expect(ops.selects).toBe(0);
  });

  it('returns capturedAt only for a matching identity', () => {
    const { db } = fakeDatabase({ workspaceSpec: workspaceSpecRow() });
    writeWorkspaceSnapshot(db, descriptorFixture());

    expect(workspaceSnapshotStatus(db, statusIdentity)).toEqual({
      workspaceSnapshot: { capturedAt: 1_000 },
    });
    expect(
      workspaceSnapshotStatus(db, { ...statusIdentity, directory: '/workspace/other' })
    ).toEqual({});
  });

  it('suppresses the snapshot for an isolated-read-only workspace policy', () => {
    const { db } = fakeDatabase({
      workspaceSpec: workspaceSpecRow('isolated-read-only'),
    });
    writeWorkspaceSnapshot(db, descriptorFixture());

    expect(workspaceSnapshotStatus(db, statusIdentity)).toEqual({});
  });

  it('uses an already-read workspace spec instead of selecting it again', () => {
    const { db, ops } = fakeDatabase({ workspaceSpec: workspaceSpecRow() });
    writeWorkspaceSnapshot(db, descriptorFixture());
    const isolated = {
      spec: { repositoryPolicy: 'isolated-read-only' },
    } as unknown as WorkspaceSpecRecord;

    expect(workspaceSnapshotStatus(db, statusIdentity, isolated)).toEqual({});
    expect(
      workspaceSnapshotStatus(db, statusIdentity, {
        idleTimeoutMs: null,
        repositoryPolicy: 'isolated-read-only',
      })
    ).toEqual({});
    expect(workspaceSnapshotStatus(db, statusIdentity, null)).toEqual({
      workspaceSnapshot: { capturedAt: 1_000 },
    });
    expect(ops.selects).toBe(0);
  });
});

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

describe('workspace snapshot runtime identity compatibility', () => {
  const identity: WorkspaceSnapshotIdentity = {
    sandboxId: 'sbx-1',
    workspaceId: WORKSPACE_ID,
    directory: '/workspace/app',
    userId: 'user-1',
  };
  const expectedModes = ['preinstalled', 'downloaded'] as const;
  const expectedImages = ['all-in-one', 'runtime-free'] as const;

  it('accepts every canonical startup mode and runtime image pair', () => {
    for (const mode of expectedModes)
      for (const image of expectedImages) {
        const runtimeIdentity = JSON.stringify({ mode, image });
        const { db } = fakeDatabase({
          snapshots: {
            [WORKSPACE_ID]: descriptorFixture({
              runtimeIdentity,
              capturedAt: Date.now(),
            }),
          },
        });
        expect(
          selectWorkspaceSnapshot(db, identity, runtimeIdentity, 'cloudflare-containers')
        ).not.toBeNull();
      }
    expect(startupModeSchema.options).toEqual(expectedModes);
    expect(runtimeImageSchema.options).toEqual(expectedImages);
  });

  it('treats an unknown runtime image as incompatible through selection', () => {
    const runtimeIdentity = JSON.stringify({ image: 'unknown', mode: 'preinstalled' });
    const { db } = fakeDatabase({
      snapshots: {
        [WORKSPACE_ID]: descriptorFixture({ runtimeIdentity, capturedAt: Date.now() }),
      },
    });
    expect(
      selectWorkspaceSnapshot(db, identity, runtimeIdentity, 'cloudflare-containers')
    ).toBeNull();
  });
});

describe('workspace snapshot route eligibility', () => {
  const sandboxId = `ses-${'a'.repeat(48)}`;
  const platform = { sandboxId } as unknown as Platform;
  const credentialFor = (index: number) => ({
    userId: 'user-1',
    kiloSessionId: `kilo-${index}`,
    kiloToken: 'not-a-real-token',
    workspaceId: WORKSPACE_ID as `worktree_${string}`,
    scopeId: WORKSPACE_ID,
    createdOnPlatform: 'cloud-agent-web',
  });
  const routeFor = (index: number): RouteRecord => ({
    sessionId: `session-${index}`,
    spec: {
      sessionId: `session-${index}`,
      kiloSessionId: `ses-${index}`,
      directory: '/workspace/app',
      attemptId: `attempt-${index}`,
    },
    grant: null,
    credentialSource: credentialFor(index),
    environment: null,
    state: 'ready',
    attemptId: `attempt-${index}`,
    attemptDeadlineAt: 0,
    reason: null,
  });
  const ownersWith = (adapter: () => unknown) => ({
    provider: { adapter: adapter as never, pin: () => null },
  });

  it('reads and parses the workspace spec once per eligibility pass', () => {
    const { db, ops } = fakeDatabase({ workspaceSpec: workspaceSpecRow() });
    const adapter = vi.fn(() => ({ workspaceSnapshots: {} }));
    const eligible = createWorkspaceSnapshotRouteEligibility(platform, db, ownersWith(adapter));
    const routes = Array.from({ length: 25 }, (_, index) => routeFor(index));

    expect(routes.map(route => eligible(route))).toEqual(routes.map(() => true));
    expect(ops.selects).toBe(1);
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('applies isolated-read-only precedence to every route with one spec read', () => {
    const { db, ops } = fakeDatabase({
      workspaceSpec: workspaceSpecRow('isolated-read-only'),
    });
    const adapter = vi.fn(() => ({ workspaceSnapshots: {} }));
    const eligible = createWorkspaceSnapshotRouteEligibility(platform, db, ownersWith(adapter));
    const routes = Array.from({ length: 25 }, (_, index) => routeFor(index));

    expect(routes.map(route => eligible(route))).toEqual(routes.map(() => false));
    expect(ops.selects).toBe(1);
    expect(adapter).not.toHaveBeenCalled();
    const reasons = vi
      .mocked(logControlDiagnostic)
      .mock.calls.map(call => (call[1] as { reason?: string }).reason);
    expect(reasons).toEqual(Array.from({ length: 25 }, () => 'fresh_allocation_only'));
  });

  it('keeps per-route credential and class checks for non-sandbox workspaces', () => {
    const { db, ops } = fakeDatabase({
      workspaceSpec: workspaceSpecRow(undefined, 'legacy_chat_workspace'),
    });
    const adapter = vi.fn(() => ({ workspaceSnapshots: {} }));
    const eligible = createWorkspaceSnapshotRouteEligibility(platform, db, ownersWith(adapter));
    const routes = Array.from({ length: 25 }, (_, index) => routeFor(index));
    expect(routes.map(route => eligible(route))).toEqual(routes.map(() => true));

    const missingCredentials = { ...routeFor(90), credentialSource: null };
    expect(eligible(missingCredentials)).toBe(false);
    const unattended = {
      ...routeFor(91),
      credentialSource: { ...credentialFor(91), createdOnPlatform: 'sandbox-v1' },
    };
    expect(eligible(unattended)).toBe(false);
    const unregistered = {
      ...routeFor(92),
      credentialSource: { ...credentialFor(92), workspaceId: undefined },
    };
    expect(eligible(unregistered)).toBe(false);
    const scopeMismatch = {
      ...routeFor(93),
      credentialSource: { ...credentialFor(93), scopeId: 'other-scope' },
    };
    expect(eligible(scopeMismatch)).toBe(false);
    expect(ops.selects).toBe(1);
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('reports unsupported providers for every route after one spec read', () => {
    const { db, ops } = fakeDatabase({
      workspaceSpec: workspaceSpecRow(undefined, 'legacy_chat_workspace'),
    });
    const adapter = vi.fn(() => ({}));
    const eligible = createWorkspaceSnapshotRouteEligibility(platform, db, ownersWith(adapter));
    const routes = Array.from({ length: 25 }, (_, index) => routeFor(index));

    expect(routes.map(route => eligible(route))).toEqual(routes.map(() => false));
    expect(ops.selects).toBe(1);
    expect(adapter).toHaveBeenCalledTimes(1);
  });
});

describe('idle workspace snapshot capture activation', () => {
  const storedResult: SnapshotCaptureResult = {
    status: 'stored',
    snapshotId: 'snap-captured',
    baseImage: 'image-1',
    capturedAt: 1_000,
    durationMs: 5,
  };
  const route = (): RouteRecord => ({
    sessionId: 'workspace-1',
    spec: {
      sessionId: 'workspace-1',
      kiloSessionId: 'ses-1',
      directory: '/workspace/app',
      attemptId: 'attempt-1',
    },
    grant: null,
    credentialSource: {
      userId: 'user-1',
      kiloSessionId: 'ses-1',
      kiloToken: 'not-a-real-token',
      workspaceId: WORKSPACE_ID,
      scopeId: WORKSPACE_ID,
    },
    environment: null,
    state: 'ready',
    attemptId: 'attempt-1',
    attemptDeadlineAt: 0,
    reason: null,
  });
  const connectedState = (lastActivityAt: number): AllocationState => ({
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: 'ref-1',
    lastActivityAt,
  });
  const routeRow = () => {
    const record = route();
    return {
      session_id: record.sessionId,
      spec: JSON.stringify(record.spec),
      grant: null,
      credential_source: JSON.stringify({
        ...record.credentialSource,
        createdOnPlatform: 'cloud-agent-web',
      }),
      environment: null,
      state: record.state,
      attempt_id: record.attemptId,
      attempt_deadline_at: record.attemptDeadlineAt,
      reason: record.reason,
      failure_subtype: null,
      billing_failure: null,
      updated_at: 0,
    };
  };
  const serialPlatform = (reschedule: () => Promise<void>): Platform => {
    let tail: Promise<void> = Promise.resolve();
    return {
      sandboxId: 'ses-1',
      env: () => ({}) as never,
      timers: () => ({}) as never,
      waitUntil: () => {},
      enqueue: <T>(task: () => Promise<T>): Promise<T> => {
        const run = tail.then(task);
        tail = run.then(
          () => undefined,
          () => undefined
        );
        return run;
      },
      dispatch: async () => {
        throw new Error('dispatch should not run');
      },
      reschedule,
      armBy: async () => {},
    };
  };
  const idleOwners = (
    db: RouteDatabase,
    capture: (
      ref: string,
      request: WorkspaceSnapshotCaptureRequest
    ) => Promise<SnapshotCaptureResult>,
    options: { activityAt: number; stopInFlight?: () => boolean }
  ): CaptureOwners => ({
    snapshots: createWorkspaceSnapshotState(db),
    allocation: { read: async () => connectedState(options.activityAt) },
    wrapper: {
      bound: () => ({}) as WebSocket,
      capturesWorkspace: () => true,
    },
    pending: { requests: () => 0 },
    stop: { inFlight: options.stopInFlight ?? (() => false) },
    provider: {
      adapter: () =>
        ({
          workspaceSnapshots: {
            provider: 'cloudflare-containers',
            capture,
            compatibleBase: async () => ({ currentBaseImage: 'image-1' }),
          },
        }) as never,
      pin: () => null,
    },
    wakeup: { earlyCapture: () => false, snapshotIdleMs: () => 60_000 },
    status: { broadcast: vi.fn() },
  });
  const captureInput = (
    db: RouteDatabase,
    state: AllocationState,
    capture: (
      ref: string,
      request: WorkspaceSnapshotCaptureRequest
    ) => Promise<SnapshotCaptureResult>,
    options: {
      activate?: () => AbortSignal | Promise<AbortSignal>;
      enqueue?: <T>(operation: () => Promise<T>) => Promise<T>;
      routes?: RouteRecord[] | (() => Promise<RouteRecord[]>);
      timeoutMs?: number;
    } = {}
  ): Parameters<typeof captureIdleWorkspaceSnapshot>[0] => ({
    db,
    sandboxId: 'sbx-1',
    provider: {
      provider: 'cloudflare-containers',
      capture,
      compatibleBase: async () => ({ currentBaseImage: 'image-1' }),
    },
    idleMs: 60_000,
    read: async () => ({ state, routes: options.routes ?? [route()], capable: true }),
    enqueue: options.enqueue ?? (operation => operation()),
    eligible: () => true,
    stored: async () => {},
    ...(options.activate === undefined ? {} : { activate: options.activate }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });

  it('does not activate or call provider capture when the fence rejects', async () => {
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    const activate = vi.fn(() => new AbortController().signal);
    const capture = vi.fn(async () => storedResult);
    const result = await captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now()), capture, { activate })
    );
    expect(result).toBe('skipped');
    expect(activate).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(readWorkspaceSnapshotAllocation(db)?.captureId).toBeUndefined();
  });

  it('activates inside the admitted fence and aborts the provider capture signal', async () => {
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    const controller = new AbortController();
    let inQueue = false;
    let activatedInQueue = false;
    const activate = vi.fn(() => {
      activatedInQueue = inQueue;
      return controller.signal;
    });
    const signals: AbortSignal[] = [];
    const capture = vi.fn(async (_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
      signals.push(request.signal);
      await request.isCurrent();
      return storedResult;
    });
    const result = await captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now() - 120_000), capture, {
        activate,
        enqueue: async operation => {
          inQueue = true;
          try {
            return await operation();
          } finally {
            inQueue = false;
          }
        },
      })
    );
    expect(result).toBe('stored');
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activatedInQueue).toBe(true);
    expect(signals).toEqual([controller.signal]);
    controller.abort();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('does not load routes when the idle attempt was already recorded', async () => {
    const activityAt = Date.now() - 120_000;
    const { db } = fakeDatabase({
      allocation: allocationFixture({
        idleConnectionId: 'conn-1',
        attemptedIdleAt: activityAt,
      }),
    });
    const routes = vi.fn(async () => [route()]);
    const capture = vi.fn(async () => storedResult);

    const result = await captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(activityAt), capture, { routes })
    );

    expect(result).toBe('skipped');
    expect(routes).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('does not load routes or reschedule when cheap idle preconditions reject', async () => {
    const { db, queriedTables } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
      routes: [routeRow()],
    });
    const reschedule = vi.fn(async () => {});
    const platform = serialPlatform(reschedule);
    const capture = vi.fn(async () => storedResult);
    const owners = idleOwners(db, capture, { activityAt: Date.now() });

    await runIdleSnapshotCapture(platform, db, owners);

    expect(queriedTables).not.toContain(routesTable);
    expect(capture).not.toHaveBeenCalled();
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('never activates or rearms when the fence rejects', async () => {
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    const reschedule = vi.fn(async () => {});
    const platform = {
      sandboxId: 'sbx-1',
      env: () => ({}) as never,
      timers: () => ({}) as never,
      waitUntil: () => {},
      enqueue: async <T>(task: () => Promise<T>) => task(),
      dispatch: async () => {
        throw new Error('dispatch should not run');
      },
      reschedule,
      armBy: async () => {},
    } satisfies Platform;
    const snapshots = createWorkspaceSnapshotState(db);
    const beginCapture = vi.spyOn(snapshots, 'beginCapture');
    const capture = vi.fn(async () => storedResult);
    const owners: CaptureOwners = {
      snapshots,
      allocation: { read: async () => connectedState(Date.now()) },
      wrapper: {
        bound: () => ({}) as WebSocket,
        capturesWorkspace: () => true,
      },
      pending: { requests: () => 0 },
      stop: { inFlight: () => false },
      provider: {
        adapter: () =>
          ({
            workspaceSnapshots: {
              provider: 'cloudflare-containers',
              capture,
              compatibleBase: async () => ({ currentBaseImage: 'image-1' }),
            },
          }) as never,
        pin: () => null,
      },
      wakeup: { earlyCapture: () => false, snapshotIdleMs: () => 60_000 },
      status: { broadcast: vi.fn() },
    };

    await runIdleSnapshotCapture(platform, db, owners);

    expect(beginCapture).not.toHaveBeenCalled();
    expect(snapshots.capturing()).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('rechecks capture ownership inside the queued fence', async () => {
    const activityAt = Date.now() - 120_000;
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
      routes: [routeRow()],
    });
    const reschedule = vi.fn(async () => {});
    const platform = serialPlatform(reschedule);
    let stopInFlight = false;
    let releaseBlocker = () => {};
    const blocker = new Promise<void>(resolve => {
      releaseBlocker = resolve;
    });
    const blocking = platform.enqueue(async () => {
      await blocker;
    });
    const capture = vi.fn(async () => storedResult);
    const owners = idleOwners(db, capture, {
      activityAt,
      stopInFlight: () => stopInFlight,
    });

    const run = runIdleSnapshotCapture(platform, db, owners);
    stopInFlight = true;
    releaseBlocker();
    await blocking;
    await run;

    expect(capture).not.toHaveBeenCalled();
    expect(owners.snapshots.capturing()).toBe(false);
    const allocation = readWorkspaceSnapshotAllocation(db);
    expect(allocation?.captureId).toBeUndefined();
    expect(allocation?.attemptedIdleAt).toBeUndefined();
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('rearms once on admission and once on completion, not during capture checks', async () => {
    const activityAt = Date.now() - 120_000;
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
      routes: [routeRow()],
    });
    const reschedule = vi.fn(async () => {});
    const platform = serialPlatform(reschedule);
    let releaseCapture = () => {};
    const captureGate = new Promise<void>(resolve => {
      releaseCapture = resolve;
    });
    let markStarted = () => {};
    const captureStarted = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const signals: AbortSignal[] = [];
    const capture = vi.fn(async (_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
      signals.push(request.signal);
      expect(reschedule).toHaveBeenCalledTimes(1);
      for (let index = 0; index < 3; index += 1) {
        expect(await request.isCurrent()).toBe(true);
      }
      expect(reschedule).toHaveBeenCalledTimes(1);
      markStarted();
      await captureGate;
      return storedResult;
    });
    const owners = idleOwners(db, capture, { activityAt });

    const run = runIdleSnapshotCapture(platform, db, owners);
    await captureStarted;
    expect(reschedule).toHaveBeenCalledTimes(1);
    releaseCapture();
    await run;

    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    expect(readWorkspaceSnapshot(db, WORKSPACE_ID)?.snapshotId).toBe('snap-captured');
    expect(owners.snapshots.capturing()).toBe(false);
    expect(reschedule).toHaveBeenCalledTimes(2);
  });

  it('keeps the first capture owned and abortable when a queued run is skipped', async () => {
    const activityAt = Date.now() - 120_000;
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
      routes: [routeRow()],
    });
    const reschedule = vi.fn(async () => {});
    const platform = serialPlatform(reschedule);
    let releaseCapture = () => {};
    const captureGate = new Promise<void>(resolve => {
      releaseCapture = resolve;
    });
    let markStarted = () => {};
    const captureStarted = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const signals: AbortSignal[] = [];
    const capture = vi.fn(async (_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
      signals.push(request.signal);
      markStarted();
      await captureGate;
      return storedResult;
    });
    const owners = idleOwners(db, capture, { activityAt });

    const first = runIdleSnapshotCapture(platform, db, owners);
    const second = runIdleSnapshotCapture(platform, db, owners);
    await captureStarted;
    await second;

    expect(signals).toHaveLength(1);
    expect(owners.snapshots.capturing()).toBe(true);
    owners.snapshots.fence('mutation');
    expect(signals[0]?.aborted).toBe(true);
    releaseCapture();
    await first;
    expect(owners.snapshots.capturing()).toBe(false);
  });

  it('aborts a superseded capture and ignores its stale endCapture', () => {
    const { db } = fakeDatabase();
    const snapshots = createWorkspaceSnapshotState(db);
    const idle = snapshots.beginCapture();
    const stop = snapshots.beginCapture();

    expect(idle.aborted).toBe(true);
    expect(stop.aborted).toBe(false);
    expect(snapshots.capturing()).toBe(true);

    snapshots.endCapture(idle);
    expect(snapshots.capturing()).toBe(true);

    snapshots.abortCapture();
    expect(stop.aborted).toBe(true);
    snapshots.endCapture(stop);
    expect(snapshots.capturing()).toBe(false);
  });

  it('settles a stalled provider immediately on abort with its rejection handled', async () => {
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    const controller = new AbortController();
    let markStarted = () => {};
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let rejectProvider = (_error: Error) => {};
    const capture = vi.fn(() => {
      return new Promise<SnapshotCaptureResult>((_resolve, reject) => {
        rejectProvider = reject;
        markStarted();
      });
    });
    const result = captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now() - 120_000), capture, {
        activate: () => controller.signal,
      })
    );
    await started;
    controller.abort();
    await expect(result).resolves.toBe('failed');
    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'workspace_snapshot_capture',
      expect.objectContaining({ phase: 'provider_result', reason: 'aborted' }),
      'info',
      undefined
    );

    rejectProvider(new Error('late provider failure'));
  });

  it('fails a stalled provider at the client-side timeout', async () => {
    vi.useFakeTimers();
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    let markStarted = () => {};
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const requests: WorkspaceSnapshotCaptureRequest[] = [];
    const capture = vi.fn((_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
      requests.push(request);
      markStarted();
      return new Promise<SnapshotCaptureResult>(() => {});
    });
    const result = captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now() - 120_000), capture, { timeoutMs: 1_000 })
    );
    let settled = false;
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    await started;
    expect(capture).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(settled).toBe(true);
    await expect(result).resolves.toBe('failed');
    expect(requests[0]?.signal.aborted).toBe(true);
    await expect(requests[0]?.isCurrent()).resolves.toBe(false);
    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'workspace_snapshot_capture',
      expect.objectContaining({ phase: 'provider_result', reason: 'timeout' }),
      'info',
      undefined
    );
  });

  it('rejects a timed-out capture in isCurrent before and inside the queued check', async () => {
    vi.useFakeTimers();
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    let markStarted = () => {};
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let blockNext = false;
    let releaseQueue = () => {};
    const queueGate = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });
    let enqueues = 0;
    const requests: WorkspaceSnapshotCaptureRequest[] = [];
    const capture = vi.fn((_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
      requests.push(request);
      blockNext = true;
      markStarted();
      return new Promise<SnapshotCaptureResult>(() => {});
    });
    const result = captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now() - 120_000), capture, {
        timeoutMs: 1_000,
        enqueue: <T>(operation: () => Promise<T>): Promise<T> => {
          enqueues += 1;
          return blockNext ? queueGate.then(operation) : operation();
        },
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    await started;
    const request = requests[0];
    expect(request).toBeDefined();
    const queuedCurrent = request?.isCurrent();
    expect(enqueues).toBe(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe('failed');
    releaseQueue();
    await expect(queuedCurrent).resolves.toBe(false);

    const queuedBeforeTimeout = enqueues;
    await expect(request?.isCurrent()).resolves.toBe(false);
    expect(enqueues).toBe(queuedBeforeTimeout);
  });

  it('fails without calling the provider when the capture deadline is not positive', async () => {
    const { db } = fakeDatabase({
      allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
    });
    const capture = vi.fn(async () => storedResult);

    const result = await captureIdleWorkspaceSnapshot(
      captureInput(db, connectedState(Date.now() - 120_000), capture, { timeoutMs: 0 })
    );

    expect(result).toBe('failed');
    expect(capture).not.toHaveBeenCalled();
    expect(readWorkspaceSnapshotAllocation(db)?.captureId).toBeUndefined();
    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'workspace_snapshot_capture',
      expect.objectContaining({ phase: 'provider_result', reason: 'deadline_expired' }),
      'info',
      undefined
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the non-finite capture deadline %s without calling the provider',
    async timeoutMs => {
      const { db } = fakeDatabase({
        allocation: allocationFixture({ idleConnectionId: 'conn-1' }),
      });
      const capture = vi.fn(async () => storedResult);

      const result = await captureIdleWorkspaceSnapshot(
        captureInput(db, connectedState(Date.now() - 120_000), capture, { timeoutMs })
      );

      expect(result).toBe('failed');
      expect(capture).not.toHaveBeenCalled();
      expect(readWorkspaceSnapshotAllocation(db)?.captureId).toBeUndefined();
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'workspace_snapshot_capture',
        expect.objectContaining({ phase: 'provider_result', reason: 'invalid_timeout' }),
        'info',
        undefined
      );
    }
  );
});
