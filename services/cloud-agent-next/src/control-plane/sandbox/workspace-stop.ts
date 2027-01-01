import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { withTimeout } from '@kilocode/worker-utils';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneDispatchResult,
  ControlPlaneRequestError,
  ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import type { AllocationState } from './allocation.js';
import type { FactoryStopFence } from '../factory-stop.js';
import type { PendingRequests } from './control-requests.js';
import {
  factoryAllocationNeverDispatched,
  hasFactoryAllocationStopped,
} from './factory-allocation-evidence.js';
import type { AlarmReadSnapshot, Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { invalidateSnapshotRoutes, listRoutes } from './routes.js';
import type { WorkspaceProcesses } from './workspace-processes.js';
import {
  abandonSandboxProcesses,
  countLiveSandboxProcesses,
  hasLiveSandboxProcesses,
  liveSandboxProcessPidsForAllocation,
} from './sandbox-processes.js';
import {
  captureIdleWorkspaceSnapshot,
  liveWorkspaceRoutes,
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  sameWorkspaceSnapshotIdentity,
  WORKSPACE_SNAPSHOT_TTL_MS,
  workspaceSnapshotRouteEligible,
  type WorkspaceSnapshotAllocation,
  type WorkspaceSnapshotIdentity,
} from './workspace-snapshot.js';
import {
  invalidateSnapshotWorkspaceSpec,
  markWorkspaceStopped,
  isSandboxV1Workspace,
  type WorkspaceSpecRecord,
  readWorkspaceSpec,
  snapshotWorkspaceSpec,
  workspaceMutable,
} from './workspace-spec.js';

const WORKSPACE_STOP_KEY = 'control_plane_workspace_stop';
const FACTORY_WORKSPACE_STOP_KEY = 'factory_workspace_stop';
const WORKSPACE_LEASE_STOP_KEY = 'workspace_lease_stop';
export const FACTORY_EXPLICIT_STOP_PREFIX = 'factory_explicit_stop/';
const FACTORY_STOP_TARGET_KEY = 'factory_session_stop_target';
const FACTORY_STOP_GRACE_MS = 20_000;
type FactoryWorkspaceStop = {
  grantId: string;
  allocationId: string | null;
  forceAt: number | null;
  grantDenied?: true;
};
type WorkspaceLeaseStop = {
  allocationId: string;
  forceAt: number | null;
};
const WORKSPACE_RECONNECT_RETRY_KEY = 'control_plane_workspace_reconnect_retry';
type WorkspaceReconnectRetry = {
  allocationId: string | null;
  connectionId: string | null;
  providerRef: string | null;
  lastFrameAt: number;
  retries: number;
  nextAt: number;
};

const workspaceStopSchema = z.object({
  epoch: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  retainedDisk: z.object({ providerRef: z.string(), allocationId: z.string() }).optional(),
});

type WorkspaceStop = z.infer<typeof workspaceStopSchema>;
type RetainedWorkspaceDisk = NonNullable<WorkspaceStop['retainedDisk']>;
type VerifiedRetainedDisk = {
  disk: RetainedWorkspaceDisk;
  invalidationGeneration: number;
};

/**
 * The v1 workspace stop: the one stop in flight, the stored stop record and the reconnect retry
 * of a disconnected allocation. A bumped epoch tells a late result of an older stop from the
 * current one.
 */
export function createWorkspaceStopState(storage: DurableObjectStorage) {
  let flight: Promise<boolean> | null = null;
  let flightGeneration = 0;
  const factory = () => storage.kv.get<FactoryWorkspaceStop>(FACTORY_WORKSPACE_STOP_KEY);
  const lease = () => storage.kv.get<WorkspaceLeaseStop>(WORKSPACE_LEASE_STOP_KEY);
  const readSync = (): WorkspaceStop => {
    const parsed = workspaceStopSchema.safeParse(storage.kv.get<unknown>(WORKSPACE_STOP_KEY));
    return parsed.success ? parsed.data : { epoch: 0, at: 0 };
  };
  const bumpEpochSync = (
    at: number,
    retainedDisk?: WorkspaceStop['retainedDisk']
  ): WorkspaceStop => {
    const previous = readSync();
    const stop = {
      ...previous,
      epoch: previous.epoch + 1,
      at,
      ...(retainedDisk === undefined ? {} : { retainedDisk }),
    };
    storage.kv.put(WORKSPACE_STOP_KEY, stop);
    return stop;
  };
  const read = async (): Promise<WorkspaceStop> => readSync();
  return {
    /** True from the start of a stop until its tail has run on the queue. */
    inFlight: () => flight !== null || factory()?.forceAt != null || lease()?.forceAt != null,
    factoryGrantDenied: () => factory()?.grantDenied === true,
    read,
    factory,
    setFactory: (stop: FactoryWorkspaceStop) => storage.kv.put(FACTORY_WORKSPACE_STOP_KEY, stop),
    lease,
    setLease: (stop: WorkspaceLeaseStop | null) => {
      if (stop === null) storage.kv.delete(WORKSPACE_LEASE_STOP_KEY);
      else storage.kv.put(WORKSPACE_LEASE_STOP_KEY, stop);
    },
    /**
     * Starts a new stop epoch at `at`. The retained disk stays unless the stop retained another.
     */
    async bumpEpoch(
      at: number,
      retainedDisk?: WorkspaceStop['retainedDisk']
    ): Promise<WorkspaceStop> {
      return bumpEpochSync(at, retainedDisk);
    },
    /** Synchronous epoch bump for callers already inside a storage transaction. */
    bumpEpochSync,
    /**
     * Returns the stop in flight, whatever the caller asked for, or starts `run`. The flight ends
     * when `run` calls `settle`, which it does on the queue before rearming the alarm, since the
     * alarm time depends on it. A run that never settles keeps the flight.
     */
    join(run: (settle: () => void) => Promise<boolean>): Promise<boolean> {
      if (flight !== null) return flight;
      const generation = ++flightGeneration;
      const started = run(() => {
        if (flightGeneration === generation) flight = null;
      });
      flight = started;
      return started;
    },
    /** The retry of an expired reconnect window, if it is for this exact disconnection. */
    reconnectRetry(state: AllocationState): WorkspaceReconnectRetry | undefined {
      const retry = storage.kv.get<WorkspaceReconnectRetry>(WORKSPACE_RECONNECT_RETRY_KEY);
      if (
        retry?.allocationId === state.allocationId &&
        retry.connectionId === state.connectionId &&
        retry.providerRef === state.providerRef &&
        retry.lastFrameAt === state.lastFrameAt
      )
        return retry;
      return undefined;
    },
    setReconnectRetry(retry: WorkspaceReconnectRetry | null): void {
      if (retry === null) storage.kv.delete(WORKSPACE_RECONNECT_RETRY_KEY);
      else storage.kv.put<WorkspaceReconnectRetry>(WORKSPACE_RECONNECT_RETRY_KEY, retry);
    },
  };
}

export type WorkspaceStopState = ReturnType<typeof createWorkspaceStopState>;

type StopDatabase = ReturnType<typeof drizzle>;

/** The owners a workspace stop asks. Each answer is read when it is used. */
export type StopOwners = {
  stop: WorkspaceStopState;
  allocation: {
    read(): Promise<AllocationState>;
  };
  wrapper: {
    bound(state: AllocationState): WebSocket | null;
    send(socket: WebSocket, frame: ControlPlaneWrapperFrame): boolean;
    capturesWorkspace(socket: WebSocket): boolean;
    runsTerminals(socket: WebSocket): boolean;
  };
  routes: {
    /** Sends to the bound wrapper, refusing while the workspace is deleted or stopping. */
    dispatch(
      frame: ControlPlaneWrapperFrame,
      expectedAllocationId?: string
    ): Promise<ControlPlaneDispatchResult>;
  };
  pending: PendingRequests;
  provider: { adapter(): ProviderAdapter; durable(): boolean; pin(): StoredProviderPin | null };
  snapshots: {
    beginCapture(): AbortSignal;
    endCapture(signal?: AbortSignal): void;
    abortCapture(): void;
  };
  workspace: { idleTimeoutMs(state: AllocationState): number };
  /** Settles in-flight `exec` waiters after a committed stop abandons live processes. */
  processes: Pick<WorkspaceProcesses, 'settleProcesses'>;
};

/** Why compute is being released; each reason has its own checks in the stop gate. */
type StopReason =
  | { kind: 'explicit' }
  | { kind: 'idle' }
  /** The reconnect window of this disconnection expired. */
  | { kind: 'reconnect'; expired: AllocationState }
  /** Billing no longer admits this allocation. */
  | { kind: 'lease'; allocationId: string };

/** Called on the serial queue. The fallback deadline survives losing the graceful stop flight. */
export async function beginFactoryWorkspaceStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  allocationId: string | null,
  grantDenied?: true
): Promise<void> {
  const workspace = readWorkspaceSpec(db);
  const grantId = isSandboxV1Workspace(workspace) ? workspace?.spec.factoryGrantId : undefined;
  const existing = owners.stop.factory();
  if (!grantId) return;
  const denied = grantDenied ?? (existing?.grantId === grantId ? existing.grantDenied : undefined);
  if (existing?.grantId === grantId && existing.allocationId === allocationId) {
    if (denied && !existing.grantDenied) owners.stop.setFactory({ ...existing, grantDenied: true });
    return;
  }
  if (allocationId === null) {
    if (denied) {
      if (existing?.grantId === grantId && existing.forceAt === null) {
        if (!existing.grantDenied) owners.stop.setFactory({ ...existing, grantDenied: true });
      } else {
        owners.stop.setFactory({ grantId, allocationId, forceAt: null, grantDenied: true });
      }
    }
    return;
  }
  const forceAt = Date.now() + FACTORY_STOP_GRACE_MS;
  await platform.armBy(forceAt);
  owners.stop.setFactory({
    grantId,
    allocationId,
    forceAt,
    ...(denied && { grantDenied: denied }),
  });
  platform.waitUntil(startWorkspaceStop(platform, db, owners, { kind: 'lease', allocationId }));
}

/**
 * Records the bounded graceful-stop window for a non-factory lease stop and starts it. Called on
 * the serial queue. The forced-stop deadline survives losing the graceful stop flight.
 */
export async function beginWorkspaceLeaseStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  allocationId: string
): Promise<void> {
  const existing = owners.stop.lease();
  if (existing?.allocationId === allocationId && existing.forceAt !== null) return;
  const forceAt = Date.now() + FACTORY_STOP_GRACE_MS;
  await platform.armBy(forceAt);
  owners.stop.setLease({ allocationId, forceAt });
  platform.waitUntil(startWorkspaceStop(platform, db, owners, { kind: 'lease', allocationId }));
}

export function factoryStopTargetSettled(
  kv: DurableObjectStorage['kv'],
  state: AllocationState,
  target: string | null,
  neverDispatchedTarget: string | null = null
) {
  return (
    target === null ||
    (state.allocationId !== target &&
      (hasFactoryAllocationStopped(kv, target) ||
        (target === neverDispatchedTarget && factoryAllocationNeverDispatched(kv, target))))
  );
}

/** Called on the serial queue, after the Sandbox validates the claim. */
export async function requestFactoryAllocationStop(
  platform: Platform,
  storage: DurableObjectStorage,
  db: StopDatabase,
  owners: StopOwners & { launch: { busy(): boolean } },
  fence: FactoryStopFence
): Promise<'confirmed' | 'pending'> {
  const state = await owners.allocation.read();
  if (fence.grantDenied) {
    await beginFactoryWorkspaceStop(platform, db, owners, state.allocationId, true);
    const stop = owners.stop.factory();
    return state.kind === 'stopped' &&
      state.unconfirmedProviderRef === null &&
      !owners.launch.busy() &&
      factoryStopTargetSettled(
        storage.kv,
        state,
        fence.allocationId,
        stop?.forceAt === null ? stop.allocationId : null
      )
      ? 'confirmed'
      : 'pending';
  }
  const pinned =
    fence.allocationId === null
      ? storage.kv.get<{ allocationId: string | null }>(FACTORY_STOP_TARGET_KEY)
      : undefined;
  // The validated claim owns the allocation regardless of route retries. Resolve a missing
  // allocation ID only once, so a lost stop reply cannot retarget a later allocation.
  const target = pinned ? pinned.allocationId : (fence.allocationId ?? state.allocationId);
  const pinTarget = fence.allocationId === null && pinned === undefined;
  if (
    pinTarget &&
    target === null &&
    (state.unconfirmedProviderRef !== null || owners.launch.busy())
  )
    return 'pending';
  if (target !== null && state.allocationId === target)
    await beginFactoryWorkspaceStop(platform, db, owners, target);
  if (pinTarget) storage.kv.put(FACTORY_STOP_TARGET_KEY, { allocationId: target });

  const stop = owners.stop.factory();
  return factoryStopTargetSettled(
    storage.kv,
    state,
    target,
    pinned ? target : stop?.forceAt === null ? stop.allocationId : null
  )
    ? 'confirmed'
    : 'pending';
}

export function factoryWorkspaceStopAt(owners: Pick<StopOwners, 'stop'>, state: AllocationState) {
  const stop = owners.stop.factory();
  return stop &&
    ((stop.allocationId === state.allocationId && state.kind !== 'stopping') ||
      (state.kind === 'stopped' && state.unconfirmedProviderRef === null))
    ? stop.forceAt
    : null;
}

export function workspaceLeaseStopAt(owners: Pick<StopOwners, 'stop'>, state: AllocationState) {
  const stop = owners.stop.lease();
  return stop &&
    ((stop.allocationId === state.allocationId && state.kind !== 'stopping') ||
      state.kind === 'stopped')
    ? stop.forceAt
    : null;
}

/** Called on the serial queue after the bounded quiesce/capture chance. */
export async function forceWorkspaceLeaseStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  state: AllocationState,
  snapshot?: AlarmReadSnapshot
): Promise<AllocationState> {
  const stop = owners.stop.lease();
  if (!stop) return state;
  const at = workspaceLeaseStopAt(owners, state);
  if (at === null || at > Date.now()) return state;
  const workspace = snapshotWorkspaceSpec(db, snapshot, readWorkspaceSpec);
  if (!isSandboxV1Workspace(workspace) || workspace?.spec.factoryGrantId !== undefined) {
    owners.stop.setLease(null);
    return state;
  }
  if (state.kind === 'stopped') {
    owners.stop.setLease(null);
    return state;
  }
  owners.snapshots.abortCapture();
  if (snapshot !== undefined ? workspace?.desiredState !== 'deleted' : workspaceMutable(db)) {
    const committed = await commitWorkspaceStop(platform, db, owners, undefined, snapshot);
    if (committed !== undefined) return committed;
  } else
    await platform.dispatch(
      { type: 'stop-requested', at: Date.now(), reason: 'sandbox_stopped' },
      undefined,
      snapshot === undefined ? undefined : { snapshot, suppressReschedule: true }
    );
  return owners.allocation.read();
}

/** Called on the serial queue after the bounded quiesce/capture chance. */
export async function forceFactoryWorkspaceStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  state: AllocationState,
  snapshot?: AlarmReadSnapshot
): Promise<AllocationState> {
  const at = factoryWorkspaceStopAt(owners, state);
  const workspace = snapshotWorkspaceSpec(db, snapshot, readWorkspaceSpec);
  const stop = owners.stop.factory();
  if (
    at === null ||
    at > Date.now() ||
    !stop ||
    !isSandboxV1Workspace(workspace) ||
    workspace?.spec.factoryGrantId !== stop.grantId
  ) {
    return state;
  }
  if (state.kind === 'stopped') {
    owners.stop.setFactory({ ...stop, forceAt: null });
    return state;
  }
  owners.snapshots.abortCapture();
  if (snapshot !== undefined ? workspace?.desiredState !== 'deleted' : workspaceMutable(db)) {
    const committed = await commitWorkspaceStop(platform, db, owners, undefined, snapshot);
    if (committed !== undefined) return committed;
  } else
    await platform.dispatch(
      { type: 'stop-requested', at: Date.now(), reason: 'sandbox_stopped' },
      undefined,
      snapshot === undefined ? undefined : { snapshot, suppressReschedule: true }
    );
  return owners.allocation.read();
}

/**
 * Stops compute while keeping the workspace record and its disk identity. A durable provider
 * confirms a disk capture before the stop; a capture failure refuses the stop instead of
 * reporting a durable disk that was lost.
 */
export async function stopWorkspace(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners
): Promise<{ stopRequested: boolean; error?: ControlPlaneRequestError }> {
  const workspace = readWorkspaceSpec(db);
  if (workspace === null)
    return {
      stopRequested: false,
      error: { code: 'not_found', message: 'The workspace does not exist', retryable: false },
    };
  if (workspace.desiredState === 'deleted')
    return {
      stopRequested: false,
      error: { code: 'workspace_deleted', message: 'The workspace is deleted', retryable: false },
    };
  if (!(await startWorkspaceStop(platform, db, owners, { kind: 'explicit' })))
    return { stopRequested: false, error: await explicitStopRefusal(db, owners) };
  logControlDiagnostic('sandbox_v1_stop_requested', {
    sandboxId: platform.sandboxId,
    workspaceId: workspace.workspaceId,
  });
  return { stopRequested: true };
}

const UNVERIFIED_DISK: ControlPlaneRequestError = {
  code: 'capture_failed',
  message: 'There is no verified recoverable disk for the current allocation',
  retryable: true,
};

/**
 * Why an explicit stop was refused, read after the refusal. Only a connected, ready sandbox blames
 * its own work, since the caller can end that work; a disconnected wrapper keeps its process rows
 * but cannot receive a kill. Any other refusal is the unverified disk.
 */
async function explicitStopRefusal(
  db: StopDatabase,
  owners: StopOwners
): Promise<ControlPlaneRequestError> {
  const connectedAndReady =
    (await owners.allocation.read()).kind === 'connected' &&
    readWorkspaceSpec(db)?.desiredState === 'ready';
  if (!connectedAndReady) return UNVERIFIED_DISK;
  if (hasLiveSandboxProcesses(db))
    return {
      code: 'processes_running',
      message: 'A process is still running in the sandbox; kill it or let it exit, then stop again',
      retryable: true,
    };
  if (owners.pending.requests() > 0 || owners.pending.uploads() > 0)
    return {
      code: 'sandbox_busy',
      message: 'A request or upload is still in progress; stop again once it finishes',
      retryable: true,
    };
  return UNVERIFIED_DISK;
}

/**
 * Starts a stop for `reason`, or returns the stop in flight whatever its reason. Resolves true
 * once compute is stopping with its disk accounted for.
 */
export function startWorkspaceStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  reason: StopReason
): Promise<boolean> {
  return owners.stop.join(settle => {
    // A stop that verified the retained disk before a failed commit must carry that proof into
    // the hold-deadline fallback below instead of letting the fallback stop without it.
    let verifiedRetainedDisk: VerifiedRetainedDisk | undefined;
    return captureAndStopWorkspace(platform, db, owners, reason, disk => {
      verifiedRetainedDisk = disk;
    })
      .catch(error => {
        logControlDiagnostic(
          'sandbox_v1_stop_capture_failed',
          {
            sandboxId: platform.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          },
          'warn'
        );
        return false;
      })
      .then(async stopped => {
        await platform.enqueue(async () => {
          try {
            const state = await owners.allocation.read();
            if (
              stopped !== true &&
              reason.kind === 'reconnect' &&
              sameDisconnection(state, reason.expired) &&
              workspaceMutable(db) &&
              state.lastFrameAt !== null
            ) {
              const now = Date.now();
              const reconnectMs = platform.timers().reconnectMs;
              const holdDeadlineAt =
                state.lastFrameAt + reconnectMs + owners.workspace.idleTimeoutMs(state);
              if (now >= holdDeadlineAt) {
                owners.snapshots.abortCapture();
                const latest = readWorkspaceSnapshotAllocation(db);
                const retainedDisk =
                  verifiedRetainedDisk !== undefined &&
                  verifiedRetainedDisk.disk.providerRef === state.providerRef &&
                  verifiedRetainedDisk.disk.allocationId === state.allocationId &&
                  latest?.allocationId === verifiedRetainedDisk.disk.allocationId &&
                  latest.invalidationGeneration === verifiedRetainedDisk.invalidationGeneration
                    ? verifiedRetainedDisk.disk
                    : undefined;
                if (retainedDisk === undefined)
                  logControlDiagnostic(
                    'sandbox_v1_reconnect_disk_unverified',
                    {
                      sandboxId: platform.sandboxId,
                      allocationId: state.allocationId,
                    },
                    'warn'
                  );
                await commitWorkspaceStop(platform, db, owners, retainedDisk);
              } else {
                const retries = owners.stop.reconnectRetry(state)?.retries ?? 0;
                const pause = platform.timers().providerStopLadderMs[retries];
                const delay =
                  stopped === 'retry-verification' && pause !== undefined ? pause : reconnectMs;
                owners.stop.setReconnectRetry({
                  allocationId: state.allocationId,
                  providerRef: state.providerRef,
                  connectionId: state.connectionId,
                  lastFrameAt: state.lastFrameAt,
                  retries: retries + 1,
                  nextAt: Math.min(now + delay, holdDeadlineAt),
                });
              }
            }
          } finally {
            settle();
            await platform.reschedule();
          }
        });
        return stopped === true;
      })
      .finally(settle);
  });
}

/** True when a connected allocation has been idle past its timeout with no live process. */
export function workspaceIdleDue(
  db: StopDatabase,
  owners: Pick<StopOwners, 'workspace'>,
  state: AllocationState,
  at: number
): boolean {
  return (
    state.kind === 'connected' &&
    state.lastActivityAt !== null &&
    at >= state.lastActivityAt + owners.workspace.idleTimeoutMs(state) &&
    !hasLiveSandboxProcesses(db)
  );
}

/** When a disconnected allocation's reconnect window, or its retry, ends. */
export function workspaceReconnectAt(
  platform: Platform,
  owners: Pick<StopOwners, 'stop'>,
  state: AllocationState
): number | null {
  if (state.lastFrameAt === null) return null;
  return Math.max(
    state.lastFrameAt + platform.timers().reconnectMs,
    owners.stop.reconnectRetry(state)?.nextAt ?? 0
  );
}

async function commitWorkspaceStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  retainedDisk?: WorkspaceStop['retainedDisk'],
  snapshot?: AlarmReadSnapshot
): Promise<AllocationState | undefined> {
  const at = Date.now();
  let abandoned: string[] = [];
  const commit = (): void => {
    abandoned = abandonSandboxProcesses(db);
    markWorkspaceStopped(db);
    owners.stop.setReconnectRetry(null);
    owners.stop.bumpEpochSync(at, retainedDisk);
  };
  let next: AllocationState | undefined;
  try {
    next = await (snapshot === undefined
      ? platform.dispatch({ type: 'stop-requested', at, reason: 'sandbox_stopped' }, commit)
      : platform.dispatch({ type: 'stop-requested', at, reason: 'sandbox_stopped' }, commit, {
          snapshot,
          suppressReschedule: true,
        }));
  } finally {
    invalidateSnapshotWorkspaceSpec(snapshot);
    invalidateSnapshotRoutes(snapshot);
  }
  // Only after the allocation row commit succeeded may in-flight `exec` waiters settle.
  owners.processes.settleProcesses(abandoned);
  return next;
}

async function quiesceWorkspaceLeaseStop(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  allocationId: string
): Promise<void> {
  const signalled = await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    if (state.kind !== 'connected' || state.allocationId !== allocationId) return false;
    const socket = owners.wrapper.bound(state);
    if (socket === null) return false;
    const pids = liveSandboxProcessPidsForAllocation(db, allocationId);
    for (const pid of pids) {
      owners.wrapper.send(socket, {
        type: 'sandbox.process.signal',
        requestId: crypto.randomUUID(),
        processId: pid,
        signal: 'KILL',
      });
    }
    const disk = readWorkspaceSnapshotAllocation(db);
    if (disk?.allocationId === allocationId && disk.idleConnectionId === state.connectionId)
      return pids.length > 0;
    const terminals = closeWorkspaceTerminals(owners, socket);
    const routes = liveWorkspaceRoutes(await listRoutes(db));
    for (const route of routes) {
      await owners.routes.dispatch(
        { type: 'session.abort', sessionId: route.sessionId },
        allocationId
      );
    }
    return pids.length > 0 || routes.length > 0 || terminals;
  });
  if (!signalled) return;
  // Allow the wrapper to quiesce chats and processes and report an idle heartbeat.
  // Leave the rest of the lease margin for the disk-verified stop.
  await awaitIdleHeartbeat(db, owners, allocationId);
}

/**
 * Asks a wrapper that runs sandbox v1 terminals to hang them all up. The wrapper fences capture
 * while any shell is live, so a stop that captures the disk ends them first; an idle open terminal
 * must not keep a durable sandbox running. Call it on the serial queue.
 */
function closeWorkspaceTerminals(owners: StopOwners, socket: WebSocket): boolean {
  if (!owners.wrapper.runsTerminals(socket)) return false;
  return owners.wrapper.send(socket, {
    type: 'sandbox.terminal.close_all',
    requestId: crypto.randomUUID(),
  });
}

const TERMINAL_CLOSE_TIMEOUT_MS = 15_000;

/**
 * Asks the wrapper to hang up every terminal and waits for its answer. The wrapper answers after
 * each attached client received the exit frame and the shell exited, so the provider stop can
 * follow without cutting that delivery off. Null when the wrapper cannot run terminals.
 */
function requestTerminalClose(
  owners: StopOwners,
  socket: WebSocket
): Promise<ControlPlaneControlResult> | null {
  if (!owners.wrapper.runsTerminals(socket)) return null;
  const requestId = crypto.randomUUID();
  const timeoutFailure: ControlPlaneControlResult = {
    ok: false,
    error: { code: 'unavailable', message: 'The terminals did not close', retryable: true },
  };
  const reply = owners.pending.register(
    requestId,
    socket,
    TERMINAL_CLOSE_TIMEOUT_MS,
    timeoutFailure
  );
  if (!owners.wrapper.send(socket, { type: 'sandbox.terminal.close_all', requestId })) {
    owners.pending.settle(requestId, timeoutFailure);
  }
  return reply;
}

/** Waits, bounded, for the wrapper's idle heartbeat on this allocation after a quiesce. */
async function awaitIdleHeartbeat(
  db: StopDatabase,
  owners: StopOwners,
  allocationId: string
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const state = await owners.allocation.read();
    if (state.kind !== 'connected' || state.allocationId !== allocationId) return;
    const disk = readWorkspaceSnapshotAllocation(db);
    if (
      !hasLiveSandboxProcesses(db) &&
      (!owners.provider.durable() ||
        (disk?.allocationId === allocationId && disk.idleConnectionId === state.connectionId))
    )
      return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** What the stop gate reads of the workspace record. */
type GateWorkspace = Pick<WorkspaceSpecRecord, 'workspaceId' | 'desiredState' | 'lastError'> & {
  spec: Pick<WorkspaceSpecRecord['spec'], 'directory'>;
};

/**
 * Whether a stop for `facts.reason` may release compute now, and how. In order: refuse a missing
 * or deleted workspace and a stop whose allocation moved on; resume a verified stop that was
 * never confirmed (explicit Stop only); answer an allocation already stopping; refuse an idle
 * stop that is not due; stop at once what has no disk to keep (ephemeral compute, or an
 * allocation not yet opened for writes); stop on disk proof without the wrapper (an expired
 * reconnect, or a failed preparation); otherwise capture the disk through an idle wrapper first.
 */
export function stopGate<W extends GateWorkspace>(facts: {
  reason: StopReason;
  state: AllocationState;
  workspace: W | null;
  /** The disk the last verified stop retained; read only for an unconfirmed provider stop. */
  retainedDisk: WorkspaceStop['retainedDisk'];
  /** The workspace disk record of the current allocation. */
  disk:
    | (Pick<WorkspaceSnapshotAllocation, 'allocationId' | 'prepared'> & {
        owner: Pick<WorkspaceSnapshotIdentity, 'workspaceId' | 'directory'>;
      })
    | undefined;
  now: number;
  reconnectMs: number;
  /** An idle stop is due; false for every other reason. */
  idleDue: boolean;
  /** The provider keeps the workspace disk across a stop. */
  durable: boolean;
  /** The provider can stop a retained disk it verified. */
  stopsVerified: boolean;
  pendingRequests: number;
  uploads: number;
  liveProcesses: number;
}):
  | { kind: 'refused' | 'stopped' | 'commit' }
  | { kind: 'resume'; disk: NonNullable<WorkspaceStop['retainedDisk']> }
  | { kind: 'verify' | 'capture'; workspace: W } {
  const { reason, state, workspace, disk } = facts;
  const idle = reason.kind === 'idle';
  if (
    !workspace ||
    workspace.desiredState === 'deleted' ||
    (reason.kind === 'reconnect' && !sameDisconnection(state, reason.expired)) ||
    (reason.kind === 'lease' && state.allocationId !== reason.allocationId)
  )
    return { kind: 'refused' };
  if (state.unconfirmedProviderRef !== null) {
    if (idle || reason.kind === 'reconnect' || !facts.stopsVerified) return { kind: 'refused' };
    const retained = facts.retainedDisk;
    if (
      state.kind !== 'stopped' ||
      retained?.providerRef !== state.unconfirmedProviderRef ||
      disk?.allocationId !== retained.allocationId ||
      disk.owner.workspaceId !== workspace.workspaceId ||
      disk.owner.directory !== workspace.spec.directory
    )
      return { kind: 'refused' };
    return { kind: 'resume', disk: retained };
  }
  if (state.kind === 'stopped' || state.kind === 'stopping') return { kind: 'stopped' };
  if (idle && !facts.idleDue) return { kind: 'refused' };
  if (!facts.durable) return { kind: 'commit' };
  // Before a wrapper connects, a new allocation has not been opened for writes.
  if (
    (state.kind === 'creating' || state.kind === 'starting') &&
    workspace.desiredState === 'preparing' &&
    state.providerRef === null &&
    facts.pendingRequests === 0 &&
    disk?.prepared !== true
  )
    return { kind: 'commit' };
  if (
    state.providerRef !== null &&
    !idle &&
    ((state.kind === 'disconnected' &&
      (state.lastFrameAt === null || facts.now >= state.lastFrameAt + facts.reconnectMs)) ||
      (state.kind === 'connected' &&
        workspace.desiredState === 'stopped' &&
        workspace.lastError !== null &&
        facts.pendingRequests === 0 &&
        facts.uploads === 0))
  )
    return { kind: 'verify', workspace };
  if (
    state.kind !== 'connected' ||
    state.providerRef === null ||
    facts.liveProcesses > 0 ||
    facts.pendingRequests > 0 ||
    facts.uploads > 0 ||
    workspace.desiredState !== 'ready'
  )
    return { kind: 'refused' };
  return { kind: 'capture', workspace };
}

/** The stop fence covers capture, its confirmation and the stopping transition. */
async function captureAndStopWorkspace(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  reason: StopReason,
  onVerifiedDisk?: (disk: VerifiedRetainedDisk) => void
): Promise<boolean | 'retry-verification'> {
  const idle = reason.kind === 'idle';
  if (reason.kind === 'lease')
    await quiesceWorkspaceLeaseStop(platform, db, owners, reason.allocationId);
  const admission = await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    const workspace = readWorkspaceSpec(db);
    const freshOnly = workspace?.spec.repositoryPolicy === 'isolated-read-only';
    const retainedDisk =
      freshOnly || state.unconfirmedProviderRef === null
        ? undefined
        : (await owners.stop.read()).retainedDisk;
    const now = Date.now();
    const decision = stopGate({
      reason,
      state,
      workspace,
      retainedDisk,
      disk: freshOnly ? undefined : readWorkspaceSnapshotAllocation(db),
      now,
      reconnectMs: platform.timers().reconnectMs,
      idleDue: idle && workspaceIdleDue(db, owners, state, now),
      durable: !freshOnly && owners.provider.durable(),
      stopsVerified:
        !freshOnly && owners.provider.adapter().retainedWorkspace?.stopVerified !== undefined,
      pendingRequests: owners.pending.requests(),
      uploads: owners.pending.uploads(),
      liveProcesses: countLiveSandboxProcesses(db),
    });
    switch (decision.kind) {
      case 'resume': {
        const at = Date.now();
        // A late result from the old stop ladder must not settle this retry.
        await platform.dispatch({ type: 'resume-verified-stop', at, ...decision.disk }, () => {
          owners.stop.bumpEpochSync(at);
        });
        return { kind: 'stopped' as const };
      }
      case 'commit': {
        const socket = owners.wrapper.bound(state);
        const close = socket === null ? null : requestTerminalClose(owners, socket);
        if (close === null) {
          await commitWorkspaceStop(platform, db, owners);
          return { kind: 'stopped' as const };
        }
        return { kind: 'commit' as const, state, close };
      }
      case 'capture':
        owners.snapshots.abortCapture();
        return { kind: 'capture' as const, state, workspace: decision.workspace };
      case 'verify':
        return { kind: 'verify' as const, state, workspace: decision.workspace };
      default:
        return decision.kind === 'stopped'
          ? { kind: 'stopped' as const }
          : { kind: 'refused' as const };
    }
  });
  if (admission.kind === 'verify')
    return stopWithExistingWorkspaceDisk(
      platform,
      db,
      owners,
      admission.state,
      admission.workspace,
      onVerifiedDisk
    );
  if (admission.kind === 'commit') {
    await admission.close;
    return platform.enqueue(async () => {
      const workspace = readWorkspaceSpec(db);
      const current = await owners.allocation.read();
      if (
        workspace === null ||
        !workspaceMutable(db) ||
        current.allocationId !== admission.state.allocationId ||
        current.connectionId !== admission.state.connectionId
      )
        return false;
      await commitWorkspaceStop(platform, db, owners);
      return true;
    });
  }
  if (admission.kind !== 'capture') return admission.kind === 'stopped';
  const { state: expected, workspace } = admission;
  // Open terminals fence capture. Ending them is part of the stop the gate just admitted.
  const terminalsClosing = await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    const socket = owners.wrapper.bound(state);
    const disk = readWorkspaceSnapshotAllocation(db);
    if (
      socket === null ||
      state.allocationId !== expected.allocationId ||
      (disk?.allocationId === state.allocationId && disk.idleConnectionId === state.connectionId)
    )
      return false;
    return closeWorkspaceTerminals(owners, socket);
  });
  if (terminalsClosing && expected.allocationId !== null)
    await awaitIdleHeartbeat(db, owners, expected.allocationId);
  const current = async () => {
    const state = await owners.allocation.read();
    const socket = owners.wrapper.bound(state);
    const disk = readWorkspaceSnapshotAllocation(db);
    return {
      state,
      routes: await listRoutes(db),
      capable:
        socket !== null &&
        state.allocationId === expected.allocationId &&
        state.connectionId === expected.connectionId &&
        workspaceMutable(db) &&
        disk?.allocationId === state.allocationId &&
        disk.prepared === true &&
        disk.owner.workspaceId === workspace.workspaceId &&
        disk.idleConnectionId === state.connectionId &&
        !hasLiveSandboxProcesses(db) &&
        owners.pending.requests() === 0 &&
        owners.pending.uploads() === 0 &&
        (!idle || workspaceIdleDue(db, owners, state, Date.now())) &&
        owners.wrapper.capturesWorkspace(socket),
    };
  };
  const provider = owners.provider.adapter().workspaceSnapshots;
  if (provider?.capture !== undefined) {
    let captureSignal: AbortSignal | undefined;
    try {
      return (
        (await captureIdleWorkspaceSnapshot({
          db,
          sandboxId: platform.sandboxId,
          provider,
          idleMs: 0,
          stopCapture: true,
          allowNoRoutes: true,
          timeoutMs: () => stopCaptureTimeoutMs(platform, owners, reason),
          activate: () => {
            captureSignal = owners.snapshots.beginCapture();
            return captureSignal;
          },
          enqueue: operation => platform.enqueue(operation),
          eligible: route => workspaceSnapshotRouteEligible(platform, db, owners, route),
          stored: async () => {
            await commitWorkspaceStop(platform, db, owners);
          },
          read: current,
        })) === 'stored'
      );
    } finally {
      if (captureSignal !== undefined) owners.snapshots.endCapture(captureSignal);
    }
  }
  // EC2 stops the instance with its attached disk. Verify the exact retained
  // root and recheck the wrapper's idle fence before allowing that stop.
  const retainedWorkspace = owners.provider.adapter().retainedWorkspace;
  if (
    retainedWorkspace?.verifyCurrentDisk === undefined ||
    retainedWorkspace.stopVerified === undefined ||
    expected.providerRef === null
  )
    return false;
  const before = await platform.enqueue(current);
  const disk = readWorkspaceSnapshotAllocation(db);
  if (!before.capable || disk === undefined) return false;
  const ref = expected.providerRef;
  if ((await verifyRetainedWorkspaceDisk(platform, owners, ref)) !== true) return false;
  return platform.enqueue(async () => {
    const after = await current();
    const latest = readWorkspaceSnapshotAllocation(db);
    if (
      !after.capable ||
      after.state.lastActivityAt !== before.state.lastActivityAt ||
      disk.invalidationGeneration !== latest?.invalidationGeneration ||
      latest.allocationId !== disk.allocationId
    )
      return false;
    const retainedDisk = { providerRef: ref, allocationId: disk.allocationId };
    onVerifiedDisk?.({ disk: retainedDisk, invalidationGeneration: disk.invalidationGeneration });
    await commitWorkspaceStop(platform, db, owners, retainedDisk);
    return true;
  });
}

/** The client-side deadline for a stop-time capture, clamped to a forced-stop window. */
function stopCaptureTimeoutMs(platform: Platform, owners: StopOwners, reason: StopReason): number {
  const configured =
    platform.timers().snapshotCaptureMs ?? CONTROL_PLANE_TIMERS.sandbox.snapshotCaptureMs;
  if (reason.kind !== 'lease') return configured;
  const deadlines: number[] = [];
  const lease = owners.stop.lease();
  const factory = owners.stop.factory();
  if (lease?.allocationId === reason.allocationId && lease.forceAt !== null)
    deadlines.push(lease.forceAt);
  if (factory?.allocationId === reason.allocationId && factory.forceAt !== null)
    deadlines.push(factory.forceAt);
  if (deadlines.length === 0) return configured;
  return Math.min(configured, Math.min(...deadlines) - Date.now());
}

function sameDisconnection(state: AllocationState, expected: AllocationState): boolean {
  return (
    state.kind === 'disconnected' &&
    state.allocationId === expected.allocationId &&
    state.providerRef === expected.providerRef &&
    state.connectionId === expected.connectionId &&
    state.lastFrameAt === expected.lastFrameAt
  );
}

async function verifyRetainedWorkspaceDisk(
  platform: Platform,
  owners: StopOwners,
  ref: string
): Promise<boolean | 'retry-verification'> {
  const retained = owners.provider.adapter().retainedWorkspace;
  if (!retained?.verifyCurrentDisk || !retained.stopVerified) return false;
  let timedOut = false;
  try {
    return await withTimeout(
      retained.verifyCurrentDisk(ref),
      platform.timers().providerStopAttemptMs,
      'Workspace disk verification timed out',
      () => {
        timedOut = true;
      }
    );
  } catch (error) {
    if (
      timedOut ||
      (error instanceof AwsRequestError &&
        (error.status === 0 ||
          error.status === 408 ||
          error.status === 429 ||
          error.status >= 500 ||
          error.code === 'RequestLimitExceeded' ||
          error.code === 'Throttling'))
    )
      return 'retry-verification';
    throw error;
  }
}

/** Recovery without a ready wrapper needs provider or previously captured disk proof. */
async function stopWithExistingWorkspaceDisk(
  platform: Platform,
  db: StopDatabase,
  owners: StopOwners,
  expected: AllocationState,
  workspace: WorkspaceSpecRecord,
  onVerifiedDisk?: (disk: VerifiedRetainedDisk) => void
): Promise<boolean | 'retry-verification'> {
  const ref = expected.providerRef;
  const disk = readWorkspaceSnapshotAllocation(db);
  if (
    ref === null ||
    disk?.allocationId !== expected.allocationId ||
    disk.owner.workspaceId !== workspace.workspaceId ||
    disk.owner.directory !== workspace.spec.directory
  )
    return false;
  const retained = owners.provider.adapter().retainedWorkspace !== undefined;
  if (retained) {
    const verified = await verifyRetainedWorkspaceDisk(platform, owners, ref);
    if (verified !== true) return verified;
  }
  const retainedDisk = retained ? { providerRef: ref, allocationId: disk.allocationId } : undefined;

  return platform.enqueue(async () => {
    const state = await owners.allocation.read();
    const current = readWorkspaceSpec(db);
    const latest = readWorkspaceSnapshotAllocation(db);
    if (
      state.kind !== expected.kind ||
      state.allocationId !== expected.allocationId ||
      state.providerRef !== ref ||
      state.connectionId !== expected.connectionId ||
      state.lastActivityAt !== expected.lastActivityAt ||
      (expected.kind === 'disconnected' && state.lastFrameAt !== expected.lastFrameAt) ||
      current?.workspaceId !== workspace.workspaceId ||
      current.desiredState !== workspace.desiredState ||
      current.allocationGeneration !== workspace.allocationGeneration ||
      latest?.invalidationGeneration !== disk.invalidationGeneration ||
      latest.allocationId !== disk.allocationId
    )
      return false;

    if (!retained) {
      const snapshot = readWorkspaceSnapshot(db, workspace.workspaceId);
      if (
        latest.captureId === undefined ||
        snapshot?.captureId !== latest.captureId ||
        snapshot.sourceAllocationId !== state.allocationId ||
        snapshot.provider !== owners.provider.adapter().workspaceSnapshots?.provider ||
        snapshot.runtimeIdentity !== latest.runtimeIdentity ||
        snapshot.capturedAt <= latest.lastMutationAt ||
        snapshot.capturedAt < Date.now() - WORKSPACE_SNAPSHOT_TTL_MS ||
        !sameWorkspaceSnapshotIdentity(snapshot, latest.owner)
      )
        return false;
    }
    if (retainedDisk !== undefined)
      onVerifiedDisk?.({ disk: retainedDisk, invalidationGeneration: disk.invalidationGeneration });
    await commitWorkspaceStop(platform, db, owners, retainedDisk);
    return true;
  });
}
