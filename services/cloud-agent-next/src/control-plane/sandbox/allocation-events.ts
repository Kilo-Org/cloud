import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  factoryAllocationNeedsStop,
  factoryProviderCallUnsettled,
  recordFactoryAllocationStop,
} from './factory-allocation-evidence.js';
import type { ControlPlaneFailureReason } from '../../shared/control-plane-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import {
  reduceAllocation,
  CREATE_ATTEMPT_LIMIT,
  FACTORY_CREATE_RETRY,
  type AllocationEffect,
  type AllocationEvent,
  type AllocationState,
} from './allocation.js';
import { readAllocationState, upsertAllocationState } from './allocation-store.js';
import { runCreate, type LaunchOwners } from './launch.js';
import { revokeStaleWorkspaceScmGrant, type WorkspaceScm } from './workspace-scm.js';
import type { AllocationCommit, DispatchOptions, Platform } from './platform.js';
import {
  renewProviderLease,
  runProviderStop,
  type ProviderLeaseOwners,
  type ProviderRuntimeOwners,
} from './provider-runtime.js';
import { dispatchProviderPin } from './provider-pin.js';
import { listRoutes, pendingRouteDeadlineAt } from './routes.js';
import { resetRuntimeContract } from './runtime-contract.js';
import { resetRuntimeIdentity } from './runtime-identity.js';
import { markRuntimeProxyOriginAllocation } from './runtime-proxy-origin-gate.js';
import {
  recheckWorkspaceLease,
  renewWorkspaceLease,
  workspaceTick,
  type LeaseOwners,
} from './workspace-lease.js';
import {
  readWorkspaceSnapshotRaw,
  snapshotOwner,
  workspaceSnapshotRestoreSkip,
  workspaceSnapshotRouteEligible,
} from './workspace-snapshot.js';
import {
  isSandboxV1Workspace,
  markWorkspacePrepareFailed,
  markWorkspaceStopped,
  readWorkspaceSpec,
  requiresExactWorkspaceStop,
  requiresSandboxV1,
  workspacePrepareDeadlineAt,
} from './workspace-spec.js';
import { startWorkspaceStop, workspaceIdleDue, workspaceReconnectAt } from './workspace-stop.js';
import { scheduleRetainedWorkspaceRelease } from './workspace-teardown.js';
import { dropWorkspaceScmGrant } from './workspace-scm.js';
import { closeWrapperConnection, type WrapperLink } from './wrapper-link.js';

type AllocationDatabase = ReturnType<typeof drizzle>;
type CreateFailure = Extract<AllocationEvent, { type: 'create-failed' }>;

/**
 * The allocation row: its read and each write, by what the write is for. A write that moves the row
 * to another allocation resets that allocation's runtime records in the same transaction, and a
 * write a status viewer sees is passed to `changed`.
 */
export function createAllocation(
  db: AllocationDatabase,
  kv: DurableObjectStorage['kv'],
  changed: (state: AllocationState) => void
) {
  const read = () => readAllocationState(db);
  const write = (
    state: AllocationState,
    previous?: AllocationState,
    commit?: AllocationCommit
  ): void => {
    db.transaction(tx => {
      upsertAllocationState(tx, state);
      if (previous !== undefined && previous.allocationId !== state.allocationId) {
        resetRuntimeContract(kv, state.allocationId);
        resetRuntimeIdentity(kv);
        markRuntimeProxyOriginAllocation(kv, state.allocationId);
      }
      const result: unknown = commit?.();
      if (result !== undefined && result !== null) {
        const then =
          typeof result === 'object' || typeof result === 'function'
            ? (result as { then?: unknown }).then
            : undefined;
        if (typeof then === 'function') {
          // Consume a rejected async callback's result so the synchronous guard fails cleanly
          // without leaving an unhandled rejection behind.
          void Promise.resolve(result).catch(() => {});
          throw new Error('Allocation commit hook must be synchronous');
        }
      }
    });
    if (
      previous?.kind === state.kind &&
      previous.lastActivityAt === state.lastActivityAt &&
      previous.unconfirmedProviderRef === state.unconfirmedProviderRef
    )
      return;
    changed(state);
  };
  return {
    read,
    /**
     * Stores the event reducer's next state; only the allocation event loop calls it.
     * `commit` runs synchronously inside the same transaction.
     */
    commit: async (
      state: AllocationState,
      previous: AllocationState,
      commit?: AllocationCommit
    ): Promise<void> => write(state, previous, commit),
    /** Stores an adopted allocation as it is, without the event reducer. */
    adopt: async (state: AllocationState): Promise<void> => write(state),
    /**
     * Moves the idle clock of a connected allocation to `at` and returns what it stored; an
     * allocation that is not connected has no idle clock and is left as it is.
     */
    async touch(at: number): Promise<AllocationState | null> {
      const state = await read();
      if (state.kind !== 'connected') return null;
      const next: AllocationState = { ...state, lastActivityAt: at };
      write(next, state);
      return next;
    },
  };
}

/** The allocation's owner: the row's read and its named writes. */
export type Allocation = ReturnType<typeof createAllocation>;

/** The owners a renewal of the allocation's provider lease asks. */
type AllocationLeaseOwners = LeaseOwners & ProviderLeaseOwners;

/** The owners a workspace activity touch asks, with the lease renewal it may start. */
export type WorkspaceTouchOwners = AllocationLeaseOwners & {
  allocation: Pick<Allocation, 'touch'>;
  provider: { kind(): AgentSandboxProvider };
};

/** The owners the allocation event loop asks. Each answer is read when it is used. */
export type AllocationEventOwners = LaunchOwners &
  AllocationLeaseOwners &
  ProviderRuntimeOwners & {
    allocation: Pick<Allocation, 'read' | 'commit'>;
    workspaceScm: Pick<WorkspaceScm, 'issueForConnected'>;
    wrapper: WrapperLink;
    pending: { disconnect(socket: WebSocket): void };
    routes: {
      /** Fails every preparing route with one reason; call it on the serial queue. */
      failPreparing(reason: ControlPlaneFailureReason, stage: string): Promise<void>;
      /** What a transition does to the routes; call it on the serial queue. */
      applyEffects(
        previous: AllocationState,
        next: AllocationState,
        event: AllocationEvent,
        stopReason: ControlPlaneFailureReason | undefined,
        platform?: Platform
      ): Promise<void>;
    };
  };

/**
 * Applies an event to the allocation: the v1 workspace's tick decision, the reducer, the write,
 * then what the transition does to the alarm and the routes, and the effects it asks for. Call it
 * on the serial queue. `commit` runs synchronously inside the allocation-row transaction only when
 * this event writes a new state; an event that leaves the allocation unchanged returns `previous`
 * without invoking it.
 */
export async function applyAllocationEvent(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AllocationDatabase,
  owners: AllocationEventOwners,
  event: AllocationEvent,
  commit?: AllocationCommit,
  options?: DispatchOptions
): Promise<AllocationState> {
  const previous = await owners.allocation.read();
  const workspaceSpecReader = options?.workspaceSpec;
  const workspaceSpec = workspaceSpecReader ? workspaceSpecReader.read() : readWorkspaceSpec(db);
  const workspaceV1 = workspaceSpec?.contract === 'sandbox_v1';
  const workspaceMutableNow = workspaceSpec?.desiredState !== 'deleted';
  let pendingDeadline: number | null | undefined;
  const readPendingRouteDeadline = async (): Promise<number | null> => {
    if (pendingDeadline === undefined) pendingDeadline = await pendingRouteDeadlineAt(db);
    return pendingDeadline;
  };
  const invalidateWorkspaceSpec = (): void => workspaceSpecReader?.invalidate();
  const requireStopConfirmation = requiresExactWorkspaceStop(workspaceSpec);
  const timers = { ...platform.timers(), requireStopConfirmation };
  const factoryStop =
    workspaceSpec?.spec.factoryGrantId === undefined ? undefined : owners.stop.factory();
  const explicitFreshStop =
    workspaceSpec?.spec.repositoryPolicy === 'isolated-read-only' &&
    workspaceSpec.desiredState === 'stopped';
  const factoryPrepareDeadline =
    requireStopConfirmation && owners.prepare.dispatching(workspaceSpec.prepareAttempt)
      ? workspacePrepareDeadlineAt(workspaceSpec)
      : null;
  let factoryRetryToDispatch: CreateFailure | undefined;
  if (
    event.type === 'tick' &&
    factoryPrepareDeadline !== null &&
    factoryPrepareDeadline > event.at
  ) {
    event = { ...event, retryAllowed: true };
  }
  if (
    event.type === 'tick' &&
    requireStopConfirmation &&
    previous.kind === 'creating' &&
    previous.createDeadlineAt !== null &&
    event.at >= previous.createDeadlineAt
  ) {
    const retry = storage.kv.get<CreateFailure>(FACTORY_CREATE_RETRY);
    if (retry?.nextAllocationId === previous.allocationId) {
      factoryRetryToDispatch = retry;
      const deadline = Math.max(
        factoryPrepareDeadline ?? 0,
        (await readPendingRouteDeadline()) ?? 0
      );
      const hasDemand = deadline > event.at;
      if (
        hasDemand &&
        event.at >= (retry.retryDeadlineAt ?? Infinity) &&
        previous.allocationId !== null
      ) {
        event = {
          type: 'create-failed',
          at: event.at,
          allocationId: previous.allocationId,
          nextAllocationId: retry.nextAllocationId,
          retryAllowed: true,
          retryBudgetExpired: true,
        };
      } else {
        event = { ...event, retryAllowed: hasDemand };
      }
    }
  }
  if (
    requireStopConfirmation &&
    event.type === 'stop-result' &&
    event.confirmed &&
    !event.providerFenced &&
    event.allocationId !== null &&
    factoryProviderCallUnsettled(storage.kv, event.allocationId)
  ) {
    event = { ...event, confirmed: false };
  }
  if (isSandboxV1Workspace(workspaceSpec)) {
    if (factoryStop?.grantDenied && event.type === 'ensure') return previous;
    if (
      factoryStop?.forceAt != null &&
      (event.type === 'ensure' ||
        (previous.allocationId === factoryStop.allocationId &&
          previous.kind === 'creating' &&
          (event.type === 'create-failed' || event.type === 'tick')))
    )
      return previous;
    if (
      !workspaceMutableNow &&
      (event.type === 'ensure' ||
        (previous.kind === 'creating' && (event.type === 'tick' || event.type === 'create-failed')))
    )
      return previous;
    if (event.type === 'ensure' && previous.unconfirmedProviderRef !== null) return previous;
    timers.idleMs = owners.workspace.idleTimeoutMs(previous);
    if (event.type === 'tick' && workspaceMutableNow) {
      const tick = workspaceTick({
        state: previous,
        at: event.at,
        now: Date.now(),
        durable: owners.provider.durable(),
        reconnectAt: workspaceReconnectAt(platform, owners, previous),
        checkAt: owners.lease.nextCheckAt(),
        stopping: owners.stop.inFlight(),
        forcedStop:
          (owners.stop.lease()?.forceAt ?? null) !== null ||
          (owners.stop.factory()?.forceAt ?? null) !== null,
        idleDue: workspaceIdleDue(db, owners, previous, event.at),
      });
      if (tick.kind === 'hold') {
        if (tick.scheduleCheckAt !== undefined) owners.lease.scheduleCheck(tick.scheduleCheckAt);
        if (tick.recheckLease)
          platform.waitUntil(recheckWorkspaceLease(platform, db, owners, previous));
        if (tick.reconnectStop)
          platform.waitUntil(
            startWorkspaceStop(platform, db, owners, {
              kind: 'reconnect',
              expired: previous,
            })
          );
        return previous;
      }
      if (tick.kind === 'connected') {
        if (tick.scheduleCheckAt !== undefined) owners.lease.scheduleCheck(tick.scheduleCheckAt);
        if (tick.recheckLease)
          platform.waitUntil(recheckWorkspaceLease(platform, db, owners, previous));
        if (tick.idleStop)
          platform.waitUntil(startWorkspaceStop(platform, db, owners, { kind: 'idle' }));
        // Keep heartbeat liveness checks. The workspace owns idle release.
        timers.idleMs = Infinity;
      }
    }
  }
  if (
    requireStopConfirmation &&
    previous.kind === 'creating' &&
    previous.allocationId !== null &&
    factoryAllocationNeedsStop(storage.kv, previous.allocationId)
  ) {
    if (
      event.type === 'tick' &&
      previous.createDeadlineAt !== null &&
      event.at >= previous.createDeadlineAt
    ) {
      event = {
        type: 'create-failed',
        at: event.at,
        allocationId: previous.allocationId,
        nextAllocationId: event.nextAllocationId,
        retryAllowed: event.retryAllowed,
        retryDeadlineAt: Math.max(
          factoryPrepareDeadline ?? 0,
          (await readPendingRouteDeadline()) ?? 0
        ),
      };
    }
    if (event.type === 'create-failed' && event.allocationId === previous.allocationId) {
      const { retryDeadlineAt, at } = event;
      const retryBudgetExpired =
        event.retryBudgetExpired || (retryDeadlineAt !== undefined && retryDeadlineAt <= at);
      event = {
        ...event,
        ...(retryBudgetExpired && { retryBudgetExpired: true }),
        fenceBeforeRetry: true,
      };
      if (
        event.retryAllowed &&
        !retryBudgetExpired &&
        (event.transientStorage || previous.createAttempt < CREATE_ATTEMPT_LIMIT)
      ) {
        storage.kv.put(FACTORY_CREATE_RETRY, event);
      } else {
        storage.kv.delete(FACTORY_CREATE_RETRY);
      }
    }
  }
  const confirmedFactoryStop =
    requireStopConfirmation &&
    event.type === 'stop-result' &&
    event.confirmed &&
    previous.kind === 'stopping' &&
    previous.allocationId !== null &&
    previous.allocationId === event.allocationId &&
    previous.stopAttempt === event.stopAttempt &&
    !previous.stopPending;
  let cancelFactoryRetry = false;
  if (confirmedFactoryStop && event.type === 'stop-result' && previous.allocationId !== null) {
    const retry = storage.kv.get<CreateFailure>(FACTORY_CREATE_RETRY);
    cancelFactoryRetry =
      (retry?.allocationId === event.allocationId ||
        retry?.nextAllocationId === event.allocationId) &&
      (explicitFreshStop ||
        (factoryStop?.allocationId === event.allocationId &&
          factoryStop.forceAt !== null &&
          workspaceMutableNow));
    if (
      retry?.allocationId === event.allocationId &&
      factoryStop?.forceAt == null &&
      !factoryStop?.grantDenied &&
      !explicitFreshStop &&
      workspaceMutableNow
    ) {
      const demandUntil = Math.max(
        factoryPrepareDeadline ?? 0,
        (await readPendingRouteDeadline()) ?? 0
      );
      const retryDeadlineAt = Math.min(demandUntil, retry.retryDeadlineAt ?? Infinity);
      event = {
        ...event,
        retryCreate: { ...retry, at: event.at, retryAllowed: true, retryDeadlineAt },
      };
    }
  }
  if (
    (owners.provider.adapter().environmentSnapshots !== undefined ||
      (workspaceV1 && owners.provider.adapter().workspaceSnapshots !== undefined)) &&
    (event.type === 'ensure' || event.type === 'tick')
  ) {
    const routes = await listRoutes(db);
    const owner = snapshotOwner(db, platform.sandboxId, routes, workspaceSpec);
    const specOwned = isSandboxV1Workspace(workspaceSpec);
    const skip =
      owner === null || specOwned
        ? 'missing_descriptor'
        : workspaceSnapshotRestoreSkip(db, owner, routes, route =>
            workspaceSnapshotRouteEligible(platform, db, owners, route, workspaceSpec)
          );
    const workspaceTail =
      owner !== null &&
      (skip === undefined ||
        (skip === 'missing_descriptor' &&
          readWorkspaceSnapshotRaw(db, owner.workspaceId) !== undefined));
    const environmentRequired = specOwned
      ? (workspaceSpec?.spec.environmentSetupCommandCount ?? 0) > 0
      : routes.some(
          route => route.state === 'preparing' && (route.spec.environmentSetupCommandCount ?? 0) > 0
        );
    if (workspaceTail || environmentRequired) {
      timers.providerCreateMs = DEADLINE_MS.repositoryStartup;
    }
  }
  const { state, effects, stopReason, routeFailure } = reduceAllocation(previous, event, timers);
  if (workspaceV1 && previous.kind === 'stopped' && state.kind === 'creating')
    owners.lease.scheduleFirstCheck(event.at);
  if (state.kind !== 'connected' || state.connectionId !== previous.connectionId)
    owners.snapshots.abortCapture();
  const pinned = owners.provider.pin();
  if (
    state.kind === 'creating' &&
    state.allocationId !== null &&
    state.allocationId !== previous.allocationId &&
    pinned !== null &&
    dispatchProviderPin(pinned, state.allocationId) !== pinned
  ) {
    // Some providers retain stopped names. Pin a unique physical name before create,
    // so retries and reconstruction address this allocation's exact resource.
    await owners.provider.bind(dispatchProviderPin(pinned, state.allocationId));
  }
  const recordedStop =
    confirmedFactoryStop &&
    event.type === 'stop-result' &&
    previous.allocationId !== null &&
    recordFactoryAllocationStop(storage.kv, previous.allocationId, event.providerFenced);
  if (commit === undefined) await owners.allocation.commit(state, previous);
  else await owners.allocation.commit(state, previous, commit);
  if (state !== previous || commit !== undefined || routeFailure !== undefined)
    invalidateWorkspaceSpec();
  if (cancelFactoryRetry) {
    markWorkspaceStopped(db);
    invalidateWorkspaceSpec();
    dropWorkspaceScmGrant(platform, db, 'prepare_failed');
    await owners.routes.failPreparing('sandbox_stopped', 'explicit_stop');
  }
  if (requireStopConfirmation && previous.allocationId !== null && recordedStop) {
    logControlDiagnostic('factory_allocation_stopped', {
      workspaceId: workspaceSpec.workspaceId,
      allocationId: previous.allocationId,
    });
  }
  if (
    event.type === 'stop-result' &&
    previous.kind === 'stopping' &&
    state.allocationId !== previous.allocationId &&
    requireStopConfirmation
  ) {
    if (state.kind === 'creating' && event.retryCreate)
      storage.kv.put(FACTORY_CREATE_RETRY, event.retryCreate);
    else storage.kv.delete(FACTORY_CREATE_RETRY);
  }
  if (factoryRetryToDispatch && state.allocationId !== previous.allocationId) {
    if (state.kind === 'creating' && state.allocationId !== null) {
      storage.kv.put(FACTORY_CREATE_RETRY, {
        ...factoryRetryToDispatch,
        nextAllocationId: state.allocationId,
      });
    } else {
      storage.kv.delete(FACTORY_CREATE_RETRY);
    }
  }
  if (
    factoryStop?.allocationId === previous.allocationId &&
    factoryStop.forceAt !== null &&
    state.kind === 'stopped' &&
    state.unconfirmedProviderRef === null
  )
    owners.stop.setFactory({ ...factoryStop, forceAt: null });
  const leaseStop = isSandboxV1Workspace(workspaceSpec) ? owners.stop.lease() : undefined;
  if (
    leaseStop &&
    (state.kind === 'stopped' ||
      (state.allocationId !== null && state.allocationId !== leaseStop.allocationId))
  )
    owners.stop.setLease(null);
  // Every stop and every new allocation ends the repository access issued to the old one.
  revokeStaleWorkspaceScmGrant(platform, db, state);
  // Before chats bind again: an allocation that connects to a ready workspace gets its own grant.
  if (event.type === 'hello-accepted') await owners.workspaceScm.issueForConnected(state);
  // A confirmed stop leaves the provider's disk retained. Schedule its release
  // now: every stop path ends here, so this is the one place that observes it.
  // The release is cleanup, so a failure here must not fail the transition.
  if (state.kind === 'stopped') {
    await scheduleRetainedWorkspaceRelease(platform, db, owners, state).catch(error => {
      logControlDiagnostic(
        'retained_workspace_release_schedule_failed',
        {
          sandboxId: platform.sandboxId,
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        'warn'
      );
    });
  }
  if (
    previous.kind !== state.kind ||
    previous.stopAttempt !== state.stopAttempt ||
    (previous.unconfirmedProviderRef === null) !== (state.unconfirmedProviderRef === null)
  ) {
    logControlDiagnostic('allocation_transition', {
      allocationName: owners.provider.allocationName(),
      event: event.type,
      origin: event.type === 'socket-closed' ? event.origin : undefined,
      from: previous.kind,
      to: state.kind,
      fromAllocationId: previous.allocationId,
      toAllocationId: state.allocationId,
      stopAttempt: state.stopAttempt,
      stopReason: stopReason ?? 'none',
      routeFailure: routeFailure ?? 'none',
      unconfirmedProviderRef: state.unconfirmedProviderRef !== null,
    });
  }
  if (options?.deferReschedule) options.onDeferredReschedule?.(state);
  else await platform.reschedule(state);
  // Fail the routes before the stopped sweep: a failed route has no attempt
  // time left, so nothing else retries a create that just spent its budget.
  if (routeFailure !== undefined) {
    if (
      requireStopConfirmation &&
      routeFailure === 'sandbox_create_failed' &&
      workspaceSpec.desiredState === 'preparing'
    ) {
      if (markWorkspacePrepareFailed(db, { error: routeFailure }) !== null) {
        dropWorkspaceScmGrant(platform, db, 'prepare_failed');
        invalidateWorkspaceSpec();
      }
    }
    if (event.type === 'create-failed' && event.launchFailure !== undefined) {
      logControlDiagnostic(
        'native_startup_exhausted',
        {
          sandboxId: platform.sandboxId,
          allocationId: event.allocationId,
          attempt: previous.createAttempt,
          reason: event.launchFailure,
        },
        'error'
      );
    }
    if (event.type === 'startup-failed') {
      logControlDiagnostic(
        'runtime_startup_exhausted',
        {
          sandboxId: platform.sandboxId,
          allocationId: event.allocationId,
          code: event.code,
          attempts: (previous.startupFailureRetry?.attempts ?? 0) + 1,
        },
        'warn'
      );
    }
    await owners.routes.failPreparing(
      routeFailure,
      event.type === 'provider-failed'
        ? 'provider_failed'
        : event.type === 'startup-failed'
          ? 'runtime_startup_failed'
          : 'create_exhausted'
    );
  }
  const deferredOnReschedule = options?.onDeferredReschedule;
  const deferredWorkspaceSpec = options?.workspaceSpec;
  const deferredPlatform: Platform | undefined =
    options?.deferReschedule === true
      ? {
          ...platform,
          reschedule: async (deferredState?: AllocationState) => {
            deferredOnReschedule?.(deferredState ?? (await owners.allocation.read()));
          },
          dispatch: (nestedEvent, commit, nestedOptions) =>
            platform.dispatch(nestedEvent, commit, {
              ...nestedOptions,
              deferReschedule: true,
              workspaceSpec: nestedOptions?.workspaceSpec ?? deferredWorkspaceSpec,
              onDeferredReschedule: nestedState => {
                deferredOnReschedule?.(nestedState);
                nestedOptions?.onDeferredReschedule?.(nestedState);
              },
            }),
        }
      : undefined;
  await owners.routes.applyEffects(previous, state, event, stopReason, deferredPlatform);
  for (const effect of effects) {
    await runAllocationEffect(platform, storage, db, owners, effect, state);
  }
  return state;
}

async function runAllocationEffect(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AllocationDatabase,
  owners: AllocationEventOwners,
  effect: AllocationEffect,
  state: AllocationState
): Promise<void> {
  switch (effect.type) {
    case 'create':
      if (owners.launch.busy()) return;
      // The provider call runs off the serialized queue; its result
      // re-enters through dispatch fenced on allocationId.
      platform.waitUntil(runCreate(platform, storage, db, owners, effect.allocationId));
      return;
    case 'stop':
      platform.waitUntil(
        runProviderStop(platform, storage, db, owners, state.allocationId, effect.stopAttempt)
      );
      return;
    case 'lease':
      platform.waitUntil(renewAllocationLease(platform, db, owners));
      return;
    case 'close-socket':
      await closeWrapperConnection(platform, owners, state);
      return;
  }
}

/** Renews the provider lease of the connected allocation, of `allocationId` when one is given. */
async function renewAllocationLease(
  platform: Platform,
  db: AllocationDatabase,
  owners: AllocationLeaseOwners,
  allocationId?: string | null
): Promise<void> {
  const state = await owners.allocation.read();
  if (
    state.kind !== 'connected' ||
    state.providerRef === null ||
    (allocationId !== undefined && state.allocationId !== allocationId)
  )
    return;
  if (requiresSandboxV1(db)) {
    await renewWorkspaceLease(platform, db, owners, state);
    return;
  }
  await renewProviderLease(platform, owners, state.allocationId, state.providerRef);
}

/**
 * Delivery is sandbox activity (spec §6 "Activity"): move the idle clock and
 * re-arm the alarm. The allocation reducer still owns every transition; this
 * only refreshes the activity data it reads.
 */
export async function touchActivity(
  platform: Platform,
  owners: { allocation: Pick<Allocation, 'touch'> },
  at: number
): Promise<void> {
  const touched = await owners.allocation.touch(at);
  if (touched !== null) await platform.reschedule(touched);
}

/** Moves the idle clock after a workspace mutation; on containers it also renews the lease. */
export async function touchWorkspaceActivity(
  platform: Platform,
  db: AllocationDatabase,
  owners: WorkspaceTouchOwners,
  allocationId: string | null
): Promise<void> {
  await touchActivity(platform, owners, Date.now());
  if (owners.provider.kind() === 'cloudflare-containers' && requiresSandboxV1(db))
    platform.waitUntil(renewAllocationLease(platform, db, owners, allocationId));
}
