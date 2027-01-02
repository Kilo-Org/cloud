import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../sandbox-control/snapshots.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { initialAllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import {
  createWorkspaceSnapshotState,
  writeWorkspaceSnapshotAllocation,
} from './workspace-snapshot.js';
import {
  createWorkspaceStopState,
  forceFactoryWorkspaceStop,
  forceWorkspaceLeaseStop,
  startWorkspaceStop,
  stopWorkspace,
} from './workspace-stop.js';
import { connectedAllocationState, workspaceSpecInput } from './workspace-stop-test-fixtures.js';
import { adoptWorkspaceSpec, readWorkspaceSpec } from './workspace-spec.js';

const NOW = 1_000_000;
const WORKSPACE_ID = 'worktree_123e4567-e89b-12d3-a456-426614174000';
const ALLOCATION_ID = 'alloc-1';
const CONNECTION_ID = 'conn-1';
const FACTORY_GRANT_ID = '123e4567-e89b-12d3-a456-426614174001';

afterEach(() => {
  vi.useRealTimers();
});

function observe<T>(promise: Promise<T>) {
  const result = {
    promise,
    settled: false,
    value: undefined as T | undefined,
    error: undefined as unknown,
  };
  void promise.then(
    value => {
      result.settled = true;
      result.value = value;
    },
    error => {
      result.settled = true;
      result.error = error;
    }
  );
  return result;
}

async function flush(platform: { enqueue<T>(task: () => Promise<T>): Promise<T> }): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await platform.enqueue(async () => {});
  }
  await vi.advanceTimersByTimeAsync(0);
}

async function fixture(options: { snapshotCaptureMs?: number; factoryGrantId?: string } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kvStore = new Map<string, unknown>();
  const storage = createSqliteStorage(sqlite, { kvStore });
  const db = drizzle(storage);
  await migrate(db, migrations);

  adoptWorkspaceSpec(db, {
    workspaceId: WORKSPACE_ID,
    contract: 'sandbox_v1',
    origin: null,
    spec: workspaceSpecInput(options.factoryGrantId),
  });
  sqlite
    .prepare(
      `UPDATE workspace_spec
       SET desired_state = 'ready', allocation_generation = ?, prepare_attempt = 0,
           last_error = NULL, updated_at = ?
       WHERE id = 'current'`
    )
    .run(ALLOCATION_ID, NOW);
  writeWorkspaceSnapshotAllocation(db, {
    allocationId: ALLOCATION_ID,
    runtimeIdentity: 'runtime-1',
    owner: {
      sandboxId: 'sbx-test',
      workspaceId: WORKSPACE_ID,
      directory: '/workspace',
      userId: 'user-1',
    },
    invalidationGeneration: 0,
    lastMutationAt: 0,
    prepared: true,
    idleConnectionId: CONNECTION_ID,
  });

  let state = connectedAllocationState();
  let markCaptureStarted = () => {};
  const captureStarted = new Promise<void>(resolve => {
    markCaptureStarted = resolve;
  });
  const requests: WorkspaceSnapshotCaptureRequest[] = [];
  const capture = vi.fn((_ref: string, request: WorkspaceSnapshotCaptureRequest) => {
    requests.push(request);
    markCaptureStarted();
    // Stalled provider: ignores AbortSignal and never settles.
    return new Promise<SnapshotCaptureResult>(() => {});
  });

  const stop = createWorkspaceStopState(storage);
  const snapshots = createWorkspaceSnapshotState(db);
  const adapter = {
    workspaceSnapshots: {
      provider: 'cloudflare-containers',
      capture,
      compatibleBase: async () => ({ currentBaseImage: 'image-1' }),
    },
  } as unknown as ProviderAdapter;
  const provider = {
    adapter: () => adapter,
    durable: () => true,
    pin: () => null,
  };
  const owners = {
    stop,
    allocation: { read: async () => state },
    wrapper: {
      bound: () => ({}) as WebSocket,
      send: () => false,
      capturesWorkspace: () => true,
      runsTerminals: () => false,
    },
    routes: { dispatch: vi.fn(async () => ({ ok: true })) },
    pending: { requests: () => 0, uploads: () => 0 },
    provider,
    snapshots,
    workspace: { idleTimeoutMs: () => 600_000 },
    processes: { settleProcesses: vi.fn() },
  };

  let queue: Promise<unknown> = Promise.resolve();
  const platform = {
    sandboxId: 'sbx-test',
    env: () => ({}) as never,
    timers: () => ({
      ...CONTROL_PLANE_TIMERS.sandbox,
      snapshotCaptureMs:
        options.snapshotCaptureMs ?? CONTROL_PLANE_TIMERS.sandbox.snapshotCaptureMs,
    }),
    waitUntil: (work: Promise<unknown>) => {
      void work;
    },
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const run = queue.then(task, task);
      queue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    dispatch: vi.fn(async (event: { type?: string }, commit?: () => void) => {
      commit?.();
      if (event.type === 'stop-requested') {
        // Production enters `stopping` here; stop records clear only when the
        // allocation reaches `stopped` on a confirmed stop result.
        state = {
          ...state,
          kind: 'stopping',
          stopAt: Date.now(),
        };
      }
      return state;
    }),
    reschedule: vi.fn(async () => {}),
    armBy: vi.fn(async () => {}),
  };

  const confirmStopped = () => {
    const previousAllocationId = state.allocationId;
    state = initialAllocationState();
    if (stop.lease() !== undefined) stop.setLease(null);
    const factory = stop.factory();
    if (
      factory !== undefined &&
      factory.allocationId === previousAllocationId &&
      factory.forceAt !== null
    )
      stop.setFactory({ ...factory, forceAt: null });
  };

  return {
    db,
    storage,
    kvStore,
    stop,
    snapshots,
    owners,
    platform,
    capture,
    requests,
    captureStarted,
    confirmStopped,
    getState: () => state,
  };
}

describe('workspace stop capture abort and deadline', () => {
  it('aborts a stalled stop-time capture on a forced lease stop and releases the stop flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({ snapshotCaptureMs: 10_000 });
    const forceAt = NOW + 1_000;
    f.stop.setLease({ allocationId: ALLOCATION_ID, forceAt });

    const flight = observe(
      startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
        kind: 'lease',
        allocationId: ALLOCATION_ID,
      })
    );
    await flush(f.platform);
    await f.captureStarted;

    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.signal.aborted).toBe(false);
    expect(f.stop.inFlight()).toBe(true);
    expect(flight.settled).toBe(false);

    vi.setSystemTime(forceAt);
    await forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.getState());
    await flush(f.platform);

    expect(f.requests[0]?.signal.aborted).toBe(true);
    expect(flight.settled).toBe(true);
    await expect(flight.promise).resolves.toBe(false);
    expect(f.getState().kind).toBe('stopping');
    expect(f.stop.inFlight()).toBe(true);
    expect(readWorkspaceSpec(f.db)?.desiredState).toBe('stopped');

    f.confirmStopped();
    expect(f.stop.inFlight()).toBe(false);
  });

  it('aborts a stalled stop-time capture on a forced factory stop and releases the stop flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({
      snapshotCaptureMs: 10_000,
      factoryGrantId: FACTORY_GRANT_ID,
    });
    const forceAt = NOW + 1_000;
    f.stop.setFactory({
      grantId: FACTORY_GRANT_ID,
      allocationId: ALLOCATION_ID,
      forceAt,
    });

    const flight = observe(
      startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
        kind: 'lease',
        allocationId: ALLOCATION_ID,
      })
    );
    await flush(f.platform);
    await f.captureStarted;
    expect(f.stop.inFlight()).toBe(true);
    expect(flight.settled).toBe(false);

    vi.setSystemTime(forceAt);
    await forceFactoryWorkspaceStop(f.platform as never, f.db, f.owners as never, f.getState());
    await flush(f.platform);

    expect(f.requests[0]?.signal.aborted).toBe(true);
    expect(flight.settled).toBe(true);
    await expect(flight.promise).resolves.toBe(false);
    expect(f.getState().kind).toBe('stopping');
    expect(f.stop.inFlight()).toBe(true);
    expect(f.stop.factory()?.forceAt).toBe(forceAt);

    f.confirmStopped();
    expect(f.stop.inFlight()).toBe(false);
    expect(f.stop.factory()?.forceAt).toBeNull();
  });

  it('fails an explicit stop at its client-side capture deadline and releases the lock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({ snapshotCaptureMs: 100 });

    const stop = observe(stopWorkspace(f.platform as never, f.db, f.owners as never));
    await flush(f.platform);
    await f.captureStarted;
    expect(stop.settled).toBe(false);
    expect(f.stop.inFlight()).toBe(true);

    await vi.advanceTimersByTimeAsync(99);
    await flush(f.platform);
    expect(stop.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush(f.platform);
    expect(f.requests[0]?.signal.aborted).toBe(true);
    expect(stop.settled).toBe(true);
    await expect(stop.promise).resolves.toEqual({
      stopRequested: false,
      error: {
        code: 'capture_failed',
        message: 'There is no verified recoverable disk for the current allocation',
        retryable: true,
      },
    });
    expect(f.stop.inFlight()).toBe(false);
    expect(f.capture).toHaveBeenCalledTimes(1);
  });

  it('clamps a lease stop capture deadline to the remaining forceAt window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({ snapshotCaptureMs: 10_000 });
    const forceAt = NOW + 250;
    f.stop.setLease({ allocationId: ALLOCATION_ID, forceAt });

    const flight = observe(
      startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
        kind: 'lease',
        allocationId: ALLOCATION_ID,
      })
    );
    await flush(f.platform);
    await f.captureStarted;

    await vi.advanceTimersByTimeAsync(249);
    await flush(f.platform);
    expect(flight.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush(f.platform);
    expect(flight.settled).toBe(true);
    await expect(flight.promise).resolves.toBe(false);
    expect(f.requests[0]?.signal.aborted).toBe(true);
    expect(f.stop.inFlight()).toBe(true);
    expect(f.stop.lease()).toEqual({ allocationId: ALLOCATION_ID, forceAt });

    vi.setSystemTime(forceAt);
    await forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.getState());
    await flush(f.platform);
    expect(f.stop.inFlight()).toBe(true);
    f.confirmStopped();
    expect(f.stop.inFlight()).toBe(false);
  });

  it('recomputes a lease stop capture deadline after the queued activation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({ snapshotCaptureMs: 10_000 });
    const forceAt = NOW + 1_000;
    f.stop.setLease({ allocationId: ALLOCATION_ID, forceAt });
    const beginCapture = f.snapshots.beginCapture.bind(f.snapshots);
    f.snapshots.beginCapture = () => {
      vi.setSystemTime(NOW + 600);
      return beginCapture();
    };

    const flight = observe(
      startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
        kind: 'lease',
        allocationId: ALLOCATION_ID,
      })
    );
    await flush(f.platform);
    await f.captureStarted;
    expect(flight.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(399);
    await flush(f.platform);
    expect(flight.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush(f.platform);
    expect(flight.settled).toBe(true);
    await expect(flight.promise).resolves.toBe(false);
    expect(f.requests[0]?.signal.aborted).toBe(true);
    expect(f.stop.lease()).toEqual({ allocationId: ALLOCATION_ID, forceAt });

    vi.setSystemTime(forceAt);
    await forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.getState());
    await flush(f.platform);
    expect(f.stop.inFlight()).toBe(true);
    f.confirmStopped();
    expect(f.stop.inFlight()).toBe(false);
  });

  it('fails without calling the provider when the lease forceAt deadline has expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = await fixture({ snapshotCaptureMs: 10_000 });
    const forceAt = NOW - 1;
    f.stop.setLease({ allocationId: ALLOCATION_ID, forceAt });

    const flight = observe(
      startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
        kind: 'lease',
        allocationId: ALLOCATION_ID,
      })
    );
    await flush(f.platform);

    expect(f.capture).not.toHaveBeenCalled();
    expect(flight.settled).toBe(true);
    await expect(flight.promise).resolves.toBe(false);
    expect(f.stop.inFlight()).toBe(true);

    await forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.getState());
    await flush(f.platform);
    expect(f.stop.inFlight()).toBe(true);
    f.confirmStopped();
    expect(f.stop.inFlight()).toBe(false);
  });
});
