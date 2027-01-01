import {
  ALARM_FAILURE_BACKOFF_MS,
  SANDBOX_ALARM_OBLIGATIONS,
  nextAlarmAfterFailure,
  pruneExpiredBackoff,
  type AlarmCandidate,
  type SandboxAlarmObligation,
} from '../alarm-failure-backoff.js';
import type { WorkspaceScm } from './workspace-scm.js';
import {
  firstAlarmAt,
  MAINTENANCE_ALARM_AT_KEY,
  runSocketOnlyAlarm,
  saveMaintenanceAlarmAt,
} from '../socket-alarm.js';
import {
  readWorkspaceSnapshotAllocation,
  runIdleSnapshotCapture,
  workspaceSnapshotRouteEligible,
  workspaceSnapshotIdleAt,
  workspaceSnapshotRoutesEligible,
  liveWorkspaceRoutes,
  type CaptureOwners,
} from './workspace-snapshot.js';
import { storedNativeBillingAdmissionDeadlineAt } from './native-billing-admission.js';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { logAlarmSchedule, logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { type ControlPlaneFailureReason } from '../../shared/control-plane-protocol.js';
import { nextAllocationAlarmAt, type AllocationState } from './allocation.js';
import {
  createRouteSnapshotCache,
  earliestPreparingRouteDeadlineAt,
  expireOverdueRoutes,
  listRoutes,
  notifyExpiredRoutes,
  notifyWorkspacePreparationSettledRoutes,
  routeRetryAllowed,
  settledWorkspaceRoutes,
  throwNotificationFailures,
  type RouteContext,
  type RouteRecord,
  type RouteSnapshotCache,
} from './routes.js';
import type { WorkspaceProcesses } from './workspace-processes.js';
import type { Platform } from './platform.js';
import { type WorkspaceLeaseState } from './workspace-lease.js';
import {
  factoryWorkspaceStopAt,
  forceFactoryWorkspaceStop,
  forceWorkspaceLeaseStop,
  workspaceLeaseStopAt,
  workspaceReconnectAt,
  type StopOwners,
} from './workspace-stop.js';
import { type SessionPeers } from './session-peers.js';
import { type StatusSockets } from './status-sockets.js';
import { type WrapperLink } from './wrapper-link.js';
import {
  nextWorkspaceArtifactOrphanSweepAt,
  sweepWorkspaceArtifactOrphans,
  type ArtifactOwners,
} from './workspace-artifacts.js';
import {
  createWorkspaceSpecReader,
  isSandboxV1Workspace,
  readWorkspaceSpec,
  workspacePrepareDeadlineAt,
  type WorkspaceSpecReader,
} from './workspace-spec.js';
import {
  expireWorkspacePrepareGrant,
  reconcileWorkspacePrepareDeadline,
  type PrepareOwners,
} from './workspace-prepare.js';
import { readWorkspacePrepareGrant } from './workspace-grant.js';
import {
  pruneDeletedWorkspaceStopRecords,
  resumeWorkspaceTeardown,
  workspaceDeletionRetryAt,
  type TeardownOwners,
} from './workspace-teardown.js';
import { providerDeadline } from './provider-lifecycle.js';
import type { ProviderDeadline } from '../../sandbox-control/provider.js';
import { reconcileLaunch, type LaunchOwners } from './launch.js';
import { failPendingWorkspaceRestore } from './snapshot-start.js';
import { isStalePastAlarm } from '@kilocode/worker-utils';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';

type AlarmDatabase = ReturnType<typeof drizzle>;

type PrefetchedProviderDeadline = {
  allocationId: string;
  providerRef: string;
  outcome: { ok: true; deadline: ProviderDeadline | undefined } | { ok: false; error: unknown };
};

type AlarmReadContext = {
  routes: RouteSnapshotCache;
  workspaceSpec: WorkspaceSpecReader;
};

function obligationBackedOff(
  backoff: SandboxAlarmBackoff,
  obligation: SandboxAlarmObligation,
  now = Date.now()
): boolean {
  const retryAt = backoff.get(obligation);
  return retryAt !== undefined && now < retryAt;
}

function providerDeadlineStillCurrent(
  prefetched: PrefetchedProviderDeadline,
  state: AllocationState
): boolean {
  return (
    prefetched.allocationId === state.allocationId &&
    prefetched.providerRef === state.providerRef &&
    state.kind !== 'stopped' &&
    state.kind !== 'stopping' &&
    state.providerRef !== null
  );
}

/**
 * Retry instants for obligations that failed and have not succeeded since. Only the alarm reads or
 * writes it; it lives in memory, so a new instance starts with nothing backed off.
 */
export type SandboxAlarmBackoff = Map<SandboxAlarmObligation, number>;

/** The owners the alarm runs and schedules for. Each answer is read when it is used. */
export type SandboxAlarmOwners = TeardownOwners &
  CaptureOwners &
  LaunchOwners &
  StopOwners &
  Pick<PrepareOwners, 'prepare'> &
  Pick<ArtifactOwners, 'artifacts'> & {
    status: Pick<StatusSockets, 'alarmAt' | 'recheck'>;
    wrapper: Pick<WrapperLink, 'expireUnbound' | 'earliestHelloDeadlineAt'>;
    sessions: Pick<SessionPeers, 'redispatchStops' | 'nextStopAt'>;
    lease: Pick<WorkspaceLeaseState, 'nextCheckAt' | 'scheduleFirstCheck'>;
    provider: { durable(): boolean };
    routes: {
      context(state: AllocationState): RouteContext;
      /** Fails the routes of a create attempt and ends the attempt; call it on the serial queue. */
      failCreationNow(
        allocationId: string,
        retryable: boolean,
        reason: ControlPlaneFailureReason
      ): Promise<void>;
    };
    credentials: {
      /** Renews the route grants that are due; call it off the serial queue. */
      renewDue(state: AllocationState): Promise<void>;
      /** When the next route grant renewal or renewal retry is due, or null. */
      nextRenewalAt(routes: readonly RouteRecord[]): number | null;
      /** When the ready runtime's credential refresh is due to run again, or null. */
      readyRetryAt(state: AllocationState): number | null;
      /** Starts the ready runtime's credential refresh when one is due. */
      refreshReadyRuntime(state: AllocationState): void;
    };
    workspace: { idleTimeoutMs(state: AllocationState): number };
    workspaceScm: Pick<WorkspaceScm, 'renewDue' | 'renewalAt'>;
    processes: Pick<
      WorkspaceProcesses,
      'reconcileWorkspaceProcessSignals' | 'nextWorkspaceProcessSignalAt'
    >;
  };

/**
 * The maintenance pass the alarm runs, after storage is initialized: each obligation runs on its
 * own and backs off when it fails, and the alarm is armed again however the pass ends.
 */
export async function runSandboxAlarm(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AlarmDatabase,
  owners: SandboxAlarmOwners,
  backoff: SandboxAlarmBackoff
): Promise<void> {
  if (
    await runSocketOnlyAlarm(
      storage,
      () => owners.status.alarmAt(),
      () => owners.status.recheck()
    )
  ) {
    return;
  }
  const routeSnapshot = createRouteSnapshotCache(db);
  const workspaceSpecReader = createWorkspaceSpecReader(db);
  const reads: AlarmReadContext = { routes: routeSnapshot, workspaceSpec: workspaceSpecReader };
  try {
    let renewalDue = false;
    if (!obligationBackedOff(backoff, SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants)) {
      const renewalAt = owners.credentials.nextRenewalAt(await routeSnapshot.list());
      renewalDue = renewalAt !== null && renewalAt <= Date.now();
    }
    const initial = await owners.allocation.read();
    const canPrefetchDeadline =
      !obligationBackedOff(backoff, SANDBOX_ALARM_OBLIGATIONS.providerDeadline) &&
      initial.kind !== 'stopped' &&
      initial.kind !== 'stopping' &&
      initial.allocationId !== null &&
      initial.providerRef !== null;
    let prefetchPromise: Promise<PrefetchedProviderDeadline | undefined> =
      Promise.resolve(undefined);
    if (canPrefetchDeadline && initial.allocationId !== null && initial.providerRef !== null) {
      const allocationId = initial.allocationId;
      const providerRef = initial.providerRef;
      prefetchPromise = providerDeadline(owners.provider.adapter(), initial).then(
        deadline => ({
          allocationId,
          providerRef,
          outcome: { ok: true as const, deadline },
        }),
        (error: unknown) => ({
          allocationId,
          providerRef,
          outcome: { ok: false as const, error },
        })
      );
    }
    const statusFailure = { failed: false, error: undefined as unknown };
    await Promise.all([
      runAlarmObligation(platform, backoff, SANDBOX_ALARM_OBLIGATIONS.reconcileProviderLaunch, () =>
        reconcileLaunch(platform, storage, db, owners)
      ),
      // Off the serial queue: the broker call must not hold it. The renewal writes on the queue.
      runAlarmObligation(platform, backoff, SANDBOX_ALARM_OBLIGATIONS.workspaceScmGrant, async () =>
        owners.workspaceScm.renewDue(await owners.allocation.read())
      ),
      owners.status.recheck().catch(error => {
        statusFailure.failed = true;
        statusFailure.error = error;
      }),
    ]);
    const prefetchedDeadline = await prefetchPromise;
    // Off-queue work and the serial queue boundary can change routes or the workspace spec.
    routeSnapshot.invalidate();
    workspaceSpecReader.invalidate();
    const deferredArm = renewalDue;
    let expiredRoutes: RouteRecord[] | null = null;
    let expiredContext: RouteContext | null = null;
    let deferredRescheduleState: AllocationState | null = null;
    const alarmPlatform: Platform = {
      ...platform,
      dispatch: async (event, commit, options) => {
        try {
          return await platform.dispatch(event, commit, {
            ...options,
            deferReschedule: true,
            workspaceSpec: workspaceSpecReader,
            onDeferredReschedule: state => {
              deferredRescheduleState = state;
              options?.onDeferredReschedule?.(state);
            },
          });
        } catch (error) {
          workspaceSpecReader.invalidate();
          routeSnapshot.invalidate();
          throw error;
        } finally {
          routeSnapshot.invalidate();
        }
      },
    };
    const maintenance = platform.enqueue(async () => {
      let stateMayHaveChanged = false;
      try {
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.expireUnboundSockets,
          async () => owners.wrapper.expireUnbound(Date.now())
        );
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.redispatchWorkspaceStops,
          async () => owners.sessions.redispatchStops()
        );
        let state = await owners.allocation.read();
        let allocationReadRequired = false;
        const currentState = () =>
          allocationReadRequired ? owners.allocation.read() : Promise.resolve(state);
        const runStateObligation = async (
          obligation: SandboxAlarmObligation,
          task: () => Promise<unknown> | void
        ): Promise<void> => {
          const outcome = await runAlarmObligation(platform, backoff, obligation, task);
          if (outcome === 'failed') {
            workspaceSpecReader.invalidate();
            routeSnapshot.invalidate();
            stateMayHaveChanged = true;
            state = await owners.allocation.read();
          }
        };
        await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.factoryStop, async () => {
          state = await forceFactoryWorkspaceStop(
            alarmPlatform,
            db,
            owners,
            state,
            workspaceSpecReader
          );
        });
        await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.workspaceLeaseStop, async () => {
          state = await forceWorkspaceLeaseStop(
            alarmPlatform,
            db,
            owners,
            state,
            workspaceSpecReader
          );
        });
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.workspaceDeletion,
          () => pruneDeletedWorkspaceStopRecords(storage, db)
        );
        await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.providerDeadline, async () => {
          let deadline: ProviderDeadline | undefined;
          if (
            prefetchedDeadline !== undefined &&
            providerDeadlineStillCurrent(prefetchedDeadline, state)
          ) {
            if (!prefetchedDeadline.outcome.ok) throw prefetchedDeadline.outcome.error;
            deadline = prefetchedDeadline.outcome.deadline;
          } else {
            deadline = await providerDeadline(owners.provider.adapter(), state);
          }
          if (deadline !== undefined && Date.now() >= deadline.at) {
            state = await alarmPlatform.dispatch({
              type: 'provider-failed',
              at: Date.now(),
              reason: deadline.reason,
            });
          }
        });
        await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.billingAdmissionDeadline, async () => {
          const admissionDeadline =
            state.kind === 'creating' && providerSupports(owners.provider.kind(), 'meteredBilling')
              ? await storedNativeBillingAdmissionDeadlineAt(
                  storage,
                  await routeSnapshot.deadlineCandidates(),
                  state.allocationId
                )
              : undefined;
          if (
            admissionDeadline !== undefined &&
            Date.now() >= admissionDeadline &&
            state.allocationId !== null
          ) {
            await owners.routes.failCreationNow(state.allocationId, false, 'billing_unavailable');
            routeSnapshot.invalidate();
            workspaceSpecReader.invalidate();
            state = await owners.allocation.read();
          }
        });
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.expiredRoutes,
          async () => {
            const ctx = owners.routes.context(state);
            const expired = await expireOverdueRoutes(
              ctx,
              await routeSnapshot.deadlineCandidates()
            );
            if (expired.length > 0) {
              routeSnapshot.invalidate();
              expiredRoutes = expired;
              expiredContext = ctx;
            }
          }
        );
        await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.routeRetry, async () => {
          if (
            state.kind === 'stopped' &&
            !owners.launch.busy() &&
            (await routeRetryAllowed(owners.routes.context(state)))
          ) {
            state = await alarmPlatform.dispatch({
              type: 'ensure',
              at: Date.now(),
              allocationId: crypto.randomUUID(),
            });
          }
        });
        // The in-flight attempt owns the create deadline and dispatches its own result, so only
        // the generic tick waits. The post-tick workspace obligations still run.
        let skipAllocationTick = state.kind === 'creating' && owners.launch.busy();
        if (!skipAllocationTick) {
          let restoreFailed = false;
          let restoreCheckFailed = false;
          const restoreRetryAt = backoff.get(SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline);
          if (restoreRetryAt !== undefined && Date.now() < restoreRetryAt) {
            // The previous restore check failed and is still waiting to retry.
            restoreCheckFailed = true;
          } else {
            try {
              if (
                state.kind === 'starting' &&
                state.firstConnectDeadlineAt !== null &&
                Date.now() >= state.firstConnectDeadlineAt
              )
                restoreFailed = await failPendingWorkspaceRestore(
                  alarmPlatform,
                  db,
                  owners,
                  state,
                  'transient'
                );
              backoff.delete(SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline);
            } catch (error) {
              restoreCheckFailed = true;
              routeSnapshot.invalidate();
              workspaceSpecReader.invalidate();
              stateMayHaveChanged = true;
              backoff.set(
                SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
                Date.now() + ALARM_FAILURE_BACKOFF_MS
              );
              logAlarmObligationFailure(
                platform,
                SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
                error
              );
            }
            if (restoreFailed) {
              routeSnapshot.invalidate();
              workspaceSpecReader.invalidate();
              stateMayHaveChanged = true;
            }
          }
          // A failed restore check must not let the generic tick stop the allocation.
          skipAllocationTick = restoreFailed || restoreCheckFailed;
          if (skipAllocationTick) allocationReadRequired = true;
        }
        if (!skipAllocationTick) {
          await runStateObligation(SANDBOX_ALARM_OBLIGATIONS.allocationTick, async () => {
            state = await alarmPlatform.dispatch({
              type: 'tick',
              at: Date.now(),
              nextAllocationId: crypto.randomUUID(),
              retryAllowed: await routeRetryAllowed(owners.routes.context(state)),
            });
          });
        }
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.readyRuntimeRefresh,
          async () => {
            owners.credentials.refreshReadyRuntime(await currentState());
          }
        );
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.workspacePrepareDeadline,
          async () =>
            reconcileWorkspacePrepareDeadline(alarmPlatform, db, owners, workspaceSpecReader)
        );
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.workspaceProcessSignals,
          async () => owners.processes.reconcileWorkspaceProcessSignals(await currentState())
        );
        await runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.workspacePrepareGrant,
          async () => expireWorkspacePrepareGrant(alarmPlatform, db)
        );
      } finally {
        try {
          owners.teardown.postponeDueRetry();
        } finally {
          const armImmediately = !deferredArm && expiredRoutes === null;
          if (armImmediately || deferredRescheduleState !== null || stateMayHaveChanged) {
            await armSandboxAlarm(
              platform,
              storage,
              db,
              owners,
              backoff,
              await owners.allocation.read(),
              prefetchedDeadline,
              reads
            );
            deferredRescheduleState = null;
          }
        }
      }
    });
    let maintenanceError: { error: unknown } | null = null;
    try {
      await maintenance;
    } catch (error) {
      maintenanceError = { error };
    }
    const pendingRoutes = expiredRoutes;
    const pendingContext = expiredContext;
    const pendingExpiry = pendingRoutes !== null && pendingContext !== null;
    let expiryTask: Promise<unknown> = Promise.resolve();
    if (pendingRoutes !== null && pendingContext !== null) {
      const routes = pendingRoutes;
      const ctx = pendingContext;
      expiryTask = runAlarmObligation(
        platform,
        backoff,
        SANDBOX_ALARM_OBLIGATIONS.expiredRoutes,
        async () => {
          const outcomes = await notifyExpiredRoutes(ctx, routes);
          const settled = await platform.enqueue(() => settledWorkspaceRoutes(ctx));
          if (settled !== null) {
            outcomes.push(...(await notifyWorkspacePreparationSettledRoutes(ctx, settled)));
          }
          throwNotificationFailures(outcomes);
        }
      );
    }
    const renewalTask = deferredArm
      ? runAlarmObligation(
          platform,
          backoff,
          SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants,
          async () => owners.credentials.renewDue(await owners.allocation.read())
        )
      : Promise.resolve();
    const [expiryOutcome, renewalOutcome] = await Promise.allSettled([expiryTask, renewalTask]);
    if (deferredArm || pendingExpiry) {
      // Notifications or renewal may have changed routes, grants or the workspace spec.
      routeSnapshot.invalidate();
      workspaceSpecReader.invalidate();
      await platform.enqueue(async () => {
        try {
          owners.teardown.postponeDueRetry();
        } finally {
          await armSandboxAlarm(
            platform,
            storage,
            db,
            owners,
            backoff,
            await owners.allocation.read(),
            prefetchedDeadline,
            reads
          );
        }
      });
    }
    if (maintenanceError !== null) throw maintenanceError.error;
    if (expiryOutcome.status === 'rejected') throw expiryOutcome.reason;
    if (renewalOutcome.status === 'rejected') throw renewalOutcome.reason;
    if (statusFailure.failed) throw statusFailure.error;
  } finally {
    platform.waitUntil(
      sweepWorkspaceArtifactOrphans(platform, storage, owners).catch(error =>
        logAlarmObligationFailure(platform, SANDBOX_ALARM_OBLIGATIONS.workspaceArtifactSweep, error)
      )
    );
    platform.waitUntil(
      runIdleSnapshotCapture(platform, db, owners).catch(error =>
        logAlarmObligationFailure(
          platform,
          SANDBOX_ALARM_OBLIGATIONS.workspaceSnapshotCapture,
          error
        )
      )
    );
    await resumeWorkspaceTeardown(platform, storage, db, owners);
  }
}

/** One obligation failing must not leave the remaining work unscheduled. */
async function runAlarmObligation(
  platform: Platform,
  backoff: SandboxAlarmBackoff,
  obligation: SandboxAlarmObligation,
  task: () => Promise<unknown> | void
): Promise<'ok' | 'skipped' | 'failed'> {
  const retryAt = backoff.get(obligation);
  if (retryAt !== undefined && Date.now() < retryAt) return 'skipped';
  try {
    await task();
    backoff.delete(obligation);
    return 'ok';
  } catch (error) {
    backoff.set(obligation, Date.now() + ALARM_FAILURE_BACKOFF_MS);
    logAlarmObligationFailure(platform, obligation, error);
    return 'failed';
  }
}

function logAlarmObligationFailure(
  platform: Platform,
  obligation: SandboxAlarmObligation,
  error: unknown
): void {
  logControlDiagnostic(
    'sandbox_alarm_obligation_failed',
    {
      sandboxId: platform.sandboxId,
      obligation,
      error: error instanceof Error ? error.name : 'unknown',
    },
    'error'
  );
}

/**
 * A pending alarm that is not stale comes first when it is due or no later than the computed
 * instant. A due alarm must not be overwritten: the runtime clamps a past `setAlarm` to now, so
 * replacing a recently due alarm with an earlier past instant can still move its delivery later.
 */
function keepsEarlierAlarm(existing: number | null, at: number | null, now: number): boolean {
  return (
    existing !== null &&
    !isStalePastAlarm(existing, now) &&
    (at === null || existing <= at || existing <= now)
  );
}

/**
 * A cold start runs in the constructor, before the alarm handler of a wake.
 * Replacing the pending alarm there cancels that delivery, and the next wake
 * repeats it, so the handler never runs. Keep the pending alarm and advance
 * it only when this start owns an earlier instant: the immediate stop that
 * retires legacy credential grants must not wait for a later alarm.
 */
export async function armSandboxAlarmOnColdStart(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AlarmDatabase,
  owners: SandboxAlarmOwners,
  state: AllocationState
): Promise<void> {
  // Nothing has failed yet: a cold start runs once, in the constructor of a new instance.
  const maintenanceAt = await maintenanceAlarmAt(platform, storage, db, owners, state, new Map());
  const existing = await storage.getAlarm();
  const at = firstAlarmAt(maintenanceAt, owners.status.alarmAt());
  const previous = storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
  const now = Date.now();
  const keepEarlier = keepsEarlierAlarm(existing, at, now);
  saveMaintenanceAlarmAt(
    storage,
    keepEarlier
      ? firstAlarmAt(
          previous === undefined ? existing : isStalePastAlarm(previous, now) ? null : previous,
          maintenanceAt
        )
      : maintenanceAt
  );
  if (at === null || keepEarlier) return;
  await storage.setAlarm(at);
  logAlarmSchedule({
    entrypoint: 'SandboxControl',
    objectName: platform.sandboxId,
    source: 'cold_start',
    alarmAt: at,
    replacedAt: existing,
  });
}

/**
 * The allocation-owned alarm instant. A create attempt in flight owns the
 * create deadline: its own result consumes that deadline. While that attempt
 * still runs (its snapshot retry stop can extend it for minutes), an expired
 * deadline must not re-arm the alarm, or every re-arm fires immediately. The
 * attempt's own bound is the backstop instead.
 */
function allocationAlarmAt(
  platform: Platform,
  owners: SandboxAlarmOwners,
  state: AllocationState,
  workspaceOwned: boolean
): number | null {
  const factoryStopAt = factoryWorkspaceStopAt(owners, state);
  if (factoryStopAt !== null) return null;
  const leaseStopAt = workspaceLeaseStopAt(owners, state);
  if (leaseStopAt !== null) return null;
  if (workspaceOwned && owners.provider.durable() && state.kind === 'disconnected') {
    const reconnectAt = workspaceReconnectAt(platform, owners, state);
    const reconnectAlarmAt =
      reconnectAt !== null && owners.stop.inFlight()
        ? Date.now() + platform.timers().providerStopAttemptMs
        : reconnectAt;
    const checkAt = owners.lease.nextCheckAt() ?? owners.lease.scheduleFirstCheck(Date.now());
    const next = firstAlarmAt(reconnectAlarmAt, checkAt);
    return Number.isFinite(next) ? next : null;
  }
  const idleMs = workspaceOwned ? owners.workspace.idleTimeoutMs(state) : platform.timers().idleMs;
  if (workspaceOwned && state.kind === 'connected') {
    const heartbeatAt =
      state.lastFrameAt === null ? Infinity : state.lastFrameAt + platform.timers().heartbeatMs;
    const idleAt =
      state.lastActivityAt === null || owners.stop.inFlight()
        ? Infinity
        : state.lastActivityAt + idleMs > Date.now()
          ? state.lastActivityAt + idleMs
          : Date.now() + ALARM_FAILURE_BACKOFF_MS;
    // Wrapper heartbeats can keep postponing the liveness deadline.
    const checkAt = owners.lease.nextCheckAt() ?? owners.lease.scheduleFirstCheck(Date.now());
    const next = Math.min(heartbeatAt, idleAt, checkAt);
    return Number.isFinite(next) ? next : null;
  }
  const at = nextAllocationAlarmAt(state, { ...platform.timers(), idleMs });
  if (at === null || at > Date.now()) return at;
  return owners.launch.busy() && state.kind === 'creating'
    ? Date.now() + platform.timers().providerCreateMs
    : at;
}

/**
 * The earliest instant the allocation owns, or null when it owns none. One
 * owner computes it, so every writer arms from the same candidates.
 */
async function alarmCandidates(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AlarmDatabase,
  owners: SandboxAlarmOwners,
  state: AllocationState,
  prefetchedDeadline?: PrefetchedProviderDeadline,
  reads?: AlarmReadContext
): Promise<AlarmCandidate<SandboxAlarmObligation>[]> {
  // The one alarm is the earliest of the allocation timers and the route
  // preparation deadlines, so a hung wrapper's route cannot outlive its
  // preparation attempt.
  const workspaceSpec = reads ? reads.workspaceSpec.read() : readWorkspaceSpec(db);
  const workspaceOwned =
    isSandboxV1Workspace(workspaceSpec) && workspaceSpec?.desiredState !== 'deleted';
  const allocationAt = allocationAlarmAt(platform, owners, state, workspaceOwned);
  const routes = await (reads?.routes.list() ?? listRoutes(db));
  const deadline =
    prefetchedDeadline !== undefined && providerDeadlineStillCurrent(prefetchedDeadline, state)
      ? prefetchedDeadline.outcome.ok
        ? prefetchedDeadline.outcome.deadline
        : undefined
      : await providerDeadline(owners.provider.adapter(), state);
  const routeAt = earliestPreparingRouteDeadlineAt(routes);
  const renewalAt = owners.credentials.nextRenewalAt(routes);
  const latestRouteDeadlineAt = routes.reduce<number | null>(
    (latest, route) =>
      route.state === 'preparing' && (latest === null || route.attemptDeadlineAt > latest)
        ? route.attemptDeadlineAt
        : latest,
    null
  );
  // Pending work must survive loss of the in-memory launch continuation.
  const retryAt =
    state.kind === 'stopped' && latestRouteDeadlineAt !== null && latestRouteDeadlineAt > Date.now()
      ? Date.now() + platform.timers().providerCreateRetryMs
      : null;
  const disk = readWorkspaceSnapshotAllocation(db);
  const snapshotRoutes = disk === undefined ? [] : liveWorkspaceRoutes(routes);
  const snapshotSocket = owners.wrapper.bound(state);
  let snapshotAt: number | null = null;
  let snapshotReason: string;
  if (workspaceSpec?.spec.repositoryPolicy === 'isolated-read-only')
    snapshotReason = 'fresh_allocation_only';
  else if (!owners.provider.adapter().workspaceSnapshots?.capture)
    snapshotReason = 'no_live_capture';
  else if (owners.snapshots.capturing()) snapshotReason = 'capture_pending';
  else if (owners.pending.requests() !== 0) snapshotReason = 'control_pending';
  else if (state.kind !== 'connected') snapshotReason = 'not_connected';
  else if (state.lastActivityAt === null) snapshotReason = 'no_activity';
  else if (disk === undefined) snapshotReason = 'untracked';
  else if (disk.allocationId !== state.allocationId) snapshotReason = 'allocation_mismatch';
  else if (disk.idleConnectionId !== state.connectionId)
    snapshotReason = 'idle_connection_mismatch';
  else if (snapshotRoutes.length === 0 && !workspaceOwned) snapshotReason = 'no_routes';
  else if (snapshotRoutes.some(route => route.state !== 'ready'))
    snapshotReason = 'route_not_ready';
  else if (
    !workspaceSnapshotRoutesEligible(snapshotRoutes, route =>
      workspaceSnapshotRouteEligible(platform, db, owners, route, workspaceSpec)
    )
  )
    snapshotReason = 'route_ineligible';
  else if (snapshotSocket === null) snapshotReason = 'no_socket';
  else if (!owners.wrapper.capturesWorkspace(snapshotSocket)) snapshotReason = 'not_capable';
  else if (disk.attemptedIdleAt === workspaceSnapshotIdleAt(state, disk))
    snapshotReason = 'already_attempted';
  else {
    snapshotReason = 'scheduled';
    snapshotAt = workspaceSnapshotIdleAt(state, disk) + owners.wakeup.snapshotIdleMs();
  }
  logControlDiagnostic(
    'workspace_snapshot_schedule',
    {
      sandboxId: platform.sandboxId,
      workspaceId: disk?.owner.workspaceId,
      allocationId: state.allocationId,
      reason: snapshotReason,
      snapshotAt,
    },
    'info',
    { coalesceIdentity: `workspace_snapshot_schedule:${platform.sandboxId}` }
  );
  const admissionAt =
    state.kind === 'creating' && providerSupports(owners.provider.kind(), 'meteredBilling')
      ? await storedNativeBillingAdmissionDeadlineAt(storage, routes, state.allocationId)
      : undefined;
  const readyRetryAt = owners.credentials.readyRetryAt(state);
  const prepareDeadline = workspacePrepareDeadlineAt(workspaceSpec);
  const prepareDeadlineAt =
    workspaceSpec !== null &&
    prepareDeadline !== null &&
    prepareDeadline <= Date.now() &&
    owners.prepare.dispatching(workspaceSpec.prepareAttempt)
      ? Date.now() + ALARM_FAILURE_BACKOFF_MS
      : prepareDeadline;
  return [
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.factoryStop],
      at: factoryWorkspaceStopAt(owners, state),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceLeaseStop],
      at: workspaceLeaseStopAt(owners, state),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.providerDeadline],
      at: deadline?.at ?? null,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.billingAdmissionDeadline],
      at: admissionAt ?? null,
    },
    {
      // The create, first-connect and tick deadlines all live on the
      // allocation; any failed handler for one must back off this instant.
      obligations: [
        SANDBOX_ALARM_OBLIGATIONS.allocationTick,
        SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
        SANDBOX_ALARM_OBLIGATIONS.providerDeadline,
      ],
      at: allocationAt,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.expiredRoutes],
      at: routeAt,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants],
      at: renewalAt,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.readyRuntimeRefresh],
      at: readyRetryAt,
    },
    { obligations: [SANDBOX_ALARM_OBLIGATIONS.routeRetry], at: retryAt },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceSnapshotCapture],
      at: snapshotAt,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceDeletion],
      at: await workspaceDeletionRetryAt(storage, db, owners, workspaceSpec),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.retainedWorkspaceDeletion],
      at: firstAlarmAt(
        firstAlarmAt(
          owners.teardown.retained()?.retryAt ?? null,
          owners.teardown.release()?.retryAt ?? null
        ),
        firstAlarmAt(
          owners.teardown.deletionScheduleRetry?.()?.retryAt ?? null,
          owners.teardown.releaseScheduleRetry?.()?.retryAt ?? null
        )
      ),
    },
    {
      // `expireUnboundSockets` consumes the wrapper hello deadlines.
      obligations: [SANDBOX_ALARM_OBLIGATIONS.expireUnboundSockets],
      at: owners.wrapper.earliestHelloDeadlineAt(),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.redispatchWorkspaceStops],
      at: owners.sessions.nextStopAt(),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceArtifactSweep],
      at: nextWorkspaceArtifactOrphanSweepAt(platform, owners),
    },
    {
      // A dispatch in flight enforces its own deadline; backing off avoids a tight alarm loop
      // while it winds down.
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspacePrepareDeadline],
      at: prepareDeadlineAt,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceProcessSignals],
      at: owners.processes.nextWorkspaceProcessSignalAt(),
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspacePrepareGrant],
      at: readWorkspacePrepareGrant(db)?.expiresAt ?? null,
    },
    {
      obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceScmGrant],
      at: owners.workspaceScm.renewalAt(),
    },
  ];
}

async function maintenanceAlarmAt(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AlarmDatabase,
  owners: SandboxAlarmOwners,
  state: AllocationState,
  backoff: SandboxAlarmBackoff,
  now = Date.now(),
  prefetchedDeadline?: PrefetchedProviderDeadline,
  reads?: AlarmReadContext
): Promise<number | null> {
  return nextAlarmAfterFailure(
    await alarmCandidates(platform, storage, db, owners, state, prefetchedDeadline, reads),
    backoff,
    now
  );
}

/** Arms the alarm for the earliest instant `state` and the other owners owe. */
export async function armSandboxAlarm(
  platform: Platform,
  storage: DurableObjectStorage,
  db: AlarmDatabase,
  owners: SandboxAlarmOwners,
  backoff: SandboxAlarmBackoff,
  state: AllocationState,
  prefetchedDeadline?: PrefetchedProviderDeadline,
  reads?: AlarmReadContext
): Promise<void> {
  const now = Date.now();
  pruneExpiredBackoff(backoff, now);
  const maintenanceAt = await maintenanceAlarmAt(
    platform,
    storage,
    db,
    owners,
    state,
    backoff,
    now,
    prefetchedDeadline,
    reads
  );
  const target = firstAlarmAt(maintenanceAt, owners.status.alarmAt());
  // The runtime clamps a scheduled past instant to now. Clamp the computed
  // target too, so a due alarm is never seen as later than a stale deadline
  // and replaced with another past instant that delays its delivery.
  const at = target !== null && target < now ? now : target;
  // Each write replaces the pending alarm, and a replacement that lands while
  // that alarm is due cancels its delivery. Keep an instant that is due or
  // earlier than the computed one, and advance only to an earlier urgent
  // instant. `getAlarm` is null inside the handler, so its re-arm still runs.
  const existing = await storage.getAlarm();
  const previous = storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
  const keepEarlier = at !== null && keepsEarlierAlarm(existing, at, now);
  saveMaintenanceAlarmAt(
    storage,
    keepEarlier
      ? firstAlarmAt(
          previous === undefined ? existing : isStalePastAlarm(previous, now) ? null : previous,
          maintenanceAt
        )
      : maintenanceAt
  );
  if (at === null) {
    if (existing !== null) await storage.deleteAlarm();
    return;
  }
  if (keepEarlier) return;
  await storage.setAlarm(at);
  logAlarmSchedule({
    entrypoint: 'SandboxControl',
    objectName: platform.sandboxId,
    source: 'arm',
    alarmAt: at,
    replacedAt: existing,
  });
}

/**
 * Brings the alarm and the maintenance pass it owes forward to `at` unless they already come
 * first; the pass is recorded too, so the alarm at `at` runs a full pass, not a socket-only one.
 * It never moves the alarm later, so it cannot cancel a due delivery.
 */
export async function armSandboxAlarmBy(storage: DurableObjectStorage, at: number): Promise<void> {
  const existing = await storage.getAlarm();
  const now = Date.now();
  const keptExisting = isStalePastAlarm(existing, now) ? null : existing;
  const previous = storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
  saveMaintenanceAlarmAt(
    storage,
    firstAlarmAt(
      previous === undefined ? keptExisting : isStalePastAlarm(previous, now) ? null : previous,
      at
    )
  );
  if (!keepsEarlierAlarm(existing, at, now)) await storage.setAlarm(at);
}
