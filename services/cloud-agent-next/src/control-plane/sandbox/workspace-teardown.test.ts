import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initialAllocationState,
  type AllocationEvent,
  type AllocationState,
} from './allocation.js';
import { deleteRoute, listRoutes } from './routes.js';
import {
  createWorkspaceTeardownState,
  deleteWorktree,
  reconcileRetainedWorkspaceRelease,
} from './workspace-teardown.js';
import { readWorkspaceSpec } from './workspace-spec.js';
import { WorktreeDeletionIncompleteError } from './worktree-deletion.js';

vi.mock('../../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));
vi.mock('../../workspace.js', () => ({ getWorktreeWorkspacePath: () => '/workspace' }));
vi.mock('./workspace-spec.js', () => ({
  readWorkspaceSpec: vi.fn(() => null),
  isSandboxV1Workspace: vi.fn(() => false),
  workspaceIdleTimeoutMs: vi.fn(() => null),
  markWorkspaceDeleted: vi.fn(),
}));
vi.mock('./routes.js', () => ({
  listRoutes: vi.fn(async () => []),
  deleteRoute: vi.fn(),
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
vi.mock('./sandbox-processes.js', () => ({ abandonSandboxProcesses: vi.fn() }));
vi.mock('./control-requests.js', () => ({ beginControlRequest: vi.fn() }));

const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const GENERATION = 'generation-1';
const ALLOCATION_ID = 'allocation-1';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function createPlatform(
  allocation: AllocationState,
  options?: {
    readAllocation?: () => AllocationState;
    onDispatch?: (event: AllocationEvent, state: AllocationState) => AllocationState;
  }
) {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    sandboxId: 'sbx_test',
    env: () => ({}) as never,
    timers: () => ({ providerStopAttemptMs: 1_000 }) as never,
    waitUntil: () => {},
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
    armBy: vi.fn(async () => {}),
  };
}

function createKv() {
  const values = new Map<string, unknown>();
  return {
    values,
    kv: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
      list: () => new Map<string, unknown>() as never,
    } as unknown as DurableObjectStorage['kv'],
    storage: {
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: async (key: string) => values.delete(key),
    } as unknown as DurableObjectStorage,
  };
}

beforeEach(() => {
  vi.mocked(readWorkspaceSpec).mockReturnValue(null);
  vi.mocked(listRoutes).mockResolvedValue([]);
  vi.mocked(deleteRoute).mockResolvedValue(undefined);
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
    const { storage } = createKv();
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
    expect(destroy).toHaveBeenCalledWith({ generation: GENERATION });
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
    const { storage } = createKv();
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
    expect(destroy).toHaveBeenCalledWith({ generation: GENERATION });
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
    const { storage } = createKv();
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
    expect(destroy).toHaveBeenCalledWith({ generation: 'generation-2' });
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
    const { storage } = createKv();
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
    const { values, storage } = createKv();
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
    vi.mocked(deleteRoute).mockImplementation(async (_db, _kv, sessionId) => {
      routes = routes.filter(route => route.sessionId !== sessionId);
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
    Object.assign(storage, { kv });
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
    expect(deleteRoute).toHaveBeenCalledWith(expect.anything(), expect.anything(), routeSessionId);

    target.resolve({ generation: GENERATION, allocationId: ALLOCATION_ID, retained: true });
    await expect(deletion).resolves.toEqual({
      deleted: true,
      sessionIds: [kiloSessionId],
    });
    expect(destroy).toHaveBeenCalledWith({ generation: GENERATION });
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
    const { storage } = createKv();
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
