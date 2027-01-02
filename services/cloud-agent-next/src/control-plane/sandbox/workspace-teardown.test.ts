import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import {
  initialAllocationState,
  type AllocationEvent,
  type AllocationState,
} from './allocation.js';
import {
  factoryProviderCallUnsettled,
  hasFactoryAllocationStopped,
  recordFactoryAllocationDispatch,
  trackFactoryProviderCall,
} from './factory-allocation-evidence.js';
import { deleteRoutes, hasAnyRoute, hasPreparingRoute, listRoutes } from './routes.js';
import { abandonSandboxProcesses } from './sandbox-processes.js';
import {
  completeRetainedWorkspaceReleaseScheduling,
  createWorkspaceTeardownState,
  deleteWorktree,
  reconcileRetainedWorkspaceRelease,
  resumeWorkspaceTeardown,
  retryRetainedWorkspaceReleaseSchedule,
  sameRetainedAllocation,
  retainedWorkspaceReleaseBlockerFor,
  scheduleRetainedWorkspaceDeletion,
  scheduleRetainedWorkspaceDeletionCleanup,
  scheduleRetainedWorkspaceRelease,
  workspaceDeletionRetryAt,
  type WorkspaceTeardownState,
} from './workspace-teardown.js';
import { clearWorkspaceArtifactsForDeletion } from './workspace-artifacts.js';
import { dropWorkspacePrepareGrants } from './workspace-prepare.js';
import { dropWorkspaceScmGrant } from './workspace-scm.js';
import {
  isSandboxV1Workspace,
  markWorkspaceDeleted,
  readWorkspaceSpec,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import { readWorkspaceSnapshotAllocation } from './workspace-snapshot.js';
import {
  loadWorktreeDeletionJournal,
  type ControlPlaneWorktreeDeletionInput,
  WorktreeDeletionIncompleteError,
} from './worktree-deletion.js';

vi.mock('../../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));
vi.mock('../../workspace.js', () => ({ getWorktreeWorkspacePath: () => '/workspace' }));
vi.mock('./workspace-spec.js', () => ({
  readWorkspaceSpec: vi.fn(() => null),
  isSandboxV1Workspace: vi.fn(() => false),
  requiresExactWorkspaceStop: vi.fn(() => false),
  workspaceIdleTimeoutMs: vi.fn(() => null),
  markWorkspaceDeleted: vi.fn(),
}));
vi.mock('./routes.js', () => ({
  listRoutes: vi.fn(async () => []),
  deleteRoutes: vi.fn(),
  hasAnyRoute: vi.fn(() => false),
  hasPreparingRoute: vi.fn(() => false),
}));
vi.mock('./workspace-snapshot.js', () => ({
  deleteWorkspaceSnapshot: vi.fn(() => false),
  readWorkspaceSnapshotAllocation: vi.fn(() => undefined),
}));
vi.mock('./network-secret-snapshot.js', () => ({ deleteNetworkSecretSnapshot: vi.fn() }));
vi.mock('./workspace-artifacts.js', () => ({
  clearWorkspaceArtifactsForDeletion: vi.fn(async () => {}),
}));
vi.mock('./workspace-prepare.js', () => ({ dropWorkspacePrepareGrants: vi.fn() }));
vi.mock('./workspace-scm.js', () => ({ dropWorkspaceScmGrant: vi.fn() }));
vi.mock('./workspace-stop.js', () => ({ FACTORY_EXPLICIT_STOP_PREFIX: 'factory_stop:' }));
vi.mock('./sandbox-processes.js', () => ({
  abandonSandboxProcesses: vi.fn(() => ['abandoned-process']),
}));
vi.mock('./control-requests.js', () => ({ beginControlRequest: vi.fn() }));

const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const GENERATION = 'generation-1';
const ALLOCATION_ID = 'allocation-1';
const LIFECYCLE_KEY = 'retained_workspace_lifecycle';
const LEGACY_DELETION_KEY = 'retained_workspace_deletion';
const LEGACY_RELEASE_KEY = 'retained_workspace_release';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fails fast instead of hanging the suite when a bounded fault path is unbounded. */
function settlesWithin<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for a bounded recovery')), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function createPlatform(
  allocation: AllocationState,
  options?: {
    readAllocation?: () => AllocationState;
    onDispatch?: (event: AllocationEvent, state: AllocationState) => AllocationState;
    providerStopAttemptMs?: number;
  }
) {
  let tail: Promise<unknown> = Promise.resolve();
  const backgroundTasks: Promise<unknown>[] = [];
  return {
    sandboxId: 'sbx_test',
    env: () => ({}) as never,
    timers: () => ({ providerStopAttemptMs: options?.providerStopAttemptMs ?? 1_000 }) as never,
    backgroundTasks,
    waitUntil: (work: Promise<unknown>) => {
      backgroundTasks.push(work);
    },
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const run = tail.then(task, task);
      tail = run.then(
        () => {},
        () => {}
      );
      return run;
    },
    dispatch: vi.fn(async (event: AllocationEvent) => {
      const current = options?.readAllocation?.() ?? allocation;
      return options?.onDispatch?.(event, current) ?? current;
    }),
    reschedule: vi.fn(async () => {}),
    armBy: vi.fn(async (_retryAt: number) => {}),
  };
}

function createKv() {
  const values = new Map<string, unknown>();
  const kv = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      values.set(key, value);
    },
    delete: (key: string) => values.delete(key),
    list: () => new Map<string, unknown>(),
  } as unknown as DurableObjectStorage['kv'];
  return {
    values,
    kv,
    storage: {
      kv,
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: async (key: string) => values.delete(key),
      transactionSync: <T>(fn: () => T): T => fn(),
    } as unknown as DurableObjectStorage,
  };
}

function createWorktreeDeletionOwners(input: {
  allocation: AllocationState;
  teardown: WorkspaceTeardownState;
  target: NonNullable<ProviderAdapter['retainedWorkspace']>['target'];
  destroy: NonNullable<ProviderAdapter['retainedWorkspace']>['destroy'];
}) {
  const adapter = {
    retainedWorkspace: {
      diskSizeGiB: 10,
      target: input.target,
      destroy: input.destroy,
    },
  };
  return {
    sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
    snapshots: { fence: vi.fn() },
    status: { broadcast: vi.fn() },
    wrapper: { bound: vi.fn(() => null) },
    allocation: { read: vi.fn(async () => input.allocation) },
    provider: {
      adapter: vi.fn(() => adapter),
      kind: vi.fn(() => 'aws-ec2'),
      stopConfirmed: vi.fn(async () => true),
    },
    worktreeChanges: { purge: vi.fn() },
    artifacts: {},
    teardown: input.teardown,
  } as never;
}

function createRetainedReleaseOwners(input: {
  allocation: AllocationState;
  teardown: WorkspaceTeardownState;
  target: NonNullable<ProviderAdapter['retainedWorkspace']>['target'];
  destroy?: NonNullable<ProviderAdapter['retainedWorkspace']>['destroy'];
}) {
  const adapter = {
    retainedWorkspace: {
      diskSizeGiB: 10,
      target: input.target,
      destroy: input.destroy ?? vi.fn(async () => 'destroyed' as const),
    },
  };
  return {
    allocation: { read: vi.fn(async () => input.allocation) },
    teardown: input.teardown,
    provider: { adapter: vi.fn(() => adapter) },
  } as never;
}

beforeEach(() => {
  vi.mocked(readWorkspaceSpec).mockReturnValue(null);
  vi.mocked(readWorkspaceSnapshotAllocation).mockReturnValue(undefined);
  vi.mocked(listRoutes).mockResolvedValue([]);
  vi.mocked(deleteRoutes).mockResolvedValue(undefined);
  vi.mocked(hasAnyRoute).mockReturnValue(false);
  vi.mocked(hasPreparingRoute).mockReturnValue(false);
});

describe('retained workspace release blockers', () => {
  it('short-circuits on the allocation before reading routes or the disk', async () => {
    const blocker = await retainedWorkspaceReleaseBlockerFor({} as never, {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
    });

    expect(blocker).toBe('allocation_not_stopped');
    expect(listRoutes).not.toHaveBeenCalled();
    expect(hasPreparingRoute).not.toHaveBeenCalled();
    expect(readWorkspaceSnapshotAllocation).not.toHaveBeenCalled();
  });

  it('short-circuits on workspace guards before reading routes or the disk', async () => {
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace('deleted'));

    const blocker = await retainedWorkspaceReleaseBlockerFor({} as never, {
      ...initialAllocationState(),
      kind: 'stopped',
    });

    expect(blocker).toBe('workspace_deleted');
    expect(hasPreparingRoute).not.toHaveBeenCalled();
    expect(readWorkspaceSnapshotAllocation).not.toHaveBeenCalled();
  });

  it('checks preparing routes before reading the disk allocation', async () => {
    vi.mocked(hasPreparingRoute).mockReturnValue(true);

    const blocker = await retainedWorkspaceReleaseBlockerFor({} as never, {
      ...initialAllocationState(),
      kind: 'stopped',
    });

    expect(blocker).toBe('preparing_route');
    expect(listRoutes).not.toHaveBeenCalled();
    expect(readWorkspaceSnapshotAllocation).not.toHaveBeenCalled();
  });

  it('reports a pending restore only after route and workspace guards pass', async () => {
    vi.mocked(readWorkspaceSnapshotAllocation).mockReturnValue({
      recovery: { allocationId: 'allocation-1', reason: 'failed', failedAt: 1 },
    } as never);

    const blocker = await retainedWorkspaceReleaseBlockerFor({} as never, {
      ...initialAllocationState(),
      kind: 'stopped',
    });

    expect(blocker).toBe('pending_restore');
    expect(listRoutes).not.toHaveBeenCalled();
  });
});

describe('workspace teardown queue progress', () => {
  it('keeps the serial queue free while deleteWorktree reads retainedWorkspace.target()', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation);

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await targetCalled.promise;

    let siblingRan = false;
    const sibling = platform.enqueue(async () => {
      siblingRan = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const progressedWhileWaiting = siblingRan;

    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await expect(deletion).resolves.toEqual({ deleted: true, sessionIds: [] });
    await sibling;
    expect(progressedWhileWaiting).toBe(true);
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
  });

  it('keeps the serial queue free while reconcileRetainedWorkspaceRelease reads provider.target()', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const release = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await targetCalled.promise;

    expect(teardown.release()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      attempts: 1,
    });
    expect(teardown.release()?.startedAt).toBeUndefined();
    expect(teardown.release()?.retryAt).toBeGreaterThan(Date.now());

    let siblingRan = false;
    const sibling = platform.enqueue(async () => {
      siblingRan = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const progressedWhileWaiting = siblingRan;

    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await release;
    await sibling;
    expect(progressedWhileWaiting).toBe(true);
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(teardown.release()).toBeUndefined();
  });

  it('does not start a release cancelled while provider.target() is pending', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const release = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await targetCalled.promise;
    // A wake cancels the timer while the provider read is in flight.
    teardown.forgetRelease();
    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await release;
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()).toBeUndefined();
  });

  it('re-checks release blockers before committing a started release', async () => {
    let allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const release = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await targetCalled.promise;
    // A route or allocation attached while the provider read was in flight.
    allocation = { ...allocation, kind: 'connected' };
    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await release;
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()).toBeUndefined();
  });

  it('fences a creating allocation before deleteWorktree reads retainedWorkspace.target()', async () => {
    let state: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
    };
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => state) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(state, {
      readAllocation: () => state,
      onDispatch: (event, current) => {
        if (event.type === 'stop-requested' && current.kind === 'creating') {
          state = { ...current, kind: 'stopping', stopAttempt: 1 };
        }
        return state;
      },
    });

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await targetCalled.promise;
    expect(platform.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'stop-requested', reason: 'sandbox_stopped' })
    );
    expect(state.kind).toBe('stopping');

    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await expect(deletion).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
  });

  it('re-reads retainedWorkspace.target() when the allocation changes while off-queue', async () => {
    let state: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const firstTarget = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const target = vi
      .fn()
      .mockImplementationOnce(() => {
        targetCalled.resolve();
        return firstTarget.promise;
      })
      .mockImplementationOnce(async () => ({
        generation: 'generation-2',
        allocationId: 'allocation-2',
        retained: true,
      }));
    const adapter = {
      retainedWorkspace: { diskSizeGiB: 10, target, destroy },
    };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => state) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(state, {
      readAllocation: () => state,
      onDispatch: (event, current) => {
        if (event.type === 'stop-requested' && current.kind === 'creating') {
          state = { ...current, kind: 'stopping', stopAttempt: 1 };
        }
        return state;
      },
    });

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await targetCalled.promise;
    // A new create starts while the provider read is off-queue.
    state = { ...initialAllocationState(), kind: 'creating', allocationId: 'allocation-2' };
    firstTarget.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });

    await expect(deletion).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(target).toHaveBeenCalledTimes(2);
    expect(platform.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'stop-requested', reason: 'sandbox_stopped' })
    );
    expect(destroy).toHaveBeenCalledWith({
      generation: 'generation-2',
      allocationId: 'allocation-2',
    });
  });

  it('re-validates the workspace binding while retainedWorkspace.target() is pending', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation);

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await targetCalled.promise;
    vi.mocked(readWorkspaceSpec).mockReturnValue({
      workspaceId: 'worktree_22222222-2222-4222-8222-222222222222',
    } as never);
    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });

    await expect(deletion).rejects.toThrow(
      'Sandbox workspace binding does not match the deleted worktree'
    );
    expect(destroy).not.toHaveBeenCalled();
  });

  it('preserves a pinned journal generation on retry without re-reading the target', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { values, kv, storage } = createKv();
    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
      retainedGeneration: GENERATION,
    });
    const target = vi.fn(async () => ({
      generation: 'generation-other',
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: { diskSizeGiB: 10, target, destroy },
    };
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation);

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await expect(deletion).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(target).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledWith({ generation: GENERATION });
    expect(values.get(`worktree_deletion/${WORKTREE_ID}`)).toMatchObject({
      retainedGeneration: GENERATION,
    });
  });

  it('fences the retained destroy with the journal allocation and clears a matching lifecycle record', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { values, kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({ generation: GENERATION, allocationId: ALLOCATION_ID, retryAt: 0 });
    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
      retainedGeneration: GENERATION,
      retainedAllocationId: ALLOCATION_ID,
    });
    const target = vi.fn();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = createWorktreeDeletionOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(target).not.toHaveBeenCalled();
    expect(teardown.retained()).toBeUndefined();
    expect(values.has(LIFECYCLE_KEY)).toBe(false);
    expect(values.get(`worktree_deletion/${WORKTREE_ID}`)).toMatchObject({
      retainedGeneration: GENERATION,
      retainedAllocationId: ALLOCATION_ID,
      completed: true,
    });
  });

  it('leaves a retained lifecycle record for a different disk untouched after worktree deletion', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const newer = { generation: 'generation-2', allocationId: 'allocation-2', retryAt: 0 };
    teardown.retain(newer);
    kv.put(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
      retainedGeneration: GENERATION,
      retainedAllocationId: ALLOCATION_ID,
    });
    const target = vi.fn();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = createWorktreeDeletionOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(teardown.retained()).toEqual(newer);
  });

  it('treats a refused worktree disk destroy as retryable while the provider names the same allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { values, kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
      retainedGeneration: GENERATION,
      retainedAllocationId: ALLOCATION_ID,
    });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: false,
    }));
    const destroy = vi.fn(async () => 'refused' as const);
    const owners = createWorktreeDeletionOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toThrow('Worktree provider deletion is unconfirmed');
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(target).toHaveBeenCalledTimes(1);
    expect(values.get(`worktree_deletion/${WORKTREE_ID}`)).toMatchObject({
      completed: false,
      destroyed: false,
    });
  });

  it('treats a refused worktree disk destroy as terminal once the provider names another allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { values, kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
      retainedGeneration: GENERATION,
      retainedAllocationId: ALLOCATION_ID,
    });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: 'allocation-2',
      retained: false,
    }));
    const destroy = vi.fn(async () => 'refused' as const);
    const owners = createWorktreeDeletionOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(target).toHaveBeenCalledTimes(1);
    expect(values.get(`worktree_deletion/${WORKTREE_ID}`)).toMatchObject({
      completed: true,
      destroyed: true,
    });
  });

  it('revokes a preparing route before re-reading the retained disk', async () => {
    const routeSessionId = 'route-session-1';
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    let allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: ALLOCATION_ID,
    };
    let routes = [
      {
        sessionId: routeSessionId,
        state: 'preparing',
        credentialSource: { scopeId: WORKTREE_ID },
        spec: { sessionId: routeSessionId, kiloSessionId },
      },
    ];
    vi.mocked(listRoutes).mockImplementation(async () => routes as never);
    vi.mocked(deleteRoutes).mockImplementation(async (_db, _kv, sessionIds) => {
      const deleted = new Set(sessionIds);
      routes = routes.filter(route => !deleted.has(route.sessionId));
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const { kv, storage } = createKv();
    const retire = vi.fn();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation, {
      readAllocation: () => allocation,
      onDispatch: (event, current) => {
        if (event.type === 'stop-requested' && current.kind === 'creating') {
          allocation = { ...current, kind: 'stopping', stopAttempt: 1 };
        }
        return allocation;
      },
    });

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [kiloSessionId],
    });
    await targetCalled.promise;
    expect(retire).toHaveBeenCalledWith(routeSessionId);
    expect(deleteRoutes).toHaveBeenCalledWith(expect.anything(), expect.anything(), [
      routeSessionId,
    ]);

    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await expect(deletion).resolves.toEqual({
      deleted: true,
      sessionIds: [kiloSessionId],
    });
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
  });

  it('bounds re-reads when the allocation keeps changing while reading the retained disk', async () => {
    let state: AllocationState = initialAllocationState();
    let allocationCounter = 0;
    const target = vi.fn(async () => {
      allocationCounter += 1;
      state = {
        ...initialAllocationState(),
        kind: 'creating',
        allocationId: `allocation-${allocationCounter}`,
      };
      return {
        generation: GENERATION,
        allocationId: state.allocationId ?? '',
        retained: true,
      };
    });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = { retainedWorkspace: { diskSizeGiB: 10, target, destroy } };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => state) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(state, {
      readAllocation: () => state,
      onDispatch: (event, current) => {
        if (event.type === 'stop-requested' && current.kind === 'creating') {
          state = {
            ...initialAllocationState(),
            kind: 'stopping',
            allocationId: current.allocationId,
            stopAttempt: 1,
          };
        }
        return state;
      },
    });

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await expect(deletion).rejects.toBeInstanceOf(WorktreeDeletionIncompleteError);
    expect(target).toHaveBeenCalledTimes(5);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('does not start a replacement release for the same disk after provider.target() resolves', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const release = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await targetCalled.promise;
    const fresh = {
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: Date.now(),
      dueAt: Date.now() + 60_000,
      retryAt: Date.now() + 60_000,
    };
    teardown.forgetRelease();
    teardown.putRelease(fresh);
    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await release;
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()).toEqual(fresh);
  });

  it('does not cancel a replacement release for the same disk when the allocation changes', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const release = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await targetCalled.promise;
    const fresh = {
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: Date.now(),
      dueAt: Date.now() + 60_000,
      retryAt: Date.now() + 60_000,
    };
    teardown.forgetRelease();
    teardown.putRelease(fresh);
    target.resolve({
      generation: GENERATION,
      allocationId: 'allocation-other',
      retained: true,
    });
    await release;
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()).toEqual(fresh);
  });
});

describe('retained workspace provider timeout recovery', () => {
  it('bounds a hung target read while reconciling a release and persists backoff', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
    });
    const hung = deferred<{ generation: string; allocationId: string; retained: boolean }>();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return hung.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 25 });

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await targetCalled.promise;
    await settlesWithin(Promise.all(platform.backgroundTasks));

    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()).toMatchObject({ attempts: 1, generation: GENERATION });
    expect(teardown.release()?.startedAt).toBeUndefined();
    expect(teardown.release()!.retryAt).toBeGreaterThan(Date.now());
    expect(platform.reschedule).toHaveBeenCalledTimes(1);
  });

  it('bounds a hung destroy while reconciling a started release and keeps backoff', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: 0,
      startedAt: 1,
    });
    const hung = deferred<'destroyed'>();
    const destroyCalled = deferred<void>();
    const target = vi.fn();
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target,
        destroy: vi.fn(() => {
          destroyCalled.resolve();
          return hung.promise;
        }),
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 500 });

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await destroyCalled.promise;
    // The persisted deadline covers the bounded destroy call plus the 15 s backoff.
    expect(teardown.release()!.retryAt - Date.now()).toBeGreaterThan(15_100);
    await settlesWithin(Promise.all(platform.backgroundTasks));

    expect(target).not.toHaveBeenCalled();
    expect(teardown.release()).toMatchObject({ attempts: 1, startedAt: 1 });
    expect(teardown.release()!.retryAt).toBeGreaterThan(Date.now());
    expect(platform.reschedule).toHaveBeenCalledTimes(1);
  });

  it('bounds a hung destroy while reconciling retained deletion and persists its deadline', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({ generation: GENERATION, allocationId: ALLOCATION_ID, retryAt: 0 });
    const hung = deferred<'destroyed'>();
    const destroyCalled = deferred<void>();
    const destroy = vi.fn(() => {
      destroyCalled.resolve();
      return hung.promise;
    });
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target: vi.fn(), destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 500 });

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await destroyCalled.promise;
    const deadline = teardown.retained()!.retryAt;
    // The persisted deadline covers the bounded destroy call plus the 15 s backoff.
    expect(deadline - Date.now()).toBeGreaterThan(15_100);
    await settlesWithin(Promise.all(platform.backgroundTasks));

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(deadline - Date.now()).toBeGreaterThan(14_000);
    expect(platform.reschedule).toHaveBeenCalledTimes(1);
  });

  it('bounds a hung target read during worktree deletion and settles its flight for retry', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const hung = deferred<{ generation: string; allocationId: string; retained: boolean }>();
    const targetCalled = deferred<void>();
    const target = vi
      .fn()
      .mockImplementationOnce(() => {
        targetCalled.resolve();
        return hung.promise;
      })
      .mockResolvedValue({
        generation: GENERATION,
        allocationId: ALLOCATION_ID,
        retained: true,
      });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = { retainedWorkspace: { diskSizeGiB: 10, target, destroy } };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 25 });
    const input: ControlPlaneWorktreeDeletionInput = {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    };

    const first = deleteWorktree(platform, storage, {} as never, owners, input);
    const outcome = await settlesWithin(
      first.then(
        () => null,
        error => error
      )
    );
    await targetCalled.promise;
    expect(outcome).toBeInstanceOf(WorktreeDeletionIncompleteError);
    await expect(deleteWorktree(platform, storage, {} as never, owners, input)).resolves.toEqual({
      deleted: true,
      sessionIds: [],
    });
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
  });

  it('propagates a non-timeout retained workspace target error during worktree deletion', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const failure = new Error('provider unavailable');
    const target = vi.fn(async () => {
      throw failure;
    });
    const adapter = {
      retainedWorkspace: { diskSizeGiB: 10, target, destroy: vi.fn() },
    };
    const { kv, storage } = createKv();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire: vi.fn() },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => adapter),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown: createWorkspaceTeardownState(kv),
    } as never;
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toBe(failure);
    expect(target).toHaveBeenCalledTimes(1);
  });

  it('bounds a hung target read while scheduling immediate deletion', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => new Promise<never>(() => {})),
        destroy: vi.fn(),
      },
    };
    const owners = {
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;

    await expect(
      settlesWithin(scheduleRetainedWorkspaceDeletion(owners, allocation, 25))
    ).rejects.toThrow('Retained workspace target read timed out');
    expect(teardown.retained()).toBeUndefined();
  });

  it('bounds a hung target read while scheduling an unattended release', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => new Promise<never>(() => {})),
        destroy: vi.fn(),
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 25 });

    await expect(
      settlesWithin(scheduleRetainedWorkspaceRelease(platform, {} as never, owners, allocation))
    ).rejects.toThrow('Retained workspace target read timed out');
    expect(teardown.release()).toBeUndefined();
    expect(teardown.releaseScheduleRetry()).toMatchObject({ attempts: 1 });
    expect(teardown.releaseScheduleRetry()!.retryAt).toBeGreaterThan(Date.now());
  });
});

describe('retained workspace lifecycle state', () => {
  const releaseRecord = {
    generation: GENERATION,
    allocationId: ALLOCATION_ID,
    scheduledAt: 100,
    dueAt: 200,
    retryAt: 200,
  };
  const deletionRecord = {
    generation: GENERATION,
    allocationId: ALLOCATION_ID,
    retryAt: 300,
  };

  it('reads legacy release and deletion records when the canonical key is absent', () => {
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);

    kv.put(LEGACY_RELEASE_KEY, releaseRecord);
    expect(teardown.release()).toEqual(releaseRecord);
    expect(teardown.retained()).toBeUndefined();
    expect(teardown.releaseStarted()).toBe(false);

    kv.delete(LEGACY_RELEASE_KEY);
    kv.put(LEGACY_DELETION_KEY, deletionRecord);
    expect(teardown.retained()).toEqual(deletionRecord);
    expect(teardown.release()).toBeUndefined();
  });

  it('prefers a started legacy release over a legacy deletion, and deletion over an unstarted release', () => {
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    kv.put(LEGACY_RELEASE_KEY, releaseRecord);
    kv.put(LEGACY_DELETION_KEY, deletionRecord);

    expect(teardown.release()).toBeUndefined();
    expect(teardown.retained()).toEqual(deletionRecord);

    const started = { ...releaseRecord, startedAt: 150 };
    kv.put(LEGACY_RELEASE_KEY, started);
    expect(teardown.release()).toEqual(started);
    expect(teardown.retained()).toBeUndefined();
    expect(teardown.releaseStarted()).toBe(true);
  });

  it('prefers the canonical lifecycle record over legacy records', () => {
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    kv.put(LEGACY_DELETION_KEY, deletionRecord);
    kv.put(LEGACY_RELEASE_KEY, { ...releaseRecord, startedAt: 50 });
    kv.put(LIFECYCLE_KEY, { ...releaseRecord, phase: 'release' });

    expect(teardown.release()).toEqual(releaseRecord);
    expect(teardown.releaseStarted()).toBe(false);
    expect(teardown.retained()).toBeUndefined();

    kv.put(LIFECYCLE_KEY, { ...deletionRecord, phase: 'deletion' });
    expect(teardown.retained()).toEqual(deletionRecord);
    expect(teardown.release()).toBeUndefined();
  });

  it('writes only the canonical lifecycle record and clears legacy keys', () => {
    const { values, kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    values.set(LEGACY_RELEASE_KEY, releaseRecord);
    values.set(LEGACY_DELETION_KEY, deletionRecord);

    teardown.putRelease(releaseRecord);
    expect(values.get(LIFECYCLE_KEY)).toEqual({ ...releaseRecord, phase: 'release' });
    expect(values.has(LEGACY_RELEASE_KEY)).toBe(false);
    expect(values.has(LEGACY_DELETION_KEY)).toBe(false);

    // Clearing one phase never clears the other active phase.
    teardown.forgetRetained();
    expect(teardown.release()).toEqual(releaseRecord);
    expect(values.has(LIFECYCLE_KEY)).toBe(true);

    teardown.forgetRelease();
    expect(teardown.release()).toBeUndefined();
    expect(values.has(LIFECYCLE_KEY)).toBe(false);
    expect(values.has(LEGACY_RELEASE_KEY)).toBe(false);
    expect(values.has(LEGACY_DELETION_KEY)).toBe(false);

    values.set(LEGACY_RELEASE_KEY, releaseRecord);
    values.set(LEGACY_DELETION_KEY, deletionRecord);
    teardown.retain(deletionRecord);
    expect(values.get(LIFECYCLE_KEY)).toEqual({ ...deletionRecord, phase: 'deletion' });
    expect(values.has(LEGACY_RELEASE_KEY)).toBe(false);
    expect(values.has(LEGACY_DELETION_KEY)).toBe(false);

    teardown.forgetRelease();
    expect(teardown.retained()).toEqual(deletionRecord);
    expect(values.has(LIFECYCLE_KEY)).toBe(true);

    teardown.forgetRetained();
    expect(teardown.retained()).toBeUndefined();
    expect(values.has(LIFECYCLE_KEY)).toBe(false);
  });

  it('matches a retained allocation across transient kinds and stopped state explicitly', () => {
    const live = {
      ...initialAllocationState(),
      kind: 'creating' as const,
      allocationId: ALLOCATION_ID,
    };
    expect(sameRetainedAllocation(live, { ...live, kind: 'connected' })).toBe(true);
    expect(sameRetainedAllocation(live, { ...live, kind: 'disconnected' })).toBe(true);
    expect(sameRetainedAllocation(live, initialAllocationState())).toBe(false);
    expect(sameRetainedAllocation(initialAllocationState(), initialAllocationState())).toBe(true);
    expect(sameRetainedAllocation(initialAllocationState(), live)).toBe(false);
  });

  it('replaces an unstarted release with immediate deletion and preserves a started release', () => {
    const { values, kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);

    teardown.putRelease(releaseRecord);
    teardown.retain(deletionRecord);
    expect(teardown.release()).toBeUndefined();
    expect(teardown.retained()).toEqual(deletionRecord);
    expect(values.get(LIFECYCLE_KEY)).toEqual({ ...deletionRecord, phase: 'deletion' });

    teardown.forgetRetained();
    const started = { ...releaseRecord, startedAt: 123 };
    values.set(LEGACY_RELEASE_KEY, started);
    teardown.retain(deletionRecord);
    expect(teardown.release()).toEqual(started);
    expect(teardown.retained()).toBeUndefined();
    expect(values.get(LIFECYCLE_KEY)).toEqual({ ...started, phase: 'release' });
    expect(values.has(LEGACY_RELEASE_KEY)).toBe(false);
    expect(values.has(LEGACY_DELETION_KEY)).toBe(false);
  });

  it('schedules immediate deletion over an unstarted release without letting the release flow destroy', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { values, kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease(releaseRecord);
    const destroy = vi.fn(async () => 'destroyed' as const);
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const adapter = { retainedWorkspace: { diskSizeGiB: 10, target, destroy } };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    await scheduleRetainedWorkspaceDeletion(owners, allocation);
    expect(target).toHaveBeenCalledTimes(1);
    expect(teardown.retained()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(teardown.release()).toBeUndefined();
    expect(values.get(LIFECYCLE_KEY)).toMatchObject({ phase: 'deletion', generation: GENERATION });
    expect(values.has(LEGACY_RELEASE_KEY)).toBe(false);
    expect(values.has(LEGACY_DELETION_KEY)).toBe(false);

    await reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('does not schedule immediate deletion over a started release or one that starts during the disk read', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const adapter = { retainedWorkspace: { diskSizeGiB: 10, target, destroy: vi.fn() } };
    const owners = { teardown, provider: { adapter: vi.fn(() => adapter) } } as never;

    const started = { ...releaseRecord, startedAt: 500 };
    teardown.putRelease(started);
    await scheduleRetainedWorkspaceDeletion(owners, allocation);
    expect(target).not.toHaveBeenCalled();
    expect(teardown.release()).toEqual(started);
    expect(teardown.retained()).toBeUndefined();

    teardown.forgetRelease();
    teardown.putRelease(releaseRecord);
    const disk = deferred<{ generation: string; allocationId: string; retained: boolean }>();
    const diskCalled = deferred<void>();
    const deferredTarget = vi.fn(() => {
      diskCalled.resolve();
      return disk.promise;
    });
    const deferredAdapter = {
      retainedWorkspace: { diskSizeGiB: 10, target: deferredTarget, destroy: vi.fn() },
    };
    const racingOwners = {
      teardown,
      provider: { adapter: vi.fn(() => deferredAdapter) },
    } as never;

    const scheduling = scheduleRetainedWorkspaceDeletion(racingOwners, allocation);
    await diskCalled.promise;
    teardown.putRelease(started);
    disk.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await scheduling;
    expect(teardown.release()).toEqual(started);
    expect(teardown.retained()).toBeUndefined();
  });

  it('reconciles concurrent deletion passes with a single provider destroy and a persisted deadline', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({ ...deletionRecord, retryAt: Date.now() - 1 });
    const destroyed = deferred<'destroyed' | 'retryable'>();
    const destroyCalled = deferred<void>();
    const destroy = vi.fn(() => {
      destroyCalled.resolve();
      return destroyed.promise;
    });
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target: vi.fn(), destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    const first = resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    const second = resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await Promise.all([first, second]);
    expect(platform.backgroundTasks).toHaveLength(2);

    await destroyCalled.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(teardown.retained()?.retryAt).toBeGreaterThan(Date.now());

    destroyed.resolve('destroyed');
    await Promise.all(platform.backgroundTasks);
    expect(teardown.retained()).toBeUndefined();
    expect(platform.reschedule).toHaveBeenCalled();
  });

  it('reconciles concurrent started-release passes with a single provider destroy', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({ ...releaseRecord, startedAt: 1 });
    const destroyed = deferred<'destroyed' | 'retryable'>();
    const destroyCalled = deferred<void>();
    const destroy = vi.fn(() => {
      destroyCalled.resolve();
      return destroyed.promise;
    });
    const target = vi.fn();
    const adapter = { retainedWorkspace: { diskSizeGiB: 10, target, destroy } };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const first = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    const second = reconcileRetainedWorkspaceRelease(platform, {} as never, owners);
    await destroyCalled.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(target).not.toHaveBeenCalled();
    expect(teardown.release()?.startedAt).toBe(1);
    expect(teardown.release()?.retryAt).toBeGreaterThan(Date.now());

    destroyed.resolve('destroyed');
    await Promise.all([first, second]);
    expect(teardown.release()).toBeUndefined();
  });
});

function adoptedWorkspace(
  desiredState: WorkspaceSpecRecord['desiredState'] = 'stopped'
): WorkspaceSpecRecord {
  return {
    workspaceId: WORKTREE_ID,
    contract: 'sandbox_v1',
    desiredState,
    spec: { owner: { userId: 'user-1', orgId: null } },
  } as unknown as WorkspaceSpecRecord;
}

function createTeardownOwners(options: {
  allocation: AllocationState;
  teardown: WorkspaceTeardownState;
  claimOwner?: () => Promise<void>;
  stopConfirmed?: () => Promise<boolean>;
  fenceAndStop?: ProviderAdapter['fenceAndStop'];
}) {
  const claimOwner = vi.fn(options.claimOwner ?? (async () => {}));
  const retire = vi.fn();
  const fence = vi.fn();
  const stopConfirmed = vi.fn(options.stopConfirmed ?? (async () => true));
  const settleProcesses = vi.fn();
  const purge = vi.fn(async () => {});
  const adapter = { fenceAndStop: options.fenceAndStop };
  const owners = {
    sessions: { claimOwner, retire },
    snapshots: { fence },
    status: { broadcast: vi.fn() },
    wrapper: { bound: vi.fn(() => null) },
    allocation: { read: vi.fn(async () => options.allocation) },
    provider: {
      adapter: vi.fn(() => adapter),
      kind: vi.fn(() => (options.fenceAndStop ? 'cloudflare-containers' : 'aws-ec2')),
      stopConfirmed,
    },
    worktreeChanges: { purge },
    artifacts: {},
    teardown: options.teardown,
    processes: { settleProcesses },
  } as never;
  return { owners, claimOwner, retire, fence, stopConfirmed, settleProcesses, purge };
}

describe('Factory worktree teardown', () => {
  function setup(fenceAndStop?: ProviderAdapter['fenceAndStop']) {
    const workspace = adoptedWorkspace('deleted');
    vi.mocked(readWorkspaceSpec).mockReturnValue({
      ...workspace,
      spec: { ...workspace.spec, factoryGrantId: 'factory-grant-1' },
    });
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    const sessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    vi.mocked(listRoutes).mockResolvedValue([
      { sessionId, state: 'ready', spec: { sessionId, kiloSessionId: sessionId } },
    ] as never);
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
      unconfirmedProviderRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const provider = fenceAndStop ? 'cloudflare-containers' : 'aws';
    const platform = createPlatform(allocation);
    recordFactoryAllocationDispatch(kv, ALLOCATION_ID, provider, platform.sandboxId);
    const teardown = createWorkspaceTeardownState(kv);
    teardown.scheduleRetry(teardown.nextRetryAt());
    const { owners, retire, stopConfirmed, purge } = createTeardownOwners({
      allocation,
      teardown,
      fenceAndStop,
    });
    return {
      owners,
      purge,
      deleteWorktree: () =>
        deleteWorktree(platform, storage, {} as never, owners, {
          worktreeId: WORKTREE_ID,
          kiloUserId: 'user-1',
          location: { sandboxId: platform.sandboxId, provider },
          sessionIds: [sessionId],
        }),
      journal: () => loadWorktreeDeletionJournal(storage, WORKTREE_ID),
      kv,
      platform,
      retire,
      sessionId,
      stopConfirmed,
      teardown,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('awaits worktree changes purge before completing the journal and retries after a storage failure', async () => {
    const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>();
    fenceAndStop.mockResolvedValue('terminal');
    const fixture = setup(fenceAndStop);
    const pending = deferred<void>();
    fixture.purge.mockImplementationOnce(() => pending.promise);

    const deletion = fixture.deleteWorktree();
    await vi.waitFor(() => expect(fixture.purge).toHaveBeenCalledWith(WORKTREE_ID));
    await expect(fixture.journal()).resolves.toMatchObject({ completed: false });

    const failed = expect(deletion).rejects.toThrow('kv purge failed');
    pending.reject(new Error('kv purge failed'));
    await failed;
    await expect(fixture.journal()).resolves.toMatchObject({ completed: false });
    expect(fixture.teardown.retryAt()).toBeDefined();

    await expect(fixture.deleteWorktree()).resolves.toEqual({
      deleted: true,
      sessionIds: [fixture.sessionId],
    });
    expect(fixture.purge).toHaveBeenCalledTimes(2);
    expect(fixture.purge).toHaveBeenLastCalledWith(WORKTREE_ID);
    await expect(fixture.journal()).resolves.toMatchObject({
      completed: true,
      resourcesCleaned: true,
      destroyed: true,
    });
  });

  it('accepts a terminal provider fence while a tracked provider call is still pending', async () => {
    const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>();
    fenceAndStop.mockResolvedValue('terminal');
    const fixture = setup(fenceAndStop);
    const pending = deferred<void>();
    const call = trackFactoryProviderCall(fixture.kv, ALLOCATION_ID, () => pending.promise);

    try {
      expect(factoryProviderCallUnsettled(fixture.kv, ALLOCATION_ID)).toBe(true);
      await expect(fixture.deleteWorktree()).resolves.toEqual({
        deleted: true,
        sessionIds: [fixture.sessionId],
      });
      expect(fenceAndStop).toHaveBeenCalledExactlyOnceWith('provider-ref-1', {
        intentId: ALLOCATION_ID,
        allocationName: fixture.platform.sandboxId,
        createdAt: expect.any(Number),
        containment: undefined,
      });
      expect(fixture.stopConfirmed).not.toHaveBeenCalled();
      expect(hasFactoryAllocationStopped(fixture.kv, ALLOCATION_ID)).toBe(true);
      expect(factoryProviderCallUnsettled(fixture.kv, ALLOCATION_ID)).toBe(false);
      expect(fixture.retire).toHaveBeenCalledExactlyOnceWith(fixture.sessionId);
      expect(fixture.platform.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'provider-gone' })
      );
      expect(fixture.teardown.retryAt()).toBeUndefined();
      await expect(fixture.journal()).resolves.toMatchObject({
        resourcesCleaned: true,
        destroyed: true,
        completed: true,
      });
    } finally {
      pending.resolve();
      await call;
    }
  });

  it.each(['retryable', 'rejected', 'timed out'] as const)(
    'leaves deletion incomplete when the Factory fence is %s',
    async outcome => {
      vi.useFakeTimers();
      try {
        const stop = deferred<'terminal'>();
        const stopCalled = deferred<void>();
        const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>(async () => {
          stopCalled.resolve();
          if (outcome === 'rejected') throw new Error('provider transport failure');
          return outcome === 'retryable' ? 'retryable' : stop.promise;
        });
        const fixture = setup(fenceAndStop);

        const deletion = fixture.deleteWorktree();
        await Promise.all([
          expect(deletion).rejects.toBeInstanceOf(WorktreeDeletionIncompleteError),
          stopCalled.promise.then(() => vi.runAllTimersAsync()),
        ]);
        await expect(deletion).rejects.toMatchObject({
          message: 'Worktree provider stop is unconfirmed',
          retryable: true,
        });
        if (outcome === 'timed out') {
          stop.resolve('terminal');
          await fenceAndStop.mock.results[0]?.value;
        }

        expect(fenceAndStop).toHaveBeenCalledTimes(1);
        expect(fixture.stopConfirmed).not.toHaveBeenCalled();
        expect(fixture.retire).not.toHaveBeenCalled();
        expect(fixture.platform.dispatch).not.toHaveBeenCalled();
        expect(hasFactoryAllocationStopped(fixture.kv, ALLOCATION_ID)).toBe(false);
        expect(fixture.teardown.retryAt()).toBeDefined();
        await expect(fixture.journal()).resolves.toMatchObject({
          resourcesCleaned: false,
          destroyed: false,
          completed: false,
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('rechecks unsettled provider calls before cleanup and records an unfenced stop on retry', async () => {
    const fixture = setup();
    const stop = deferred<boolean>();
    const stopCalled = deferred<void>();
    fixture.stopConfirmed.mockImplementationOnce(() => {
      stopCalled.resolve();
      return stop.promise;
    });

    const deletion = fixture.deleteWorktree();
    await stopCalled.promise;
    const pending = deferred<void>();
    const call = trackFactoryProviderCall(fixture.kv, ALLOCATION_ID, () => pending.promise);
    try {
      stop.resolve(true);
      await expect(deletion).rejects.toBeInstanceOf(WorktreeDeletionIncompleteError);
      await expect(deletion).rejects.toThrow('The Factory provider call is unsettled');
      expect(fixture.retire).not.toHaveBeenCalled();
      expect(fixture.platform.dispatch).not.toHaveBeenCalled();
      expect(hasFactoryAllocationStopped(fixture.kv, ALLOCATION_ID)).toBe(false);
      expect(fixture.teardown.retryAt()).toBeDefined();
      await expect(fixture.journal()).resolves.toMatchObject({
        resourcesCleaned: false,
        destroyed: false,
      });
    } finally {
      pending.resolve();
      await call;
    }

    await expect(fixture.deleteWorktree()).resolves.toEqual({
      deleted: true,
      sessionIds: [fixture.sessionId],
    });
    expect(fixture.stopConfirmed).toHaveBeenCalledTimes(2);
    expect(hasFactoryAllocationStopped(fixture.kv, ALLOCATION_ID)).toBe(true);
    expect(fixture.retire).toHaveBeenCalledExactlyOnceWith(fixture.sessionId);
    expect(fixture.platform.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'provider-gone' })
    );
    expect(fixture.teardown.retryAt()).toBeUndefined();
    await expect(fixture.journal()).resolves.toMatchObject({
      resourcesCleaned: true,
      destroyed: true,
    });
  });
});

describe('workspace teardown adopted workspace tombstone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readWorkspaceSpec).mockReturnValue(null);
    vi.mocked(isSandboxV1Workspace).mockReturnValue(false);
    vi.mocked(listRoutes).mockResolvedValue([]);
    vi.mocked(deleteRoutes).mockResolvedValue(undefined);
    vi.mocked(hasAnyRoute).mockReturnValue(false);
    vi.mocked(hasPreparingRoute).mockReturnValue(false);
    vi.mocked(readWorkspaceSnapshotAllocation).mockReturnValue(undefined);
  });

  it('tombstones an adopted sandbox_v1 workspace and revokes credentials when provider teardown fails transiently', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace());
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
      unconfirmedProviderRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const now = Date.now();
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: now,
      dueAt: now,
      retryAt: now,
    });
    teardown.markInteractive();
    teardown.writeResetMarker({ graceMs: 60_000 });
    const { owners, claimOwner, fence, stopConfirmed, settleProcesses } = createTeardownOwners({
      allocation,
      teardown,
      stopConfirmed: async () => false,
    });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toBeInstanceOf(WorktreeDeletionIncompleteError);

    expect(claimOwner).toHaveBeenCalledWith('user-1');
    expect(stopConfirmed).toHaveBeenCalled();
    expect(markWorkspaceDeleted).toHaveBeenCalledTimes(1);
    expect(abandonSandboxProcesses).toHaveBeenCalledTimes(1);
    expect(settleProcesses).toHaveBeenCalledTimes(1);
    expect(settleProcesses).toHaveBeenCalledWith(['abandoned-process']);
    expect(dropWorkspacePrepareGrants).toHaveBeenCalledWith(expect.anything(), WORKTREE_ID);
    expect(dropWorkspaceScmGrant).toHaveBeenCalledWith(
      platform,
      expect.anything(),
      'workspace_deleted'
    );
    expect(fence).toHaveBeenCalledWith('workspace_deleted');
    expect(platform.armBy).toHaveBeenCalledTimes(1);
    expect(teardown.retryAt()).toBe(platform.armBy.mock.calls[0]?.[0]);
    expect(platform.armBy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(markWorkspaceDeleted).mock.invocationCallOrder[0]!
    );
    expect(teardown.release()).toBeUndefined();
    expect(teardown.interactive()).toBe(false);
    expect(teardown.resetMarker()).toBeUndefined();
  });

  it('does not settle process waiters when the tombstone transaction rolls back', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace());
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage: baseStorage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const storage = {
      ...(baseStorage as object),
      transactionSync: <T>(fn: () => T): T => {
        fn();
        throw new Error('injected tombstone rollback');
      },
    } as unknown as DurableObjectStorage;
    const { owners, settleProcesses } = createTeardownOwners({ allocation, teardown });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toThrow('injected tombstone rollback');

    expect(abandonSandboxProcesses).toHaveBeenCalledTimes(1);
    expect(settleProcesses).not.toHaveBeenCalled();
  });

  it('refuses to tombstone or arm a retry when owner admission fails', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace());
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const { owners, fence } = createTeardownOwners({
      allocation,
      teardown,
      claimOwner: async () => {
        throw new Error('not the sandbox owner');
      },
    });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toThrow('not the sandbox owner');

    expect(platform.armBy).not.toHaveBeenCalled();
    expect(teardown.retryAt()).toBeUndefined();
    expect(markWorkspaceDeleted).not.toHaveBeenCalled();
    expect(abandonSandboxProcesses).not.toHaveBeenCalled();
    expect(dropWorkspacePrepareGrants).not.toHaveBeenCalled();
    expect(dropWorkspaceScmGrant).not.toHaveBeenCalled();
    expect(fence).not.toHaveBeenCalled();
  });

  it('refuses to tombstone or arm a retry when the workspace binding mismatches', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue({
      ...adoptedWorkspace(),
      workspaceId: 'worktree_22222222-2222-4222-8222-222222222222',
    });
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const { owners, fence } = createTeardownOwners({ allocation, teardown });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).rejects.toThrow('Sandbox workspace binding does not match the deleted worktree');

    expect(platform.armBy).not.toHaveBeenCalled();
    expect(teardown.retryAt()).toBeUndefined();
    expect(markWorkspaceDeleted).not.toHaveBeenCalled();
    expect(abandonSandboxProcesses).not.toHaveBeenCalled();
    expect(dropWorkspacePrepareGrants).not.toHaveBeenCalled();
    expect(dropWorkspaceScmGrant).not.toHaveBeenCalled();
    expect(fence).not.toHaveBeenCalled();
  });

  it('treats a tombstoned sandbox_v1 workspace as owning all routes and clears its retry on completion', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace());
    const sessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    vi.mocked(listRoutes).mockResolvedValue([
      {
        sessionId,
        state: 'ready',
        credentialSource: { scopeId: 'worktree_other' },
        spec: { sessionId, kiloSessionId: sessionId },
      },
    ] as never);
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
      providerRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.scheduleRetry(Date.now() + 60_000);
    const { owners, retire, stopConfirmed } = createTeardownOwners({ allocation, teardown });
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });

    expect(stopConfirmed).toHaveBeenCalledWith('provider-ref-1', ALLOCATION_ID);
    expect(retire).toHaveBeenCalledWith(sessionId);
    expect(teardown.retryAt()).toBeUndefined();
    expect(platform.reschedule).toHaveBeenCalled();
    expect(await storage.get(`worktree_deletion/${WORKTREE_ID}`)).toMatchObject({
      destroyed: true,
      exclusiveTeardown: true,
      completed: true,
    });
  });

  it('replays an already-deleted workspace without re-arming retry or duplicating diagnostics', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace('deleted'));
    const { values, kv, storage } = createKv();
    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: true,
      destroyed: true,
      completed: false,
      exclusiveTeardown: true,
    });
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const teardown = createWorkspaceTeardownState(kv);
    teardown.scheduleRetry(Date.now() + 60_000);
    const { owners, claimOwner } = createTeardownOwners({ allocation, teardown });
    const platform = createPlatform(allocation);
    const enqueue = vi.spyOn(platform, 'enqueue');

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });

    expect(claimOwner).toHaveBeenCalledWith('user-1');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(platform.armBy).not.toHaveBeenCalled();
    expect(markWorkspaceDeleted).not.toHaveBeenCalled();
    expect(abandonSandboxProcesses).not.toHaveBeenCalled();
    expect(dropWorkspacePrepareGrants).not.toHaveBeenCalled();
    expect(dropWorkspaceScmGrant).not.toHaveBeenCalled();
    expect(logControlDiagnostic).not.toHaveBeenCalledWith(
      'sandbox_v1_workspace_delete_started',
      expect.anything()
    );
    expect(teardown.retryAt()).toBeUndefined();
  });

  it('keeps a shared legacy workspace live when a sibling route remains', async () => {
    const workspace = {
      ...adoptedWorkspace('ready'),
      contract: 'legacy_chat_workspace',
    } as WorkspaceSpecRecord;
    vi.mocked(isSandboxV1Workspace).mockReturnValue(false);
    vi.mocked(readWorkspaceSpec).mockReturnValue(workspace);
    const ownedSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const siblingSessionId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    vi.mocked(listRoutes).mockResolvedValue([
      {
        sessionId: ownedSessionId,
        state: 'ready',
        credentialSource: { scopeId: WORKTREE_ID },
        spec: { sessionId: ownedSessionId, kiloSessionId: ownedSessionId },
      },
      {
        sessionId: siblingSessionId,
        state: 'ready',
        credentialSource: { scopeId: 'worktree_22222222-2222-4222-8222-222222222222' },
        spec: { sessionId: siblingSessionId, kiloSessionId: siblingSessionId },
      },
    ] as never);
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
      providerRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const now = Date.now();
    const release = {
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: now,
      dueAt: now + 60_000,
      retryAt: now + 60_000,
    };
    teardown.putRelease(release);
    teardown.markInteractive();
    teardown.writeResetMarker({ graceMs: 60_000 });
    const retire = vi.fn();
    const fence = vi.fn();
    const observe = vi.fn(async () => ({ status: 'terminal' as const }));
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire },
      snapshots: { fence },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({ observe })),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown,
    } as never;
    const platform = createPlatform(allocation);

    await expect(
      deleteWorktree(platform, storage, {} as never, owners, {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: platform.sandboxId, provider: 'aws' },
        sessionIds: [],
      })
    ).resolves.toEqual({ deleted: true, sessionIds: [] });

    expect(observe).toHaveBeenCalledWith('provider-ref-1');
    expect(fence).toHaveBeenCalledWith('workspace_deleted');
    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(ownedSessionId);
    expect(platform.armBy).not.toHaveBeenCalled();
    expect(teardown.retryAt()).toBeUndefined();
    expect(markWorkspaceDeleted).not.toHaveBeenCalled();
    expect(abandonSandboxProcesses).not.toHaveBeenCalled();
    expect(dropWorkspacePrepareGrants).not.toHaveBeenCalled();
    expect(dropWorkspaceScmGrant).not.toHaveBeenCalled();
    expect(teardown.release()).toEqual(release);
    expect(teardown.interactive()).toBe(true);
    expect(teardown.resetMarker()).toEqual({ graceMs: 60_000 });
  });

  it('reuses a direct worktree deletion that is in flight when the alarm retries', async () => {
    vi.mocked(isSandboxV1Workspace).mockReturnValue(true);
    let workspace = adoptedWorkspace();
    vi.mocked(readWorkspaceSpec).mockImplementation(() => workspace);
    vi.mocked(markWorkspaceDeleted).mockImplementation(() => {
      workspace = { ...workspace, desiredState: 'deleted' };
      return workspace;
    });
    const sessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    vi.mocked(listRoutes).mockResolvedValue([
      {
        sessionId,
        state: 'ready',
        credentialSource: { scopeId: WORKTREE_ID },
        spec: { sessionId, kiloSessionId: sessionId },
      },
    ] as never);
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
      providerRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const stop = deferred<boolean>();
    const stopCalled = deferred<void>();
    const { owners, retire, stopConfirmed } = createTeardownOwners({
      allocation,
      teardown,
      stopConfirmed: () => {
        stopCalled.resolve();
        return stop.promise;
      },
    });
    const platform = createPlatform(allocation);

    const deletion = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await stopCalled.promise;
    expect(stopConfirmed).toHaveBeenCalledTimes(1);
    expect(teardown.retryAt()).toBeDefined();
    // The alarm pass runs once the retry deadline is due.
    teardown.scheduleRetry(Date.now());

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    expect(platform.backgroundTasks).toHaveLength(1);
    let retrySettled = false;
    const retry = platform.backgroundTasks[0]!.finally(() => {
      retrySettled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(stopConfirmed).toHaveBeenCalledTimes(1);
    expect(retrySettled).toBe(false);

    stop.resolve(true);
    await expect(deletion).resolves.toEqual({ deleted: true, sessionIds: [] });
    await retry;
    expect(stopConfirmed).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(sessionId);
    expect(teardown.retryAt()).toBeUndefined();
  });

  it('runs concurrent deletions for different worktrees independently', async () => {
    const otherWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
    const firstSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const secondSessionId = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    vi.mocked(listRoutes).mockResolvedValue([
      {
        sessionId: firstSessionId,
        state: 'ready',
        credentialSource: { scopeId: WORKTREE_ID },
        spec: { sessionId: firstSessionId, kiloSessionId: firstSessionId },
      },
      {
        sessionId: secondSessionId,
        state: 'ready',
        credentialSource: { scopeId: otherWorktreeId },
        spec: { sessionId: secondSessionId, kiloSessionId: secondSessionId },
      },
    ] as never);
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
      providerRef: 'provider-ref-1',
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const firstObserve = deferred<{ status: 'terminal' }>();
    const firstObserveCalled = deferred<void>();
    let observeCalls = 0;
    const observe = vi.fn(() => {
      observeCalls += 1;
      if (observeCalls === 1) {
        firstObserveCalled.resolve();
        return firstObserve.promise;
      }
      return Promise.resolve({ status: 'terminal' as const });
    });
    const retire = vi.fn();
    const owners = {
      sessions: { claimOwner: vi.fn(async () => {}), retire },
      snapshots: { fence: vi.fn() },
      status: { broadcast: vi.fn() },
      wrapper: { bound: vi.fn(() => null) },
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({ observe })),
        kind: vi.fn(() => 'aws-ec2'),
        stopConfirmed: vi.fn(async () => true),
      },
      worktreeChanges: { purge: vi.fn() },
      artifacts: {},
      teardown,
    } as never;
    const platform = createPlatform(allocation);

    const first = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: WORKTREE_ID,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await firstObserveCalled.promise;
    const second = deleteWorktree(platform, storage, {} as never, owners, {
      worktreeId: otherWorktreeId,
      kiloUserId: 'user-1',
      location: { sandboxId: platform.sandboxId, provider: 'aws' },
      sessionIds: [],
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(observe).toHaveBeenCalledTimes(2);

    firstObserve.resolve({ status: 'terminal' });
    await expect(first).resolves.toEqual({ deleted: true, sessionIds: [] });
    await expect(second).resolves.toEqual({ deleted: true, sessionIds: [] });
    expect(retire).toHaveBeenCalledTimes(2);
    expect(retire).toHaveBeenCalledWith(firstSessionId);
    expect(retire).toHaveBeenCalledWith(secondSessionId);
    expect(await storage.get(`worktree_deletion/${WORKTREE_ID}`)).toBeDefined();
    expect(await storage.get(`worktree_deletion/${otherWorktreeId}`)).toBeDefined();
  });
});

describe('workspace teardown alarm resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readWorkspaceSpec).mockReturnValue(null);
    vi.mocked(listRoutes).mockResolvedValue([]);
  });

  it('treats finished worktree deletion journals as completed when deciding alarm retries', async () => {
    vi.mocked(readWorkspaceSpec).mockReturnValue(adoptedWorkspace('deleted'));
    const { values, kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.scheduleRetry(Date.now() + 60_000);
    const owners = { teardown } as never;

    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: true,
      destroyed: true,
      completed: true,
      exclusiveTeardown: true,
    });
    await expect(workspaceDeletionRetryAt(storage, {} as never, owners)).resolves.toBeNull();

    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: true,
      destroyed: true,
      completed: false,
      exclusiveTeardown: true,
    });
    await expect(workspaceDeletionRetryAt(storage, {} as never, owners)).resolves.toBeNull();

    values.set(`worktree_deletion/${WORKTREE_ID}`, {
      sessionIds: [],
      resourcesCleaned: false,
      destroyed: false,
      completed: false,
      exclusiveTeardown: true,
    });
    await expect(workspaceDeletionRetryAt(storage, {} as never, owners)).resolves.toBe(
      teardown.retryAt()
    );
  });

  it('skips retained deletion reconciliation for a future retry deadline', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const future = Date.now() + 60_000;
    teardown.retain({ generation: GENERATION, allocationId: ALLOCATION_ID, retryAt: future });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target: vi.fn(), destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);

    expect(platform.backgroundTasks).toHaveLength(0);
    expect(platform.reschedule).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.retained()?.retryAt).toBe(future);
    expect(teardown.release()).toBeUndefined();
  });

  it('skips retained release reconciliation for a future retry deadline', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const future = Date.now() + 60_000;
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: future,
      retryAt: future,
    });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target: vi.fn(), destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);

    expect(platform.backgroundTasks).toHaveLength(0);
    expect(platform.reschedule).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(teardown.release()?.retryAt).toBe(future);
    expect(teardown.retained()).toBeUndefined();
  });

  it('reconciles a due retained deletion when the alarm resumes', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const past = Date.now() - 1;
    teardown.retain({ generation: GENERATION, allocationId: ALLOCATION_ID, retryAt: past });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target: vi.fn(), destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);

    expect(platform.backgroundTasks).toHaveLength(1);
    await Promise.all(platform.backgroundTasks);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(platform.reschedule).toHaveBeenCalled();
    expect(teardown.retained()).toBeUndefined();
  });

  it('reconciles a due retained release when the alarm resumes', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const past = Date.now() - 1;
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: past,
      dueAt: past,
      retryAt: past,
    });
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: {
            diskSizeGiB: 10,
            target: vi.fn(async () => ({
              generation: GENERATION,
              allocationId: ALLOCATION_ID,
              retained: true,
            })),
            destroy,
          },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);

    expect(platform.backgroundTasks).toHaveLength(1);
    await Promise.all(platform.backgroundTasks);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(platform.reschedule).toHaveBeenCalled();
    expect(teardown.release()).toBeUndefined();
  });
});

describe('retained workspace teardown retries', () => {
  it('retries a fenced deletion refused while the provider disk is not retained yet', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retryAt: Date.now() - 1,
    });
    const destroy = vi.fn(async () => 'refused' as const);
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: false,
    }));
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target, destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await Promise.all(platform.backgroundTasks);

    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(target).toHaveBeenCalledTimes(1);
    expect(teardown.retained()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(teardown.retained()!.retryAt).toBeGreaterThan(Date.now());
    expect(platform.dispatch).not.toHaveBeenCalled();
  });

  it('budgets the deletion retry lease for the refusal probe after a refused destroy', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({ generation: GENERATION, allocationId: ALLOCATION_ID, retryAt: 0 });
    const probe = deferred<{ generation: string; allocationId: string; retained: boolean }>();
    const probeCalled = deferred<void>();
    const destroy = vi.fn(async () => 'refused' as const);
    const target = vi.fn(() => {
      probeCalled.resolve();
      return probe.promise;
    });
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target, destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation, { providerStopAttemptMs: 500 });

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await probeCalled.promise;
    // The persisted lease covers both bounded provider calls, so an alarm at
    // retryAt cannot start a second attempt while the refusal probe is in flight.
    expect(teardown.retained()!.retryAt - Date.now()).toBeGreaterThan(15_000 + 500);
    await settlesWithin(Promise.all(platform.backgroundTasks));

    expect(target).toHaveBeenCalledTimes(1);
    expect(teardown.retained()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    // A timed-out probe still leaves a backoff before the next retry is due.
    expect(teardown.retained()!.retryAt).toBeGreaterThan(Date.now());
    expect(platform.dispatch).not.toHaveBeenCalled();
  });

  it('clears a fenced deletion refused for a different allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.retain({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retryAt: Date.now() - 1,
    });
    const destroy = vi.fn(async () => 'refused' as const);
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: 'allocation-2',
      retained: false,
    }));
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
      provider: {
        adapter: vi.fn(() => ({
          retainedWorkspace: { diskSizeGiB: 10, target, destroy },
        })),
      },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await Promise.all(platform.backgroundTasks);

    expect(teardown.retained()).toBeUndefined();
    expect(platform.dispatch).not.toHaveBeenCalled();
  });

  it('keeps a newer release schedule-retry marker when a stale retry reads no disk', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const retrying = retryRetainedWorkspaceReleaseSchedule(platform, {} as never, owners);
    await targetCalled.promise;
    const newer = { retryAt: Date.now() + 60_000, attempts: 4 };
    await platform.enqueue(async () => {
      teardown.putReleaseScheduleRetry(newer);
    });
    target.resolve(undefined);
    await retrying;

    expect(teardown.releaseScheduleRetry()).toEqual(newer);
    expect(teardown.release()).toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('does not commit a stale release retry when a newer marker was written', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = deferred<{ generation: string; allocationId: string; retained: boolean }>();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    const retrying = retryRetainedWorkspaceReleaseSchedule(platform, {} as never, owners);
    await targetCalled.promise;
    const newer = { retryAt: Date.now() + 60_000, attempts: 3 };
    await platform.enqueue(async () => {
      teardown.putReleaseScheduleRetry(newer);
    });
    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await retrying;

    expect(teardown.releaseScheduleRetry()).toEqual(newer);
    expect(teardown.release()).toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('keeps a newer deletion schedule-retry marker when a stale retry resolves', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putDeletionScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = deferred<
      { generation: string; allocationId: string; retained: boolean } | undefined
    >();
    const targetCalled = deferred<void>();
    const destroy = vi.fn(async () => 'destroyed' as const);
    const adapter = {
      retainedWorkspace: {
        diskSizeGiB: 10,
        target: vi.fn(() => {
          targetCalled.resolve();
          return target.promise;
        }),
        destroy,
      },
    };
    const owners = {
      allocation: { read: vi.fn(async () => allocation) },
      teardown,
      provider: { adapter: vi.fn(() => adapter) },
    } as never;
    const platform = createPlatform(allocation);

    await resumeWorkspaceTeardown(platform, storage, {} as never, owners);
    await targetCalled.promise;
    const newer = { retryAt: Date.now() + 60_000, attempts: 5 };
    await platform.enqueue(async () => {
      teardown.putDeletionScheduleRetry(newer);
    });
    target.resolve(undefined);
    await Promise.all(platform.backgroundTasks);

    expect(teardown.deletionScheduleRetry()).toEqual(newer);
    expect(platform.dispatch).not.toHaveBeenCalled();
  });

  it('keeps the deletion schedule retry until stop dispatch and artifact cleanup succeed', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
    };
    const { kv, storage } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const owners = {
      teardown,
      allocation: { read: vi.fn(async () => allocation) },
    } as never;
    const prepared = {
      allocation: { kind: 'stopped' as const, allocationId: null },
      diskAllocationId: null,
      readTarget: false,
    };
    const platform = createPlatform(allocation);

    const marker = { retryAt: Date.now() - 1, attempts: 1 };
    teardown.putDeletionScheduleRetry(marker);
    platform.dispatch.mockRejectedValueOnce(new Error('dispatch failed'));
    await expect(
      scheduleRetainedWorkspaceDeletionCleanup(platform, storage, {} as never, owners, prepared)
    ).rejects.toThrow('dispatch failed');
    expect(teardown.deletionScheduleRetry()).toEqual(marker);

    vi.mocked(clearWorkspaceArtifactsForDeletion).mockRejectedValueOnce(
      new Error('artifact cleanup failed')
    );
    await expect(
      scheduleRetainedWorkspaceDeletionCleanup(platform, storage, {} as never, owners, prepared)
    ).rejects.toThrow('artifact cleanup failed');
    expect(teardown.deletionScheduleRetry()).toEqual(marker);

    await scheduleRetainedWorkspaceDeletionCleanup(
      platform,
      storage,
      {} as never,
      owners,
      prepared
    );
    expect(teardown.deletionScheduleRetry()).toBeUndefined();
  });

  it('keeps a started release retryable when a refused destroy names the same disk allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: Date.now() - 1,
      startedAt: 1,
    });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const destroy = vi.fn(async () => 'refused' as const);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await reconcileRetainedWorkspaceRelease(platform, {} as never, owners);

    expect(destroy).toHaveBeenCalledWith({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(target).toHaveBeenCalledTimes(1);
    expect(teardown.release()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      startedAt: 1,
    });
    expect(teardown.release()!.retryAt).toBeGreaterThan(Date.now());
  });

  it('finishes a started release when a refused destroy names another disk allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putRelease({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      scheduledAt: 0,
      dueAt: 0,
      retryAt: Date.now() - 1,
      startedAt: 1,
    });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: 'allocation-2',
      retained: false,
    }));
    const destroy = vi.fn(async () => 'refused' as const);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await reconcileRetainedWorkspaceRelease(platform, {} as never, owners);

    expect(target).toHaveBeenCalledTimes(1);
    expect(teardown.release()).toBeUndefined();
  });

  it('does not schedule a release for a disk owned by another allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: 'allocation-2',
      retained: true,
    }));
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await scheduleRetainedWorkspaceRelease(platform, {} as never, owners, allocation);

    expect(teardown.release()).toBeUndefined();
    expect(teardown.releaseScheduleRetry()).toMatchObject({ attempts: 1 });
    expect(destroy).not.toHaveBeenCalled();
  });

  it('clears the release schedule retry marker when a retry commits the release', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await retryRetainedWorkspaceReleaseSchedule(platform, {} as never, owners);

    expect(teardown.release()).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
    });
    expect(teardown.releaseScheduleRetry()).toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
    expect(platform.reschedule).toHaveBeenCalled();
  });

  it('does not commit a release retry for a disk owned by another allocation', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: 'allocation-2',
      retained: true,
    }));
    const destroy = vi.fn(async () => 'destroyed' as const);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target, destroy });
    const platform = createPlatform(allocation);

    await retryRetainedWorkspaceReleaseSchedule(platform, {} as never, owners);

    expect(teardown.release()).toBeUndefined();
    expect(teardown.releaseScheduleRetry()).toMatchObject({ attempts: 2 });
    expect(destroy).not.toHaveBeenCalled();
  });

  it('clears the release schedule retry marker when no disk exists', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = vi.fn(async () => undefined);
    const owners = createRetainedReleaseOwners({ allocation, teardown, target });
    const platform = createPlatform(allocation);

    await completeRetainedWorkspaceReleaseScheduling(
      platform,
      {} as never,
      owners as never,
      { allocation: { kind: 'stopped', allocationId: ALLOCATION_ID }, diskAllocationId: null },
      { serialize: task => task(), reschedule: true }
    );

    expect(teardown.release()).toBeUndefined();
    expect(teardown.releaseScheduleRetry()).toBeUndefined();
    expect(platform.reschedule).toHaveBeenCalled();
  });

  it('clears the release schedule retry marker when readiness becomes false', async () => {
    const allocation: AllocationState = {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: ALLOCATION_ID,
    };
    const { kv } = createKv();
    const teardown = createWorkspaceTeardownState(kv);
    teardown.putReleaseScheduleRetry({ retryAt: Date.now() - 1, attempts: 1 });
    const target = vi.fn(async () => ({
      generation: GENERATION,
      allocationId: ALLOCATION_ID,
      retained: true,
    }));
    const owners = createRetainedReleaseOwners({ allocation, teardown, target });
    const platform = createPlatform(allocation);

    await completeRetainedWorkspaceReleaseScheduling(
      platform,
      {} as never,
      owners as never,
      { allocation: { kind: 'stopped', allocationId: ALLOCATION_ID }, diskAllocationId: null },
      { serialize: task => task(), reschedule: true }
    );

    expect(teardown.release()).toBeUndefined();
    expect(teardown.releaseScheduleRetry()).toBeUndefined();
    expect(platform.reschedule).toHaveBeenCalled();
  });
});
