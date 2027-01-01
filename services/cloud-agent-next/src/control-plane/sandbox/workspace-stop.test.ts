import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type * as SandboxProcessesModule from './sandbox-processes.js';
import type * as WorkspaceSnapshotModule from './workspace-snapshot.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import type { AlarmReadSnapshot } from './platform.js';
import {
  beginWorkspaceLeaseStop,
  createWorkspaceStopState,
  forceFactoryWorkspaceStop,
  forceWorkspaceLeaseStop,
  startWorkspaceStop,
  stopGate,
  workspaceLeaseStopAt,
  workspaceReconnectAt,
} from './workspace-stop.js';

const workspaceRecord = vi.hoisted(() => ({
  current: null as unknown,
  mutable: true,
  reads: 0,
}));
const snapshotRecord = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => {
    workspaceRecord.reads += 1;
    return workspaceRecord.current;
  },
  isSandboxV1Workspace: (record: unknown) =>
    (record as { contract?: string } | null)?.contract === 'sandbox_v1',
  workspaceMutable: () => workspaceRecord.mutable,
  markWorkspaceStopped: vi.fn(),
}));
vi.mock('./sandbox-processes.js', async importOriginal => ({
  ...(await importOriginal<typeof SandboxProcessesModule>()),
  abandonSandboxProcesses: vi.fn(() => []),
  countLiveSandboxProcesses: () => 0,
  hasLiveSandboxProcesses: () => false,
  liveSandboxProcesses: () => [],
  liveSandboxProcessPidsForAllocation: () => [],
}));
vi.mock('./workspace-snapshot.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSnapshotModule>()),
  readWorkspaceSnapshotAllocation: () => snapshotRecord.current,
}));

type Facts = Parameters<typeof stopGate>[0];

const NOW = 1_000_000;
const RECONNECT_MS = 60_000;
const WORKSPACE_ID = 'worktree_ws';
const DIRECTORY = '/workspace';

const connected: AllocationState = {
  ...initialAllocationState(),
  kind: 'connected',
  allocationId: 'alloc-1',
  connectionId: 'conn-1',
  providerRef: 'i-1',
  lastFrameAt: NOW - 1_000,
  lastActivityAt: NOW - 1_000,
};

const disconnected: AllocationState = { ...connected, kind: 'disconnected' };

/** A stopped allocation whose provider stop was never confirmed. */
const unconfirmed: AllocationState = {
  ...initialAllocationState(),
  allocationId: 'alloc-1',
  unconfirmedProviderRef: 'i-1',
};

const retainedDisk = { providerRef: 'i-1', allocationId: 'alloc-1' };

/** An explicit Stop of a connected, idle, ready workspace on durable compute. */
function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    reason: { kind: 'explicit' },
    state: connected,
    workspace: {
      workspaceId: WORKSPACE_ID,
      desiredState: 'ready',
      lastError: null,
      spec: { directory: DIRECTORY },
    },
    retainedDisk: undefined,
    disk: {
      allocationId: 'alloc-1',
      prepared: true,
      owner: { workspaceId: WORKSPACE_ID, directory: DIRECTORY },
    },
    now: NOW,
    reconnectMs: RECONNECT_MS,
    idleDue: false,
    durable: true,
    stopsVerified: true,
    pendingRequests: 0,
    uploads: 0,
    liveProcesses: 0,
    ...overrides,
  };
}

function workspace(overrides: Partial<NonNullable<Facts['workspace']>>) {
  return { ...facts().workspace!, ...overrides };
}

describe('stopGate', () => {
  it.each<[string, Partial<Facts>, string]>([
    ['captures an idle connected workspace', {}, 'capture'],
    ['refuses a missing workspace', { workspace: null }, 'refused'],
    [
      'refuses a deleted workspace before an already-stopped answer',
      {
        workspace: workspace({ desiredState: 'deleted' }),
        state: { ...connected, kind: 'stopped' },
      },
      'refused',
    ],
    [
      'refuses an expired reconnect when the allocation reconnected since',
      { reason: { kind: 'reconnect', expired: disconnected }, state: connected },
      'refused',
    ],
    [
      'refuses a lease stop for another allocation',
      { reason: { kind: 'lease', allocationId: 'alloc-0' } },
      'refused',
    ],
    [
      'resumes an unconfirmed verified stop on an explicit Stop',
      { state: unconfirmed, retainedDisk },
      'resume',
    ],
    [
      'refuses to resume for an idle stop',
      { state: unconfirmed, retainedDisk, reason: { kind: 'idle' }, idleDue: true },
      'refused',
    ],
    [
      'refuses to resume for an expired reconnect',
      {
        state: { ...disconnected, unconfirmedProviderRef: 'i-1' },
        retainedDisk,
        reason: {
          kind: 'reconnect',
          expired: { ...disconnected, unconfirmedProviderRef: 'i-1' },
        },
      },
      'refused',
    ],
    [
      'refuses to resume when the provider cannot stop a verified disk',
      { state: unconfirmed, retainedDisk, stopsVerified: false },
      'refused',
    ],
    [
      'refuses to resume a disk the last verified stop did not retain',
      { state: unconfirmed, retainedDisk: { ...retainedDisk, providerRef: 'i-0' } },
      'refused',
    ],
    [
      'refuses to resume when the disk record moved to another allocation',
      {
        state: unconfirmed,
        retainedDisk,
        disk: { ...facts().disk!, allocationId: 'alloc-2' },
      },
      'refused',
    ],
    [
      'refuses to resume a disk another workspace owns',
      {
        state: unconfirmed,
        retainedDisk,
        disk: {
          ...facts().disk!,
          owner: { ...facts().disk!.owner, workspaceId: 'worktree_other' },
        },
      },
      'refused',
    ],
    [
      'refuses to resume a disk recorded for another directory',
      {
        state: unconfirmed,
        retainedDisk,
        disk: { ...facts().disk!, owner: { ...facts().disk!.owner, directory: '/elsewhere' } },
      },
      'refused',
    ],
    [
      'refuses to resume with no disk record',
      { state: unconfirmed, retainedDisk, disk: undefined },
      'refused',
    ],
    ['refuses to resume with no retained disk', { state: unconfirmed }, 'refused'],
    [
      'refuses to resume an unconfirmed stop that is not stopped',
      { state: { ...unconfirmed, kind: 'stopping' }, retainedDisk },
      'refused',
    ],
    [
      'answers a stopped allocation before an idle stop that is not due',
      { state: { ...connected, kind: 'stopped' }, reason: { kind: 'idle' } },
      'stopped',
    ],
    ['answers a stopping allocation', { state: { ...connected, kind: 'stopping' } }, 'stopped'],
    ['refuses an idle stop that is not due', { reason: { kind: 'idle' } }, 'refused'],
    [
      'captures for an idle stop that is due',
      { reason: { kind: 'idle' }, idleDue: true },
      'capture',
    ],
    [
      'commits ephemeral compute before a live process',
      { durable: false, liveProcesses: 1 },
      'commit',
    ],
    [
      'commits a creating allocation not yet opened for writes',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
        disk: undefined,
      },
      'commit',
    ],
    [
      'refuses a creating allocation with a request pending',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
        disk: undefined,
        pendingRequests: 1,
      },
      'refused',
    ],
    [
      'refuses a creating allocation whose disk is prepared',
      {
        state: { ...connected, kind: 'creating', providerRef: null },
        workspace: workspace({ desiredState: 'preparing' }),
      },
      'refused',
    ],
    [
      'verifies a disconnected allocation past its reconnect window before a live process',
      { state: { ...disconnected, lastFrameAt: NOW - RECONNECT_MS }, liveProcesses: 1 },
      'verify',
    ],
    [
      'verifies a disconnected allocation with no frame time',
      { state: { ...disconnected, lastFrameAt: null } },
      'verify',
    ],
    [
      'refuses a disconnected allocation in its reconnect window',
      { state: disconnected },
      'refused',
    ],
    [
      'verifies a connected workspace whose preparation failed',
      { workspace: workspace({ desiredState: 'stopped', lastError: 'setup failed' }) },
      'verify',
    ],
    [
      'refuses a failed preparation with an upload open',
      { workspace: workspace({ desiredState: 'stopped', lastError: 'setup failed' }), uploads: 1 },
      'refused',
    ],
    [
      'refuses a starting allocation with a provider ref',
      { state: { ...connected, kind: 'starting' } },
      'refused',
    ],
    ['refuses a live process', { liveProcesses: 1 }, 'refused'],
    ['refuses a pending request', { pendingRequests: 1 }, 'refused'],
    ['refuses an open upload', { uploads: 1 }, 'refused'],
    [
      'refuses a connected allocation with no provider ref',
      { state: { ...connected, providerRef: null } },
      'refused',
    ],
    [
      'refuses a workspace that is not ready',
      { workspace: workspace({ desiredState: 'preparing' }) },
      'refused',
    ],
  ])('%s', (_name, overrides, kind) => {
    expect(stopGate(facts(overrides)).kind).toBe(kind);
  });

  it('resumes with the retained disk', () => {
    expect(stopGate(facts({ state: unconfirmed, retainedDisk }))).toEqual({
      kind: 'resume',
      disk: retainedDisk,
    });
  });
});

describe('workspace lease stop state', () => {
  it('persists a lease stop deadline as in flight and clears it', () => {
    const entries = new Map<string, unknown>();
    const storage = {
      kv: {
        get: <T>(key: string) => entries.get(key) as T | undefined,
        put: (key: string, value: unknown) => entries.set(key, value),
        delete: (key: string) => entries.delete(key),
      },
    } as unknown as DurableObjectStorage;
    const state = createWorkspaceStopState(storage);
    state.setLease({ allocationId: 'alloc-1', forceAt: 123 });
    expect(state.lease()).toEqual({ allocationId: 'alloc-1', forceAt: 123 });
    expect(state.inFlight()).toBe(true);
    state.setLease(null);
    expect(state.lease()).toBeUndefined();
    expect(state.inFlight()).toBe(false);
  });
});

describe('forceWorkspaceLeaseStop', () => {
  type LeaseStop = { allocationId: string; forceAt: number | null };
  type FactoryStop = { grantId: string; allocationId: string | null; forceAt: number | null };

  function harness(
    options: {
      workspace?: unknown;
      mutable?: boolean;
      state?: AllocationState;
      leaseStop?: LeaseStop;
      factoryStop?: FactoryStop;
    } = {}
  ) {
    workspaceRecord.current = options.workspace ?? {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      spec: {},
    };
    workspaceRecord.mutable = options.mutable ?? true;
    let leaseStop = options.leaseStop;
    const setLease = vi.fn((stop: LeaseStop | null) => {
      leaseStop = stop ?? undefined;
    });
    const dispatch = vi.fn(async (_event: unknown, commit?: () => void, _options?: unknown) => {
      commit?.();
      return options.state ?? disconnected;
    });
    const owners = {
      stop: {
        lease: vi.fn(() => leaseStop),
        setLease,
        factory: vi.fn(() => options.factoryStop),
        setFactory: vi.fn(),
        setReconnectRetry: vi.fn(),
        bumpEpochSync: vi.fn((at: number) => ({ epoch: 1, at })),
        join: vi.fn(() => Promise.resolve(false)),
      },
      allocation: { read: vi.fn(async () => options.state ?? disconnected) },
      snapshots: { abortCapture: vi.fn() },
      processes: { settleProcesses: vi.fn() },
    };
    return {
      owners,
      platform: { dispatch },
      setLease,
      dispatch,
      leaseStop: () => leaseStop,
    };
  }

  it('force-stops a lease-denied allocation once its deadline expires', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    await expect(
      forceWorkspaceLeaseStop(h.platform as never, {} as never, h.owners as never, disconnected)
    ).resolves.toEqual(disconnected);
    expect(h.owners.snapshots.abortCapture).toHaveBeenCalled();
    expect(h.owners.stop.bumpEpochSync).toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledWith(
      {
        type: 'stop-requested',
        at: expect.any(Number),
        reason: 'sandbox_stopped',
      },
      expect.any(Function)
    );
    expect(h.owners.processes.settleProcesses).toHaveBeenCalledWith([]);
  });

  it('uses a cached workspace spec and commit snapshot options on a forced lease stop', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    const committed: AllocationState = { ...disconnected, kind: 'stopping' };
    const snapshot: AlarmReadSnapshot = {
      workspaceSpec: {
        value: { contract: 'sandbox_v1', desiredState: 'ready', spec: {} } as never,
      },
      routes: [],
    };
    workspaceRecord.current = null;
    h.dispatch.mockImplementationOnce(async (_event, commit, options) => {
      commit?.();
      expect(options).toEqual({ snapshot, suppressReschedule: true });
      return committed;
    });
    h.owners.allocation.read.mockResolvedValue({ ...disconnected, kind: 'stopped' });

    await expect(
      forceWorkspaceLeaseStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).resolves.toBe(committed);
    expect(h.owners.allocation.read).not.toHaveBeenCalled();
    expect(snapshot.workspaceSpec).toBeUndefined();
    expect(snapshot.routes).toBeUndefined();
  });

  it('uses the cached workspace desired state to dispatch a deleted forced lease stop', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    const readState: AllocationState = { ...disconnected, kind: 'stopped' };
    const snapshot: AlarmReadSnapshot = {
      workspaceSpec: {
        value: { contract: 'sandbox_v1', desiredState: 'deleted', spec: {} } as never,
      },
    };
    h.owners.allocation.read.mockResolvedValue(readState);

    await expect(
      forceWorkspaceLeaseStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).resolves.toBe(readState);
    expect(h.dispatch).toHaveBeenCalledWith(
      {
        type: 'stop-requested',
        at: expect.any(Number),
        reason: 'sandbox_stopped',
      },
      undefined,
      { snapshot, suppressReschedule: true }
    );
    expect(h.owners.stop.bumpEpochSync).not.toHaveBeenCalled();
  });

  it('falls back to the mutable check on a forced lease stop without a read snapshot', async () => {
    const h = harness({
      mutable: false,
      leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });

    await expect(
      forceWorkspaceLeaseStop(h.platform as never, {} as never, h.owners as never, disconnected)
    ).resolves.toEqual(disconnected);

    expect(h.dispatch).toHaveBeenCalledWith(
      { type: 'stop-requested', at: expect.any(Number), reason: 'sandbox_stopped' },
      undefined,
      undefined
    );
    expect(h.owners.stop.bumpEpochSync).not.toHaveBeenCalled();
  });

  it('falls back to the mutable check on a forced factory stop without a read snapshot', async () => {
    const h = harness({
      workspace: {
        contract: 'sandbox_v1',
        desiredState: 'ready',
        spec: { factoryGrantId: 'g-1' },
      },
      mutable: false,
      factoryStop: { grantId: 'g-1', allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });

    await expect(
      forceFactoryWorkspaceStop(h.platform as never, {} as never, h.owners as never, disconnected)
    ).resolves.toEqual(disconnected);

    expect(h.dispatch).toHaveBeenCalledWith(
      { type: 'stop-requested', at: expect.any(Number), reason: 'sandbox_stopped' },
      undefined,
      undefined
    );
    expect(h.owners.stop.bumpEpochSync).not.toHaveBeenCalled();
  });

  it('lazily caches the workspace spec in the read snapshot before invalidating it', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    const workspace = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      spec: {},
    };
    const committed: AllocationState = { ...disconnected, kind: 'stopping' };
    const snapshot: AlarmReadSnapshot = {};
    workspaceRecord.current = workspace;
    workspaceRecord.reads = 0;
    h.dispatch.mockImplementationOnce(async (_event, commit, options) => {
      commit?.();
      expect(options).toEqual({ snapshot, suppressReschedule: true });
      expect(snapshot.workspaceSpec).toEqual({ value: workspace });
      return committed;
    });

    await expect(
      forceWorkspaceLeaseStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).resolves.toBe(committed);
    expect(workspaceRecord.reads).toBe(1);
    expect(h.owners.processes.settleProcesses).toHaveBeenCalledWith([]);
    expect(snapshot.workspaceSpec).toBeUndefined();
  });

  it('invalidates the read snapshot when committing a forced stop fails', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    const snapshot: AlarmReadSnapshot = {
      workspaceSpec: {
        value: { contract: 'sandbox_v1', desiredState: 'ready', spec: {} } as never,
      },
      routes: [],
    };
    h.dispatch.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(
      forceWorkspaceLeaseStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).rejects.toThrow('storage unavailable');
    expect(h.owners.processes.settleProcesses).not.toHaveBeenCalled();
    expect(snapshot.workspaceSpec).toBeUndefined();
    expect(snapshot.routes).toBeUndefined();
  });

  it('uses the cached workspace desired state to dispatch a deleted forced factory stop', async () => {
    const h = harness({
      factoryStop: { grantId: 'g-1', allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    const readState: AllocationState = { ...disconnected, kind: 'stopped' };
    const snapshot: AlarmReadSnapshot = {
      workspaceSpec: {
        value: {
          contract: 'sandbox_v1',
          desiredState: 'deleted',
          spec: { factoryGrantId: 'g-1' },
        } as never,
      },
    };
    h.owners.allocation.read.mockResolvedValue(readState);
    workspaceRecord.current = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      spec: { factoryGrantId: 'g-1' },
    };

    await expect(
      forceFactoryWorkspaceStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).resolves.toBe(readState);
    expect(h.dispatch).toHaveBeenCalledWith(
      {
        type: 'stop-requested',
        at: expect.any(Number),
        reason: 'sandbox_stopped',
      },
      undefined,
      { snapshot, suppressReschedule: true }
    );
    expect(h.owners.stop.bumpEpochSync).not.toHaveBeenCalled();
  });

  it('uses a cached workspace spec and commit snapshot options on a forced factory stop', async () => {
    const h = harness({
      factoryStop: { grantId: 'g-1', allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    const committed: AllocationState = { ...disconnected, kind: 'stopping' };
    const snapshot: AlarmReadSnapshot = {
      workspaceSpec: {
        value: {
          contract: 'sandbox_v1',
          desiredState: 'ready',
          spec: { factoryGrantId: 'g-1' },
        } as never,
      },
      routes: [],
    };
    workspaceRecord.current = null;
    h.dispatch.mockImplementationOnce(async (_event, commit, options) => {
      commit?.();
      expect(options).toEqual({ snapshot, suppressReschedule: true });
      return committed;
    });
    h.owners.allocation.read.mockResolvedValue({ ...disconnected, kind: 'stopped' });

    await expect(
      forceFactoryWorkspaceStop(
        h.platform as never,
        {} as never,
        h.owners as never,
        disconnected,
        snapshot
      )
    ).resolves.toBe(committed);
    expect(h.owners.allocation.read).not.toHaveBeenCalled();
    expect(snapshot.workspaceSpec).toBeUndefined();
    expect(snapshot.routes).toBeUndefined();
  });

  it('reads the allocation state when a forced lease stop dispatch returns no state', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 } });
    const stopped: AllocationState = { ...disconnected, kind: 'stopped' };
    h.dispatch.mockResolvedValueOnce(undefined as unknown as AllocationState);
    h.owners.allocation.read.mockResolvedValue(stopped);

    await expect(
      forceWorkspaceLeaseStop(h.platform as never, {} as never, h.owners as never, disconnected)
    ).resolves.toBe(stopped);
    expect(h.owners.allocation.read).toHaveBeenCalledTimes(1);
  });

  it('reads the allocation state when a forced factory stop dispatch returns no state', async () => {
    const h = harness({
      workspace: {
        contract: 'sandbox_v1',
        desiredState: 'ready',
        spec: { factoryGrantId: 'g-1' },
      },
      factoryStop: { grantId: 'g-1', allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    const stopped: AllocationState = { ...disconnected, kind: 'stopped' };
    h.dispatch.mockResolvedValueOnce(undefined as unknown as AllocationState);
    h.owners.allocation.read.mockResolvedValue(stopped);

    await expect(
      forceFactoryWorkspaceStop(h.platform as never, {} as never, h.owners as never, disconnected)
    ).resolves.toBe(stopped);
    expect(h.owners.allocation.read).toHaveBeenCalledTimes(1);
  });

  it('waits until the forced-stop deadline passes', async () => {
    const h = harness({ leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() + 10_000 } });
    await forceWorkspaceLeaseStop(
      h.platform as never,
      {} as never,
      h.owners as never,
      disconnected
    );
    expect(h.owners.snapshots.abortCapture).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.setLease).not.toHaveBeenCalled();
  });

  it('clears the durable record once the allocation is stopped', async () => {
    const stopped: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
      unconfirmedProviderRef: null,
    };
    const h = harness({
      state: stopped,
      leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    await forceWorkspaceLeaseStop(h.platform as never, {} as never, h.owners as never, stopped);
    expect(h.setLease).toHaveBeenCalledWith(null);
    expect(h.owners.snapshots.abortCapture).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('clears the durable record when a stop ladder ends unconfirmed', async () => {
    const stopped: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
      unconfirmedProviderRef: 'i-1',
    };
    const h = harness({
      state: stopped,
      leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    await forceWorkspaceLeaseStop(h.platform as never, {} as never, h.owners as never, stopped);
    expect(h.setLease).toHaveBeenCalledWith(null);
    expect(h.owners.snapshots.abortCapture).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('clears a lease stop record that belongs to a factory workspace', async () => {
    const h = harness({
      workspace: { contract: 'sandbox_v1', desiredState: 'ready', spec: { factoryGrantId: 'g-1' } },
      leaseStop: { allocationId: 'alloc-1', forceAt: Date.now() - 1 },
    });
    await forceWorkspaceLeaseStop(
      h.platform as never,
      {} as never,
      h.owners as never,
      disconnected
    );
    expect(h.setLease).toHaveBeenCalledWith(null);
    expect(h.owners.snapshots.abortCapture).not.toHaveBeenCalled();
  });

  it('begins a bounded graceful stop for a non-factory lease denial', async () => {
    const h = harness();
    const armBy = vi.fn(async () => {});
    const waitUntil = vi.fn((work: Promise<unknown>) => void work);
    const platform = { ...h.platform, armBy, waitUntil };
    await beginWorkspaceLeaseStop(platform as never, {} as never, h.owners as never, 'alloc-1');
    expect(h.setLease).toHaveBeenCalledWith({
      allocationId: 'alloc-1',
      forceAt: expect.any(Number),
    });
    expect(armBy).toHaveBeenCalledWith(h.leaseStop()?.forceAt);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('exposes the deadline for the matching allocation but not while stopping', () => {
    const owners = {
      stop: { lease: () => ({ allocationId: 'alloc-1', forceAt: 123 }) },
    };
    expect(workspaceLeaseStopAt(owners as never, disconnected)).toBe(123);
    expect(workspaceLeaseStopAt(owners as never, { ...disconnected, kind: 'stopping' })).toBeNull();
  });

  it('exposes the deadline for a stopped allocation with an unconfirmed provider ref', () => {
    const owners = {
      stop: { lease: () => ({ allocationId: 'alloc-1', forceAt: 123 }) },
    };
    const stopped: AllocationState = {
      ...initialAllocationState(),
      kind: 'stopped',
      allocationId: null,
      unconfirmedProviderRef: 'i-1',
    };
    expect(workspaceLeaseStopAt(owners as never, stopped)).toBe(123);
  });
});

describe('startWorkspaceStop reconnect verification', () => {
  function harness(
    options: {
      state?: AllocationState & { lastFrameAt: number };
      verify?: (ref: string) => Promise<boolean>;
      ladder?: readonly number[];
      reconnectMs?: number;
      idleTimeoutMs?: number;
    } = {}
  ) {
    const entries = new Map<string, unknown>();
    const storage = {
      kv: {
        get: <T>(key: string) => entries.get(key) as T | undefined,
        put: (key: string, value: unknown) => entries.set(key, value),
        delete: (key: string) => entries.delete(key),
      },
      get: async <T>(key: string) => entries.get(key) as T | undefined,
      put: async (key: string, value: unknown) => {
        entries.set(key, value);
      },
      delete: async (key: string) => {
        entries.delete(key);
      },
    } as unknown as DurableObjectStorage;
    workspaceRecord.current = {
      contract: 'sandbox_v1',
      desiredState: 'ready',
      workspaceId: WORKSPACE_ID,
      lastError: null,
      spec: { directory: DIRECTORY },
    };
    workspaceRecord.mutable = true;
    snapshotRecord.current = {
      allocationId: 'alloc-1',
      runtimeIdentity: 'runtime-1',
      owner: {
        sandboxId: 'sbx-test',
        workspaceId: WORKSPACE_ID,
        directory: DIRECTORY,
        userId: 'user-1',
        orgId: null,
      },
      invalidationGeneration: 0,
      lastMutationAt: 0,
      idleConnectionId: 'conn-1',
    };
    const state: AllocationState & { lastFrameAt: number } = options.state ?? {
      ...disconnected,
      lastFrameAt: NOW - RECONNECT_MS,
    };
    const abortCapture = vi.fn();
    const dispatch = vi.fn(async (_event: unknown, commit?: () => void) => {
      commit?.();
      return state;
    });
    const reschedule = vi.fn(async () => {});
    const reconnectMs = options.reconnectMs ?? RECONNECT_MS;
    const verify = options.verify ?? (async () => false);
    const stop = createWorkspaceStopState(storage);
    const owners = {
      stop,
      allocation: { read: vi.fn(async () => state) },
      wrapper: {
        bound: () => null,
        send: () => false,
        capturesWorkspace: () => false,
        runsTerminals: () => false,
      },
      routes: { dispatch: vi.fn(async () => ({ ok: true })) },
      pending: { requests: () => 0, uploads: () => 0 },
      provider: {
        adapter: () => ({
          retainedWorkspace: {
            verifyCurrentDisk: verify,
            stopVerified: vi.fn(async () => 'terminal' as const),
          },
        }),
        durable: () => true,
        pin: () => null,
      },
      snapshots: { abortCapture },
      workspace: { idleTimeoutMs: () => options.idleTimeoutMs ?? 600_000 },
      processes: { settleProcesses: vi.fn() },
    };
    const platform = {
      sandboxId: 'sbx-test',
      env: () => ({}),
      timers: () => ({
        reconnectMs,
        providerStopLadderMs: options.ladder ?? [5_000, 10_000],
        providerStopAttemptMs: 5_000,
      }),
      waitUntil: vi.fn((work: Promise<unknown>) => {
        void work;
      }),
      enqueue: vi.fn(async (task: () => Promise<unknown> | unknown) => await task()),
      dispatch,
      reschedule,
      armBy: vi.fn(async () => {}),
    };
    return { owners, platform, storage, state, stop, abortCapture, dispatch };
  }

  it('schedules a slower periodic retry without clearing lastFrameAt after a non-retryable failure', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness({ ladder: [5_000, 10_000] });
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.abortCapture).not.toHaveBeenCalled();
      expect(h.dispatch).not.toHaveBeenCalled();
      const retry = h.stop.reconnectRetry(h.state);
      expect(retry).toEqual({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 1,
        nextAt: NOW + RECONNECT_MS,
      });
      expect(workspaceReconnectAt(h.platform as never, h.owners as never, h.state)).toBe(
        NOW + RECONNECT_MS
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retries transient verification failures along the provider stop ladder', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness({
        ladder: [5_000, 10_000],
        verify: async () => {
          throw new AwsRequestError(503, 'ServiceUnavailable');
        },
      });
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.stop.reconnectRetry(h.state)).toEqual({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 1,
        nextAt: NOW + 5_000,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('uses the slower periodic retry once the transient ladder is exhausted', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness({
        ladder: [5_000],
        verify: async () => {
          throw new AwsRequestError(503, 'ServiceUnavailable');
        },
      });
      h.stop.setReconnectRetry({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 1,
        nextAt: NOW - 1,
      });
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.stop.reconnectRetry(h.state)).toEqual({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 2,
        nextAt: NOW + RECONNECT_MS,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('clamps a transient retry to the bounded hold deadline', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const lastFrameAt = NOW - RECONNECT_MS - 590_000;
      const h = harness({
        state: { ...disconnected, lastFrameAt },
        ladder: [60_000],
        verify: async () => {
          throw new AwsRequestError(503, 'ServiceUnavailable');
        },
      });
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.stop.reconnectRetry(h.state)?.nextAt).toBe(NOW + 10_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('releases disconnected durable compute once the bounded hold deadline expires', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness({
        state: {
          ...disconnected,
          lastFrameAt: NOW - RECONNECT_MS - 600_000,
        },
      });
      h.stop.setReconnectRetry({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 3,
        nextAt: NOW,
      });
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.stop.reconnectRetry(h.state)).toBeUndefined();
      expect(h.abortCapture).toHaveBeenCalled();
      expect(h.dispatch).toHaveBeenCalledWith(
        {
          type: 'stop-requested',
          at: NOW,
          reason: 'sandbox_stopped',
        },
        expect.any(Function)
      );
      await expect(h.storage.get('control_plane_workspace_stop')).resolves.toEqual({
        epoch: 1,
        at: NOW,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('clears the stop flight and reschedules when committing the bounded stop fails', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness({
        state: {
          ...disconnected,
          lastFrameAt: NOW - RECONNECT_MS - 600_000,
        },
      });
      h.dispatch.mockRejectedValueOnce(new Error('storage unavailable'));
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).rejects.toThrow('storage unavailable');
      expect(h.stop.inFlight()).toBe(false);
      expect(h.platform.reschedule).toHaveBeenCalledTimes(1);
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('clears the stop flight when enqueue rejects before the queued task runs', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const h = harness();
      h.platform.enqueue
        .mockImplementationOnce(async (task: () => Promise<unknown> | unknown) => await task())
        .mockRejectedValueOnce(new Error('queue unavailable'));
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).rejects.toThrow('queue unavailable');
      expect(h.stop.inFlight()).toBe(false);
      await expect(
        startWorkspaceStop(h.platform as never, {} as never, h.owners as never, {
          kind: 'reconnect',
          expired: h.state,
        })
      ).resolves.toBe(false);
      expect(h.platform.enqueue).toHaveBeenCalledTimes(4);
      expect(h.stop.reconnectRetry(h.state)).toEqual({
        allocationId: 'alloc-1',
        providerRef: 'i-1',
        connectionId: 'conn-1',
        lastFrameAt: h.state.lastFrameAt,
        retries: 1,
        nextAt: NOW + RECONNECT_MS,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
