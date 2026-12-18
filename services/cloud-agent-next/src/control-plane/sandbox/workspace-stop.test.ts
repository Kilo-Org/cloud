import { describe, expect, it, vi } from 'vitest';
import type * as SandboxProcessesModule from './sandbox-processes.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  beginWorkspaceLeaseStop,
  createWorkspaceStopState,
  forceWorkspaceLeaseStop,
  stopGate,
  workspaceLeaseStopAt,
} from './workspace-stop.js';

const workspaceRecord = vi.hoisted(() => ({ current: null as unknown, mutable: true }));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => workspaceRecord.current,
  isSandboxV1Workspace: (record: unknown) =>
    (record as { contract?: string } | null)?.contract === 'sandbox_v1',
  workspaceMutable: () => workspaceRecord.mutable,
  markWorkspaceStopped: vi.fn(),
}));
vi.mock('./sandbox-processes.js', async importOriginal => ({
  ...(await importOriginal<typeof SandboxProcessesModule>()),
  abandonSandboxProcesses: vi.fn(),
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

  function harness(
    options: {
      workspace?: unknown;
      mutable?: boolean;
      state?: AllocationState;
      leaseStop?: LeaseStop;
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
    const dispatch = vi.fn(async () => options.state ?? disconnected);
    const owners = {
      stop: {
        lease: vi.fn(() => leaseStop),
        setLease,
        bumpEpoch: vi.fn(async (at: number) => ({ epoch: 1, at })),
        join: vi.fn(() => Promise.resolve(false)),
      },
      allocation: { read: vi.fn(async () => options.state ?? disconnected) },
      snapshots: { abortCapture: vi.fn() },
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
    expect(h.owners.stop.bumpEpoch).toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledWith({
      type: 'stop-requested',
      at: expect.any(Number),
      reason: 'sandbox_stopped',
    });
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
