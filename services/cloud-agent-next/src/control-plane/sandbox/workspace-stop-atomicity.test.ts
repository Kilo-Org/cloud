import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import {
  initialAllocationState,
  type AllocationEvent,
  type AllocationState,
} from './allocation.js';
import { applyAllocationEvent, createAllocation } from './allocation-events.js';
import { upsertAllocationState } from './allocation-store.js';
import migrations from './drizzle/migrations.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { readSandboxProcess } from './sandbox-processes.js';
import { writeWorkspaceSnapshotAllocation } from './workspace-snapshot.js';
import {
  createWorkspaceStopState,
  forceFactoryWorkspaceStop,
  forceWorkspaceLeaseStop,
  startWorkspaceStop,
  stopWorkspace,
} from './workspace-stop.js';
import { adoptWorkspaceSpec, readWorkspaceSpec } from './workspace-spec.js';

const NOW = 1_000_000;
const WORKSPACE_STOP_KEY = 'control_plane_workspace_stop';
const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const ALLOCATION_ID = 'alloc-1';
const CONNECTION_ID = 'conn-1';
const PROVIDER_REF = 'provider-ref-1';
const PROCESS_ID = 'proc-1';
const FACTORY_GRANT_ID = '22222222-2222-4222-8222-222222222222';

type Faults = {
  failNextStopEpochWrite: boolean;
  onStopEpochWriteFaultRolledBack?: () => void;
};
type ApplyAllocationEvent = (...args: unknown[]) => Promise<AllocationState>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolution => {
    resolve = resolution;
  });
  return { promise, resolve };
}

function connectedState(overrides: Partial<AllocationState> = {}): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: ALLOCATION_ID,
    connectionId: CONNECTION_ID,
    providerRef: PROVIDER_REF,
    wrapperId: 'wrapper-1',
    lastFrameAt: NOW - 1_000,
    lastActivityAt: NOW - 1_000,
    ...overrides,
  };
}

function disconnectedExpiredState(): AllocationState {
  return connectedState({
    kind: 'disconnected',
    lastFrameAt: NOW - CONTROL_PLANE_TIMERS.sandbox.reconnectMs - 600_000,
  });
}

function workspaceSpecInput(factoryGrantId?: string) {
  return {
    mode: 'blank' as const,
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    ...(factoryGrantId === undefined ? {} : { factoryGrantId }),
    provider: 'kilo-managed' as const,
    providerBinding: null,
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user' as const, id: 'user-1' },
    placement: {},
    repositories: [],
    environment: null,
    environmentSetupCommandCount: 0,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
  };
}

/** A deterministic transactional KV/SQLite stub that injects one seeded stop-epoch write fault. */
function createFaultingStorage(
  sqlite: DatabaseSync,
  initialKv: Map<string, unknown>,
  faults: Faults
) {
  const kvStore = new Map(initialKv);
  let injectedStopEpochFault = false;
  const kvWrite = (key: string, value: unknown): void => {
    if (key === WORKSPACE_STOP_KEY && faults.failNextStopEpochWrite) {
      faults.failNextStopEpochWrite = false;
      injectedStopEpochFault = true;
      throw new Error('injected transient storage timeout persisting workspace stop epoch');
    }
    kvStore.set(key, value);
  };
  const storage = {
    kv: {
      get: <T>(key: string) => kvStore.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        kvWrite(key, value);
      },
      delete: (key: string) => kvStore.delete(key),
      list: ({ prefix }: { prefix?: string } = {}) =>
        [...kvStore.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix)),
    },
    // The async storage API remains compatible with the same SQLite-backed KV namespace.
    get: async <T>(key: string) => kvStore.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      kvWrite(key, value);
    },
    delete: async (key: string) => {
      kvStore.delete(key);
    },
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      const snapshot = new Map(kvStore);
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        kvStore.clear();
        for (const [key, value] of snapshot) kvStore.set(key, value);
        if (injectedStopEpochFault) {
          injectedStopEpochFault = false;
          faults.onStopEpochWriteFaultRolledBack?.();
        }
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  return { storage, kvStore };
}

async function fixture(
  options: {
    factory?: boolean;
    state?: AllocationState;
    durable?: boolean;
    stopRecord?: {
      epoch: number;
      at: number;
      retainedDisk?: { providerRef: string; allocationId: string };
    };
    retainedWorkspace?: {
      verifyCurrentDisk?: (ref: string) => Promise<boolean>;
      stopVerified?: (ref: string) => Promise<'terminal' | 'retryable'>;
    };
    onStopEpochWriteFaultRolledBack?: () => void;
  } = {}
) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const faults: Faults = {
    failNextStopEpochWrite: false,
    onStopEpochWriteFaultRolledBack: options.onStopEpochWriteFaultRolledBack,
  };
  const initialKv = new Map<string, unknown>([
    [WORKSPACE_STOP_KEY, options.stopRecord ?? { epoch: 3, at: 100 }],
  ]);
  const { storage, kvStore } = createFaultingStorage(sqlite, initialKv, faults);
  const db = drizzle(storage);
  await migrate(db, migrations);

  const state = options.state ?? connectedState();
  upsertAllocationState(db, state);
  adoptWorkspaceSpec(db, {
    workspaceId: WORKSPACE_ID,
    contract: 'sandbox_v1',
    origin: null,
    spec: workspaceSpecInput(options.factory ? FACTORY_GRANT_ID : undefined),
  });
  sqlite
    .prepare(
      `UPDATE workspace_spec
       SET desired_state = 'ready', allocation_generation = ?, prepare_attempt = 0,
           last_error = NULL, updated_at = ?
       WHERE id = 'current'`
    )
    .run(ALLOCATION_ID, NOW);
  sqlite
    .prepare(
      `INSERT INTO sandbox_processes (
        pid, idempotency_key, request_sha256, argv_json, cwd, status, allocation_generation,
        started_at, ended_at, exit_code, signal, timed_out, error, last_seq,
        pending_signal, pending_signal_expires_at, pending_signal_request_id, updated_at
      ) VALUES (?, NULL, NULL, '["sleep","60"]', '/workspace', 'running', ?, ?, NULL, NULL, NULL, 0, NULL, 0, NULL, NULL, NULL, ?)`
    )
    .run(PROCESS_ID, ALLOCATION_ID, NOW - 1_000, NOW - 1_000);

  const stop = createWorkspaceStopState(storage);
  const reconnectRetry = {
    allocationId: ALLOCATION_ID,
    providerRef: PROVIDER_REF,
    connectionId: CONNECTION_ID,
    lastFrameAt: state.lastFrameAt ?? 0,
    retries: 1,
    nextAt: NOW - 1,
  };
  stop.setReconnectRetry(reconnectRetry);

  const allocation = createAllocation(db, storage.kv, () => {});
  const providerStop = deferred<'terminal'>();
  const adapter = {
    stop: vi.fn(() => providerStop.promise),
    retainedWorkspace:
      options.retainedWorkspace === undefined
        ? undefined
        : {
            available: vi.fn(async () => true),
            target: vi.fn(async () => undefined),
            destroy: vi.fn(async () => 'destroyed' as const),
            ...options.retainedWorkspace,
          },
    environmentSnapshots: undefined,
    workspaceSnapshots: undefined,
  } as unknown as ProviderAdapter;
  const provider = {
    adapter: () => adapter,
    durable: () => options.durable ?? false,
    pin: (): StoredProviderPin | null => null,
    kind: () => 'cloudflare-containers' as const,
    allocationName: () => 'sbx-test',
    containment: () => null,
  };
  const owners = {
    stop,
    allocation,
    wrapper: {
      bound: () => null,
      send: () => false,
      capturesWorkspace: () => false,
      runsTerminals: () => false,
    },
    routes: {
      dispatch: vi.fn(async () => ({ ok: true })),
      failPreparing: vi.fn(async () => {}),
      applyEffects: vi.fn(async () => {}),
    },
    pending: { requests: () => 0, uploads: () => 0 },
    provider,
    snapshots: { abortCapture: vi.fn(), capturing: () => false },
    workspace: { idleTimeoutMs: () => 600_000 },
    processes: { settleProcesses: vi.fn() },
    prepare: { dispatching: () => false },
    launch: { busy: () => false },
    workspaceScm: { issueForConnected: vi.fn(async () => {}) },
    teardown: {
      retained: () => undefined,
      release: () => undefined,
      interactive: () => false,
      putRelease: vi.fn(),
    },
  };

  const background: Promise<unknown>[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const platform = {
    sandboxId: 'sbx-test',
    env: () => ({}),
    timers: () => CONTROL_PLANE_TIMERS.sandbox,
    waitUntil: (work: Promise<unknown>) => {
      background.push(Promise.resolve(work));
    },
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const run = queue.then(task, task);
      queue = run.then(
        () => {},
        () => {}
      );
      return run;
    },
    dispatch: (event: AllocationEvent, commit?: () => void) => {
      const apply = applyAllocationEvent as unknown as ApplyAllocationEvent;
      return commit === undefined
        ? apply(platform, storage, db, owners, event)
        : apply(platform, storage, db, owners, event, commit);
    },
    reschedule: vi.fn(async () => {}),
    armBy: vi.fn(async () => {}),
  };

  const armStopEpochFault = () => {
    faults.failNextStopEpochWrite = true;
  };
  const assertRolledBack = async (expectedState: AllocationState) => {
    expect(readWorkspaceSpec(db)?.desiredState).toBe('ready');
    expect(readSandboxProcess(db, PROCESS_ID)?.status).toBe('running');
    expect(await allocation.read()).toEqual(expectedState);
    await expect(stop.read()).resolves.toEqual({ epoch: 3, at: 100 });
    await expect(storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({ epoch: 3, at: 100 });
    expect(stop.reconnectRetry(expectedState)).toEqual(reconnectRetry);
    expect(owners.processes.settleProcesses).not.toHaveBeenCalled();
  };
  const assertStoppedTransition = async () => {
    expect(readWorkspaceSpec(db)?.desiredState).toBe('stopped');
    expect(readSandboxProcess(db, PROCESS_ID)?.status).toBe('lost');
    expect((await allocation.read()).kind).toBe('stopping');
    await expect(stop.read()).resolves.toEqual({ epoch: 4, at: NOW });
    await expect(storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({ epoch: 4, at: NOW });
    expect(stop.reconnectRetry(state)).toBeUndefined();
    expect(owners.processes.settleProcesses).toHaveBeenCalledWith([PROCESS_ID]);
  };
  const finish = async () => {
    providerStop.resolve('terminal');
    while (background.length > 0) await Promise.all(background.splice(0));
    await queue;
  };
  const writeDisk = (invalidationGeneration = 0) => {
    writeWorkspaceSnapshotAllocation(db, {
      allocationId: ALLOCATION_ID,
      runtimeIdentity: 'runtime-1',
      owner: {
        sandboxId: 'sbx-test',
        workspaceId: WORKSPACE_ID,
        directory: '/workspace',
        userId: 'user-1',
      },
      invalidationGeneration,
      lastMutationAt: 0,
    });
  };
  return {
    sqlite,
    db,
    storage,
    kvStore,
    stop,
    allocation,
    owners,
    platform,
    state,
    adapter,
    armStopEpochFault,
    assertRolledBack,
    assertStoppedTransition,
    finish,
    writeDisk,
  };
}

describe('workspace stop atomicity', () => {
  it('rolls back every durable stop mutation on a transient epoch write fault and retries cleanly', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const f = await fixture();
      f.armStopEpochFault();

      await expect(
        stopWorkspace(f.platform as never, f.db, f.owners as never)
      ).resolves.toMatchObject({ stopRequested: false });
      expect(f.stop.inFlight()).toBe(false);
      await f.assertRolledBack(f.state);

      await expect(stopWorkspace(f.platform as never, f.db, f.owners as never)).resolves.toEqual({
        stopRequested: true,
      });
      await f.assertStoppedTransition();
      await f.finish();
      expect((await f.allocation.read()).kind).toBe('stopped');
      expect(readWorkspaceSpec(f.db)?.desiredState).toBe('stopped');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rolls back the reconnect-tail stop commit and lets startWorkspaceStop retry', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const state = disconnectedExpiredState();
      const f = await fixture({ state, durable: true });
      f.armStopEpochFault();

      await expect(
        startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
          kind: 'reconnect',
          expired: state,
        })
      ).rejects.toThrow('injected transient storage timeout');
      expect(f.stop.inFlight()).toBe(false);
      await f.assertRolledBack(state);

      await expect(
        startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
          kind: 'reconnect',
          expired: state,
        })
      ).resolves.toBe(false);
      await f.assertStoppedTransition();
      await f.finish();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rolls back forceWorkspaceLeaseStop and keeps its durable retry admitted', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const f = await fixture();
      f.stop.setLease({ allocationId: ALLOCATION_ID, forceAt: NOW - 1 });
      f.armStopEpochFault();

      await expect(
        forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.state)
      ).rejects.toThrow('injected transient storage timeout');
      await f.assertRolledBack(f.state);
      expect(f.stop.lease()).toEqual({ allocationId: ALLOCATION_ID, forceAt: NOW - 1 });

      await expect(
        forceWorkspaceLeaseStop(f.platform as never, f.db, f.owners as never, f.state)
      ).resolves.toMatchObject({ kind: 'stopping' });
      await f.assertStoppedTransition();
      await f.finish();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the verified retained disk when the reconnect stop commit fails and the hold deadline forces a commit', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const state = disconnectedExpiredState();
      const verifiedStop = deferred<'terminal'>();
      const verifyCurrentDisk = vi.fn(async () => true);
      const stopVerified = vi.fn(() => verifiedStop.promise);
      const f = await fixture({
        state,
        durable: true,
        retainedWorkspace: { verifyCurrentDisk, stopVerified },
      });
      f.writeDisk();
      f.armStopEpochFault();

      await expect(
        startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
          kind: 'reconnect',
          expired: state,
        })
      ).resolves.toBe(false);

      const retainedDisk = { providerRef: PROVIDER_REF, allocationId: ALLOCATION_ID };
      expect(verifyCurrentDisk).toHaveBeenCalledWith(PROVIDER_REF);
      expect((await f.allocation.read()).kind).toBe('stopping');
      await expect(f.stop.read()).resolves.toEqual({ epoch: 4, at: NOW, retainedDisk });
      await expect(f.storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({
        epoch: 4,
        at: NOW,
        retainedDisk,
      });
      expect(f.stop.reconnectRetry(state)).toBeUndefined();

      verifiedStop.resolve('terminal');
      await f.finish();
      expect(stopVerified).toHaveBeenCalledWith(PROVIDER_REF);
      expect(f.adapter.stop).not.toHaveBeenCalled();
      expect((await f.allocation.read()).kind).toBe('stopped');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not record a verified retained disk invalidated while verification is in flight', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const state = disconnectedExpiredState();
      const ref = { f: undefined as Awaited<ReturnType<typeof fixture>> | undefined };
      const verifyCurrentDisk = vi.fn(async () => {
        ref.f!.writeDisk(1);
        return true;
      });
      const stopVerified = vi.fn(async () => 'terminal' as const);
      const f = await fixture({
        state,
        durable: true,
        retainedWorkspace: { verifyCurrentDisk, stopVerified },
      });
      ref.f = f;
      f.writeDisk();

      await expect(
        startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
          kind: 'reconnect',
          expired: state,
        })
      ).resolves.toBe(false);

      expect(verifyCurrentDisk).toHaveBeenCalledWith(PROVIDER_REF);
      expect((await f.allocation.read()).kind).toBe('stopping');
      await expect(f.stop.read()).resolves.toEqual({ epoch: 4, at: NOW });
      await expect(f.storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({ epoch: 4, at: NOW });

      await f.finish();
      expect(stopVerified).not.toHaveBeenCalled();
      expect(f.adapter.stop).toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('drops a verified retained disk invalidated before the hold-deadline fallback commit', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const state = disconnectedExpiredState();
      const ref = { f: undefined as Awaited<ReturnType<typeof fixture>> | undefined };
      const verifyCurrentDisk = vi.fn(async () => true);
      const stopVerified = vi.fn(async () => 'terminal' as const);
      const f = await fixture({
        state,
        durable: true,
        retainedWorkspace: { verifyCurrentDisk, stopVerified },
        onStopEpochWriteFaultRolledBack: () => ref.f!.writeDisk(1),
      });
      ref.f = f;
      f.writeDisk();
      f.armStopEpochFault();

      await expect(
        startWorkspaceStop(f.platform as never, f.db, f.owners as never, {
          kind: 'reconnect',
          expired: state,
        })
      ).resolves.toBe(false);

      expect(verifyCurrentDisk).toHaveBeenCalledWith(PROVIDER_REF);
      expect((await f.allocation.read()).kind).toBe('stopping');
      await expect(f.stop.read()).resolves.toEqual({ epoch: 4, at: NOW });
      await expect(f.storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({ epoch: 4, at: NOW });

      await f.finish();
      expect(stopVerified).not.toHaveBeenCalled();
      expect(f.adapter.stop).toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rolls back resume-verified-stop and its epoch bump together', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const state: AllocationState = {
        ...initialAllocationState(),
        kind: 'stopped',
        unconfirmedProviderRef: PROVIDER_REF,
      };
      const retainedDisk = { providerRef: PROVIDER_REF, allocationId: ALLOCATION_ID };
      const verifiedStop = deferred<'terminal'>();
      const stopVerified = vi.fn(() => verifiedStop.promise);
      const f = await fixture({
        state,
        durable: true,
        stopRecord: { epoch: 3, at: 100, retainedDisk },
        retainedWorkspace: { stopVerified },
      });
      f.writeDisk();
      f.armStopEpochFault();

      await expect(
        stopWorkspace(f.platform as never, f.db, f.owners as never)
      ).resolves.toMatchObject({
        stopRequested: false,
        error: { code: 'capture_failed' },
      });
      expect(f.stop.inFlight()).toBe(false);
      expect(readWorkspaceSpec(f.db)?.desiredState).toBe('ready');
      expect(readSandboxProcess(f.db, PROCESS_ID)?.status).toBe('running');
      expect(await f.allocation.read()).toEqual(state);
      await expect(f.stop.read()).resolves.toEqual({ epoch: 3, at: 100, retainedDisk });
      await expect(f.storage.get(WORKSPACE_STOP_KEY)).resolves.toEqual({
        epoch: 3,
        at: 100,
        retainedDisk,
      });

      await expect(stopWorkspace(f.platform as never, f.db, f.owners as never)).resolves.toEqual({
        stopRequested: true,
      });
      expect((await f.allocation.read()).kind).toBe('stopping');
      await expect(f.stop.read()).resolves.toEqual({ epoch: 4, at: NOW, retainedDisk });

      verifiedStop.resolve('terminal');
      await f.finish();
      expect(stopVerified).toHaveBeenCalledWith(PROVIDER_REF);
      expect(f.adapter.stop).not.toHaveBeenCalled();
      expect((await f.allocation.read()).kind).toBe('stopped');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rolls back forceFactoryWorkspaceStop and keeps its durable retry admitted', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const f = await fixture({ factory: true });
      f.stop.setFactory({
        grantId: FACTORY_GRANT_ID,
        allocationId: ALLOCATION_ID,
        forceAt: NOW - 1,
      });
      f.armStopEpochFault();

      await expect(
        forceFactoryWorkspaceStop(f.platform as never, f.db, f.owners as never, f.state)
      ).rejects.toThrow('injected transient storage timeout');
      await f.assertRolledBack(f.state);
      expect(f.stop.factory()).toEqual({
        grantId: FACTORY_GRANT_ID,
        allocationId: ALLOCATION_ID,
        forceAt: NOW - 1,
      });

      await expect(
        forceFactoryWorkspaceStop(f.platform as never, f.db, f.owners as never, f.state)
      ).resolves.toMatchObject({ kind: 'stopping' });
      await f.assertStoppedTransition();
      await f.finish();
      expect(f.stop.factory()).toMatchObject({ forceAt: null });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('lets a synchronous commit hook return null', async () => {
    const f = await fixture();
    await expect(
      f.platform.dispatch(
        { type: 'stop-requested', at: NOW, reason: 'sandbox_stopped' },
        (() => null) as unknown as () => void
      )
    ).resolves.toMatchObject({ kind: 'stopping' });
    await f.finish();
    expect((await f.allocation.read()).kind).toBe('stopped');
  });

  it('rejects async and thenable commit hooks inside the allocation transaction', async () => {
    for (const hook of [
      async () => {
        throw new Error('hook failed');
      },
      () => ({
        then(_resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
          reject(new Error('hook failed'));
        },
      }),
    ]) {
      const f = await fixture();
      await expect(
        f.platform.dispatch(
          { type: 'stop-requested', at: NOW, reason: 'sandbox_stopped' },
          hook as unknown as () => void
        )
      ).rejects.toThrow('Allocation commit hook must be synchronous');
      expect(await f.allocation.read()).toEqual(f.state);
      await expect(f.stop.read()).resolves.toEqual({ epoch: 3, at: 100 });
    }
  });
});
