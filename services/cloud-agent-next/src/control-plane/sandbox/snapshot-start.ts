import { PREPARATION_STEP_KEYS } from '@kilocode/cloud-agent-sdk/preparation-steps';
import type { CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import { withTimeout } from '@kilocode/worker-utils';
import { trackFactoryProviderCall } from './factory-allocation-evidence.js';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { isContainersLaunchInterrupted } from '../../sandbox-containers/launch-interrupted.js';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import {
  logControlDiagnostic,
  sanitizeDiagnosticToken,
  type ControlDiagnosticFields,
} from '../../sandbox-control/diagnostics.js';
import {
  ProviderCreationError,
  snapshotStartsDuringCreate,
  type ProviderAdapter,
  type ProviderLaunchOptions,
  type ProviderLaunchResult,
  type ProviderStartupCommand,
} from '../../sandbox-control/provider.js';
import { providerFailureReason } from '../../sandbox-control/provider-failure.js';
import {
  snapshotStartFailureIsPermanent,
  type SnapshotRestoreRequest,
  type SnapshotStartFailureReason,
} from '../../sandbox-control/snapshots.js';
import type {
  ControlPlaneFailureReason,
  ControlPlaneWorkspaceFailureSubtype,
} from '../../shared/control-plane-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { AllocationState, SandboxTimers } from './allocation.js';
import {
  ENVIRONMENT_SNAPSHOT_MESSAGES,
  environmentLaunchCandidate,
  environmentSnapshotDecision,
  environmentSnapshotStartBlock,
  lookupEnvironmentSnapshot,
  workspaceEnvironmentLaunchCandidate,
  type EnvironmentLaunchCandidate,
  type EnvironmentLookup,
  type EnvironmentSnapshotBlock,
} from './environment-snapshot-launch.js';
import type { Platform } from './platform.js';
import type { ProviderRuntime } from './provider-runtime.js';
import {
  failCurrentAttempt,
  listRoutes,
  notifyPreparingRoutes,
  onRouteFailed,
  routeRetryAllowed,
  type RouteContext,
} from './routes.js';
import {
  clearWorkspaceSnapshotAllocation,
  createWorkspaceSnapshotRouteEligibility,
  liveWorkspaceRoutes,
  pendingWorkspaceRestore,
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotRaw,
  sameWorkspaceSnapshotIdentity,
  selectWorkspaceSnapshotResult,
  snapshotOwner,
  workspaceSnapshotRestoreSkip,
  workspaceSnapshotRoutesEligible,
  writeWorkspaceSnapshotAllocation,
  type WorkspaceSnapshotSelectionReason,
} from './workspace-snapshot.js';
import {
  isSandboxV1Workspace,
  readWorkspaceSpec,
  workspaceEnvironmentId,
  workspaceMutable,
} from './workspace-spec.js';

export class SandboxLaunchDeadlineError extends Error {
  constructor() {
    super('Sandbox launch timed out');
  }
}

/** A provider snapshot start failed; permanent reasons are not retried. */
export class SnapshotStartFailureError extends Error {
  constructor(
    readonly source: 'workspace' | 'environment',
    readonly reason: SnapshotStartFailureReason,
    readonly detail: string,
    readonly environmentBlock?: EnvironmentSnapshotBlock,
    readonly diagnostic?: SnapshotLaunchFailureDiagnostic
  ) {
    super('Snapshot start failed');
    this.name = 'SnapshotStartFailureError';
  }
}

type SnapshotLaunchFailureDiagnostic = {
  failureStage:
    | 'launch_deadline'
    | 'provider_rejection'
    | 'provider_snapshot'
    | 'retry_stop'
    | 'allocation_owned';
  reason:
    | SnapshotStartFailureReason
    | 'launch_deadline'
    | 'provider_rejected'
    | 'stop_failed'
    | 'allocation_owned';
  errorName: string;
  cause: string;
  launchFailureStage?: string;
  launchErrorName?: string;
  launchCause?: string;
  source: 'environment' | 'workspace' | 'image';
  attempt: number;
  elapsedMs: number;
};

export type SnapshotStartSelection =
  | { source: 'workspace'; capturedAt: number }
  | {
      source: 'environment';
      candidate: EnvironmentLaunchCandidate;
      buildId: string | null;
    };

const ENVIRONMENT_SNAPSHOT_STEP = PREPARATION_STEP_KEYS.environmentSnapshot;

type SnapshotRetryStep = 'restore' | typeof ENVIRONMENT_SNAPSHOT_STEP;

export function remainingMs(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

export function snapshotStartFailure(
  selection: SnapshotStartSelection | null,
  reason: SnapshotStartFailureReason,
  diagnostic?: SnapshotLaunchFailureDiagnostic
): SnapshotStartFailureError {
  if (selection?.source === 'workspace') {
    const since = `Start fresh discards changes since ${new Date(selection.capturedAt).toISOString()}.`;
    const retry = reason === 'transient' ? ' Send a message to retry.' : '';
    const detail = `Could not restore the workspace snapshot.${retry} ${since}`;
    return new SnapshotStartFailureError('workspace', reason, detail, undefined, diagnostic);
  }
  const block =
    selection?.source === 'environment'
      ? environmentSnapshotStartBlock(selection.candidate, selection.buildId, reason)
      : undefined;
  const detail = block?.detail ?? ENVIRONMENT_SNAPSHOT_MESSAGES.startFailed;
  return new SnapshotStartFailureError('environment', reason, detail, block, diagnostic);
}

/**
 * What a snapshot launch reads from the Sandbox DO. The provider, its name and the timers are
 * read at each use, as the DO may rebind them while a launch is in flight.
 */
export type SnapshotLaunchDeps = {
  storage?: DurableObjectStorage;
  sandboxId: string;
  provider: () => ProviderAdapter;
  providerName: () => AgentSandboxProvider;
  timers: () => Pick<
    SandboxTimers,
    'snapshotRetryStopMs' | 'providerStopLadderMs' | 'providerStopAttemptMs'
  >;
  enqueue: <T>(task: () => Promise<T>) => Promise<T>;
  readAllocation: () => Promise<AllocationState>;
  /** False once the workspace is deleted or a workspace stop is in flight. */
  workspaceAcceptsLaunch: () => boolean;
  stopRef: (
    ref: string,
    allocationId: string
  ) => Promise<{ confirmed: boolean; errorName: string; cause: string }>;
  /**
   * Moves the create deadline to the retry's own bound; false when the allocation is no longer
   * this creating attempt.
   */
  startSnapshotRetry: (
    allocationId: string,
    createDeadlineAt: number,
    step: SnapshotRetryStep
  ) => Promise<boolean>;
  notifySnapshotStartStep: (
    allocationId: string,
    step: SnapshotRetryStep,
    detail: string
  ) => Promise<void>;
  /** Ends a workspace restore that waits for a hello; runs in the queue. */
  failPendingWorkspaceRestore: (
    state: AllocationState,
    reason: SnapshotStartFailureReason
  ) => Promise<boolean>;
};

/**
 * One provider start with one retry of the same snapshot artifact. A
 * permanent reason fails at once; a transient reason is observed twice before
 * failing. Each attempt has its own bound: the first ends at the create
 * deadline, and the retry gets a full repository startup bound after a
 * confirmed stop, so a slow first attempt cannot use up the retry. A wrapper
 * that connects while the launch is in flight owns the allocation, so it is
 * never stopped or relaunched.
 */
export async function launchWithSnapshotRetry(
  deps: SnapshotLaunchDeps,
  input: {
    allocationId: string;
    createdRef: string;
    launchDeadline: number;
    selection: SnapshotStartSelection | null;
    launchEnv: Record<string, string>;
    startupCommand: ProviderStartupCommand;
    startupCommandFor: (launchDeadline: number) => Promise<ProviderStartupCommand>;
    launchOptions: ProviderLaunchOptions;
  }
): Promise<{ result: ProviderLaunchResult; owned: boolean }> {
  let launchDeadline = input.launchDeadline;
  let startupCommand = input.startupCommand;
  const snapshot = input.launchOptions.snapshot;
  const requestedSnapshot = snapshot !== undefined;
  const snapshotAtCreate = snapshot && snapshotStartsDuringCreate(deps.provider(), snapshot);
  const source = input.selection?.source ?? 'image';
  const workspaceRestoreRequiresHello =
    source === 'workspace' && deps.provider().workspaceSnapshots?.confirmation === 'hello';
  for (let attempt = 1; ; attempt += 1) {
    const attemptStartedAt = Date.now();
    let durationMs = 0;
    const logAttempt = (
      outcome: 'restored' | 'failed' | 'cancelled',
      reason?: string,
      willRetry = false
    ) => {
      if (!requestedSnapshot || snapshotAtCreate) return;
      logControlDiagnostic('snapshot_restore_attempt_finished', {
        sandboxId: deps.sandboxId,
        allocationId: input.allocationId,
        provider: deps.providerName(),
        stage: 'provider_launch',
        snapshotKind: source,
        attempt,
        durationMs,
        outcome,
        reason,
        willRetry,
      });
    };
    const recordFailure = (
      failure: Omit<SnapshotLaunchFailureDiagnostic, 'source' | 'attempt' | 'elapsedMs'>,
      willRetry = false
    ): SnapshotLaunchFailureDiagnostic => {
      logAttempt('failed', failure.reason, willRetry);
      const diagnostic: SnapshotLaunchFailureDiagnostic = {
        ...failure,
        source,
        attempt,
        elapsedMs: Math.max(0, Date.now() - attemptStartedAt),
      };
      if (failure.failureStage !== 'provider_snapshot' || failure.reason === 'unsupported') {
        logControlDiagnostic(
          'snapshot_launch_failed',
          { sandboxId: deps.sandboxId, allocationId: input.allocationId, ...diagnostic },
          'warn'
        );
      }
      return diagnostic;
    };
    if (Date.now() >= launchDeadline) {
      if (!requestedSnapshot) throw new SandboxLaunchDeadlineError();
      const diagnostic = recordFailure({
        failureStage: 'launch_deadline',
        reason: 'launch_deadline',
        errorName: 'Error',
        cause: 'Sandbox_launch_timed_out',
      });
      throw snapshotStartFailure(input.selection, 'transient', diagnostic);
    }
    let result: ProviderLaunchResult;
    let failure:
      | Omit<SnapshotLaunchFailureDiagnostic, 'source' | 'attempt' | 'elapsedMs'>
      | undefined;
    let timedOut = false;
    try {
      const pending = await deps.enqueue(async () => {
        const current = await deps.readAllocation();
        if (
          !deps.workspaceAcceptsLaunch() ||
          current.allocationId !== input.allocationId ||
          current.kind !== 'creating'
        )
          return null;
        const launch = () =>
          deps.provider().launch(
            input.createdRef,
            { command: startupCommand, env: input.launchEnv },
            requestedSnapshot
              ? {
                  ...input.launchOptions,
                  ...(input.launchOptions.deadlineAt === undefined
                    ? {}
                    : { deadlineAt: launchDeadline }),
                  snapshotDiagnostic: {
                    allocationId: input.allocationId,
                    source,
                    attempt,
                    startedAt: attemptStartedAt,
                  },
                }
              : input.launchOptions
          );
        return {
          result: withTimeout(
            deps.storage === undefined
              ? launch()
              : trackFactoryProviderCall(deps.storage.kv, input.allocationId, launch),
            remainingMs(launchDeadline),
            'Sandbox launch timed out',
            () => {
              timedOut = true;
            }
          ),
        };
      });
      if (pending === null) throw new Error('The launch was superseded');
      result = await pending.result;
    } catch (error) {
      durationMs = Math.max(0, Date.now() - attemptStartedAt);
      if (isContainersLaunchInterrupted(error)) {
        logAttempt('cancelled', 'launch_interrupted');
        throw error;
      }
      // A create-time snapshot cannot be retried by launch. Retry creation
      // through the allocation lifecycle instead.
      if (!requestedSnapshot || snapshotAtCreate) {
        if (timedOut) throw new SandboxLaunchDeadlineError();
        throw error;
      }
      const providerFailure = providerFailureReason(error);
      if (
        providerFailure === 'provider_cleanup_required' ||
        (workspaceRestoreRequiresHello &&
          providerFailure !== undefined &&
          providerFailure !== 'sandbox_lost')
      ) {
        logAttempt('failed', providerFailure);
        throw error;
      }
      failure = {
        failureStage: timedOut ? 'launch_deadline' : 'provider_rejection',
        reason: timedOut ? 'launch_deadline' : 'provider_rejected',
        errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
        cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
      };
      result = { startSource: 'repository' };
    }
    durationMs = Math.max(0, Date.now() - attemptStartedAt);
    const startedFromSnapshot = !result.snapshotFailed && result.startSource === 'repository';
    if (!requestedSnapshot) return { result, owned: false };
    if (failure === undefined && startedFromSnapshot) {
      if (!result.awaitingSnapshotConfirmation) logAttempt('restored');
      return { result, owned: false };
    }
    const reason: SnapshotStartFailureReason =
      failure !== undefined
        ? 'transient'
        : result.snapshotFailed
          ? (result.snapshotFailureReason ?? 'transient')
          : 'unsupported';
    failure ??= {
      failureStage: 'provider_snapshot',
      reason,
      errorName: 'unknown',
      cause: reason,
    };
    // An owned allocation fails through `failConnectedSnapshotMiss`, which
    // handles a connected wrapper; the creation fail path does not.
    if (await allocationOwnedElsewhere(deps, input.allocationId)) {
      recordFailure({
        ...failure,
        failureStage: 'allocation_owned',
        reason: 'allocation_owned',
      });
      return { result, owned: true };
    }
    if (snapshotStartFailureIsPermanent(reason) || attempt >= 2) {
      throw snapshotStartFailure(input.selection, reason, recordFailure(failure));
    }
    if (result.snapshotPreflightFailed) {
      recordFailure(failure, true);
      continue;
    }
    if (workspaceRestoreRequiresHello) {
      const cleanup = await deps.enqueue(async () => {
        const state = await deps.readAllocation();
        if (state.allocationId !== input.allocationId) return false;
        return deps.failPendingWorkspaceRestore(state, reason);
      });
      if (cleanup) {
        recordFailure(failure, true);
        return { result, owned: true };
      }
      throw snapshotStartFailure(input.selection, reason, recordFailure(failure));
    }
    const retryStep = source === 'workspace' ? 'restore' : ENVIRONMENT_SNAPSHOT_STEP;
    const retry = await stopForSnapshotRetry(deps, input.createdRef, input.allocationId, retryStep);
    if (retry.result === 'owned') {
      recordFailure({
        ...failure,
        failureStage: 'allocation_owned',
        reason: 'allocation_owned',
      });
      return { result, owned: true };
    }
    if (retry.result === 'failed') {
      const diagnostic = recordFailure({
        failureStage: 'retry_stop',
        reason: 'stop_failed',
        errorName: retry.errorName,
        cause: retry.cause,
        launchFailureStage: failure.failureStage,
        launchErrorName: failure.errorName,
        launchCause: failure.cause,
      });
      throw snapshotStartFailure(input.selection, reason, diagnostic);
    }
    const previousDeadline = launchDeadline;
    launchDeadline = Date.now() + DEADLINE_MS.repositoryStartup;
    if (!(await deps.startSnapshotRetry(input.allocationId, launchDeadline, retryStep))) {
      recordFailure({
        ...failure,
        failureStage: 'allocation_owned',
        reason: 'allocation_owned',
      });
      return { result, owned: true };
    }
    recordFailure(failure, true);
    logControlDiagnostic('snapshot_launch_retry', {
      sandboxId: deps.sandboxId,
      allocationId: input.allocationId,
      source,
      attempt: attempt + 1,
      previousDeadlineAt: previousDeadline,
      deadlineAt: launchDeadline,
    });
    startupCommand = await input.startupCommandFor(launchDeadline);
  }
}

async function allocationOwnedElsewhere(
  deps: SnapshotLaunchDeps,
  allocationId: string
): Promise<boolean> {
  const latest = await deps.readAllocation();
  return latest.kind !== 'creating' || latest.allocationId !== allocationId;
}

/**
 * Stops the failed launch before the retry starts the same sandbox again. A
 * container wedged in a snapshot start can take minutes to destroy, so the
 * stop repeats with the ladder's pauses until it is confirmed or the next
 * attempt would end after the retry stop bound. The preparing routes see the
 * wait, so the session does not sit on a frozen step for minutes.
 */
async function stopForSnapshotRetry(
  deps: SnapshotLaunchDeps,
  createdRef: string,
  allocationId: string,
  step: SnapshotRetryStep
): Promise<{ result: 'retry' | 'owned' } | { result: 'failed'; errorName: string; cause: string }> {
  const timers = deps.timers();
  const stopDeadline = Date.now() + timers.snapshotRetryStopMs;
  const pauses = timers.providerStopLadderMs;
  for (let stopAttempt = 0; ; stopAttempt += 1) {
    if (await allocationOwnedElsewhere(deps, allocationId)) return { result: 'owned' };
    const stopped = await deps.stopRef(createdRef, allocationId);
    if (stopped.confirmed) return { result: 'retry' };
    const pauseMs = pauses[Math.min(stopAttempt, pauses.length - 1)] ?? 0;
    if (Date.now() + pauseMs + timers.providerStopAttemptMs > stopDeadline) {
      return { result: 'failed', errorName: stopped.errorName, cause: stopped.cause };
    }
    if (stopAttempt === 0) {
      await deps.notifySnapshotStartStep(
        allocationId,
        step,
        'Waiting for the failed sandbox to stop'
      );
    }
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
}

/** A workspace tail descriptor exists but cannot be used. The descriptor is retained. */
type WorkspaceSnapshotFailureReason =
  | Exclude<WorkspaceSnapshotSelectionReason, 'missing' | 'selected'>
  | 'unsupported';

export class WorkspaceSnapshotLaunchError extends Error {
  constructor(
    readonly reason: WorkspaceSnapshotFailureReason,
    readonly detail: string
  ) {
    super('Workspace snapshot cannot start');
    this.name = 'WorkspaceSnapshotLaunchError';
  }
}

/** A required environment snapshot is missing, building, failed or unsupported. */
export class EnvironmentSnapshotRequiredError extends Error {
  constructor(readonly block: EnvironmentSnapshotBlock) {
    super('Environment snapshot required');
    this.name = 'EnvironmentSnapshotRequiredError';
  }
}

type EnvironmentSnapshotUnusableReason =
  | 'provider_no_snapshots'
  | 'not_isolated'
  | 'provider_mismatch';

const ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL: Record<EnvironmentSnapshotUnusableReason, string> = {
  provider_no_snapshots: ENVIRONMENT_SNAPSHOT_MESSAGES.unsupported,
  not_isolated: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
  provider_mismatch: ENVIRONMENT_SNAPSHOT_MESSAGES.providerMismatch,
};

/**
 * No environment snapshot can ever serve this start, so a rebuild cannot help.
 * The start fails at the sandbox step, not the environment snapshot step, so
 * clients do not offer the environment build.
 */
export class EnvironmentSnapshotUnusableError extends Error {
  constructor(
    readonly reason: EnvironmentSnapshotUnusableReason,
    readonly detail: string,
    readonly environmentId: string
  ) {
    super('Environment snapshot unusable');
    this.name = 'EnvironmentSnapshotUnusableError';
  }
}

function environmentBuildIdOfLookup(lookup: EnvironmentLookup): string | null {
  if (lookup.kind !== 'resolved') return null;
  const admission = lookup.resolution.admission;
  if (admission.status === 'admitted' || admission.status === 'active') return admission.buildId;
  return lookup.resolution.build?.buildId ?? null;
}

export function workspaceSnapshotFailureDetail(
  reason: WorkspaceSnapshotFailureReason,
  capturedAt?: number
): string {
  const since =
    capturedAt === undefined
      ? 'Start fresh to discard this workspace snapshot.'
      : `Start fresh discards changes since ${new Date(capturedAt).toISOString()}.`;
  const retry = reason === 'image_unavailable' ? ' Send a message to retry.' : '';
  return `Could not restore the workspace snapshot.${retry} ${since}`;
}

type SnapshotStartDatabase = ReturnType<typeof drizzle>;

/** The owners a snapshot start asks. Each answer is read when it is used. */
export type SnapshotStartOwners = {
  allocation: { read(): Promise<AllocationState> };
  provider: Pick<ProviderRuntime, 'adapter' | 'kind' | 'pin' | 'stopRef'>;
  stop: { inFlight(): boolean };
  routes: {
    context(state: AllocationState): RouteContext;
    /** Fails the routes of a create attempt and ends the attempt; enqueues itself. */
    failCreation(
      allocationId: string,
      retryable: boolean,
      reason: ControlPlaneFailureReason,
      subtype?: ControlPlaneWorkspaceFailureSubtype,
      billingFailure?: CustomerBillingFailure
    ): Promise<void>;
    /** Fails the routes of a create attempt and ends the attempt, from inside the queue. */
    failCreationNow(
      allocationId: string,
      retryable: boolean,
      reason: ControlPlaneFailureReason,
      subtype?: ControlPlaneWorkspaceFailureSubtype
    ): Promise<void>;
  };
};

/**
 * Resolve the authoritative workspace tail for this allocation. `null` means
 * no tail applies (feature gate off or no descriptor); a descriptor that
 * exists but cannot start throws and is retained for "Start fresh".
 */
export async function workspaceSnapshotLaunch(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  allocationId: string,
  runtimeIdentity: string,
  image: 'all-in-one' | 'runtime-free',
  launchDeadline: number
): Promise<{ request: SnapshotRestoreRequest; capturedAt: number } | null> {
  const log = (reason: string, sessionId?: string, workspaceId?: string) =>
    logControlDiagnostic('workspace_snapshot_launch', {
      sandboxId: platform.sandboxId,
      allocationId,
      sessionId,
      workspaceId,
      reason,
    });
  const candidate = await platform.enqueue(async () => {
    const current = await owners.allocation.read();
    const routes = await listRoutes(db);
    const route = liveWorkspaceRoutes(routes)[0];
    if (current.kind !== 'creating' || current.allocationId !== allocationId) {
      log('allocation_changed', route?.sessionId);
      return null;
    }
    const previousDisk = readWorkspaceSnapshotAllocation(db);
    const owner = snapshotOwner(db, platform.sandboxId, routes);
    const workspace = readWorkspaceSpec(db);
    const specOwned = isSandboxV1Workspace(workspace);
    if (owner === null || (route === undefined && !specOwned)) {
      clearWorkspaceSnapshotAllocation(db);
      log(
        route?.credentialSource ? 'not_workspace_scope' : 'missing_route_credentials',
        route?.sessionId
      );
      return null;
    }
    const previousRestore = previousDisk?.restore;
    const retry =
      previousDisk &&
      sameWorkspaceSnapshotIdentity(previousDisk.owner, owner) &&
      (previousRestore?.retryAfterStop ||
        (previousDisk.allocationId === allocationId && previousRestore?.attempt === 2))
        ? previousRestore.selected
        : undefined;
    writeWorkspaceSnapshotAllocation(db, {
      allocationId,
      runtimeIdentity,
      owner,
      ...(retry
        ? {
            restore: {
              sourceAllocationId: retry.sourceAllocationId,
              confirmed: false,
              confirmation: 'hello',
              selected: retry,
              attempt: 2,
            },
          }
        : {}),
    });
    log('tracking_initialized', route?.sessionId, owner.workspaceId);
    const skip = specOwned
      ? readWorkspaceSnapshotRaw(db, owner.workspaceId) === undefined
        ? 'missing_descriptor'
        : undefined
      : workspaceSnapshotRestoreSkip(
          db,
          owner,
          routes,
          createWorkspaceSnapshotRouteEligibility(platform, db, owners, {
            freshAllocationOnly: workspace?.spec.repositoryPolicy === 'isolated-read-only',
            requiresSandboxV1: specOwned,
          })
        );
    const sessionLabel = route?.sessionId ?? owner.workspaceId;
    if (skip === 'missing_descriptor') {
      // A malformed descriptor reads as missing. Keep it authoritative: the
      // selection below fails instead of silently starting another source.
      if (!retry && readWorkspaceSnapshotRaw(db, owner.workspaceId) === undefined) {
        log(skip, sessionLabel, owner.workspaceId);
        return null;
      }
    } else if (skip !== undefined) {
      log(skip, sessionLabel, owner.workspaceId);
      return null;
    }
    return { owner, sessionId: sessionLabel, retry, specOwned };
  });
  if (candidate === null) return null;
  const snapshots = owners.provider.adapter().workspaceSnapshots;
  if (snapshots === undefined) {
    log('unsupported_provider', candidate.sessionId, candidate.owner.workspaceId);
    if (readWorkspaceSnapshotRaw(db, candidate.owner.workspaceId) === undefined) return null;
    throw new WorkspaceSnapshotLaunchError(
      'unsupported',
      workspaceSnapshotFailureDetail('unsupported')
    );
  }
  const select = () =>
    selectWorkspaceSnapshotResult(
      db,
      candidate.owner,
      runtimeIdentity,
      snapshots.provider,
      candidate.sessionId
    );
  const selection = select();
  if (selection.kind === 'missing') {
    if (!candidate.retry) return null;
    throw new WorkspaceSnapshotLaunchError(
      'invalid_descriptor',
      workspaceSnapshotFailureDetail('invalid_descriptor', candidate.retry.capturedAt)
    );
  }
  if (selection.kind === 'unusable') {
    log(selection.reason, candidate.sessionId, candidate.owner.workspaceId);
    throw new WorkspaceSnapshotLaunchError(
      selection.reason,
      workspaceSnapshotFailureDetail(
        selection.reason,
        readWorkspaceSnapshot(db, candidate.owner.workspaceId)?.capturedAt
      )
    );
  }
  const descriptor = selection.descriptor;
  if (candidate.retry && JSON.stringify(candidate.retry) !== JSON.stringify(descriptor)) {
    throw new WorkspaceSnapshotLaunchError(
      'invalid_descriptor',
      workspaceSnapshotFailureDetail('invalid_descriptor', descriptor.capturedAt)
    );
  }
  // Read provider state outside the queue. Recheck the selected tail and route
  // cohort after the provider returns.
  const compatibility = await workspaceBaseWithinDeadline(
    snapshots,
    descriptor.baseImage,
    image,
    launchDeadline
  );
  return platform.enqueue(async () => {
    const current = await owners.allocation.read();
    const disk = readWorkspaceSnapshotAllocation(db);
    const routes = await listRoutes(db);
    const skip =
      current.kind !== 'creating' ||
      current.allocationId !== allocationId ||
      disk?.allocationId !== allocationId
        ? 'allocation_changed'
        : candidate.specOwned
          ? workspaceMutable(db) && sameWorkspaceSnapshotIdentity(disk.owner, candidate.owner)
            ? undefined
            : 'workspace_changed'
          : !workspaceSnapshotRoutesEligible(
                routes,
                createWorkspaceSnapshotRouteEligibility(platform, db, owners)
              )
            ? 'route_ineligible'
            : undefined;
    if (skip !== undefined) {
      log(skip, candidate.sessionId, candidate.owner.workspaceId);
      return null;
    }
    const latest = readWorkspaceSnapshot(db, candidate.owner.workspaceId);
    if (JSON.stringify(latest) !== JSON.stringify(descriptor)) {
      const reason = 'invalid_descriptor';
      log(reason, candidate.sessionId, candidate.owner.workspaceId);
      throw new WorkspaceSnapshotLaunchError(
        reason,
        workspaceSnapshotFailureDetail(reason, latest?.capturedAt)
      );
    }
    if ('reason' in compatibility) {
      log(compatibility.reason, candidate.sessionId, candidate.owner.workspaceId);
      throw new WorkspaceSnapshotLaunchError(
        compatibility.reason,
        workspaceSnapshotFailureDetail(compatibility.reason, descriptor.capturedAt)
      );
    }
    writeWorkspaceSnapshotAllocation(db, {
      ...disk,
      restore: {
        sourceAllocationId: descriptor.sourceAllocationId,
        confirmed: false,
        confirmation: snapshots.confirmation,
        ...(snapshots.confirmation === 'hello'
          ? { selected: descriptor, attempt: candidate.retry ? 2 : 1 }
          : {}),
      },
    });
    log('selected', candidate.sessionId, candidate.owner.workspaceId);
    await notifyPreparingRoutes(owners.routes.context(current), {
      step: 'restore',
      detail: 'Using workspace snapshot',
      snapshotCapturedAt: descriptor.capturedAt,
    });
    return {
      request: {
        kind: 'workspace',
        provider: descriptor.provider,
        snapshotId: descriptor.snapshotId,
        baseImage: descriptor.baseImage,
        currentBaseImage: compatibility.currentBaseImage,
        workspace: candidate.owner,
        sourceAllocationId: descriptor.sourceAllocationId,
        captureId: descriptor.captureId,
      },
      capturedAt: descriptor.capturedAt,
    };
  });
}

async function workspaceBaseWithinDeadline(
  snapshots: NonNullable<ProviderAdapter['workspaceSnapshots']>,
  capturedBase: string,
  image: 'all-in-one' | 'runtime-free',
  launchDeadline: number
): Promise<{ currentBaseImage: string } | { reason: 'image_unavailable' | 'image_mismatch' }> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const budget = Math.min(1_000, launchDeadline - Date.now() - 1_000);
    if (budget <= 0) break;
    try {
      return await withTimeout(
        snapshots.compatibleBase(capturedBase, image),
        budget,
        'Snapshot image lookup timed out'
      );
    } catch {
      if (attempt === 2) break;
    }
  }
  return { reason: 'image_unavailable' };
}

/**
 * An environment that supplies build commands may only start from its own
 * snapshot. An environment without build commands starts from the base image
 * per the startup table, even if an older snapshot exists.
 */
export async function environmentSnapshotLaunch(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  state: AllocationState,
  allocationId: string,
  launchDeadlineAt: number
): Promise<{ options: ProviderLaunchOptions; selection: SnapshotStartSelection | null }> {
  const routes = await listRoutes(db);
  const workspace = readWorkspaceSpec(db);
  // A sandbox_v1 workspace keeps its admitted environment and profile for the
  // first chat; a route may add work but never replace that pin.
  const specOwned = isSandboxV1Workspace(workspace);
  const selected = specOwned
    ? workspaceEnvironmentLaunchCandidate(workspace)
    : environmentLaunchCandidate(routes);
  const log = (fields: Record<string, string | number | boolean | undefined>) =>
    logControlDiagnostic('snapshot_launch', {
      sandboxId: platform.sandboxId,
      allocationId,
      ...fields,
    });
  const environmentId = specOwned
    ? (workspaceEnvironmentId(workspace?.spec) ?? undefined)
    : routes.find(route => route.state === 'preparing')?.environment?.environmentId;
  const buildCommands = specOwned
    ? (workspace?.spec.environmentSetupCommandCount ?? 0)
    : routes
        .filter(route => route.state === 'preparing')
        .reduce((max, route) => Math.max(max, route.spec.environmentSetupCommandCount ?? 0), 0);
  if (buildCommands > 0) {
    // Build commands run only in an environment build. When no environment
    // snapshot can serve this start, rebuilding cannot help: fail at once.
    const unusable =
      owners.provider.adapter().environmentSnapshots === undefined
        ? 'provider_no_snapshots'
        : 'reason' in selected && selected.reason === 'not_isolated'
          ? 'not_isolated'
          : null;
    if (unusable !== null) {
      log({ reason: unusable });
      throw new EnvironmentSnapshotUnusableError(
        unusable,
        ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL[unusable],
        environmentId ?? ''
      );
    }
  }
  if (!('candidate' in selected)) {
    log({ reason: selected.reason });
    // An environment with build commands may not fall back to the image.
    if (buildCommands > 0) {
      throw new EnvironmentSnapshotRequiredError(
        environmentRequiredBlock(selected.reason, environmentId)
      );
    }
    return { options: {}, selection: null };
  }
  const { candidate } = selected;
  if (candidate.buildCommands === 0) {
    log({ reason: 'no_build_commands' });
    return { options: {}, selection: null };
  }
  const snapshots = owners.provider.adapter().environmentSnapshots;
  if (snapshots === undefined) throw new ProviderCreationError('invalid_configuration');
  const lookup = await lookupEnvironmentSnapshot({
    namespace: platform.env().ENVIRONMENT_BUILD,
    candidate,
    provider: snapshots.provider,
    ...(specOwned ? { admission: 'sandbox_v1' as const } : {}),
    launchDeadlineAt,
  });
  if (lookup.kind === 'resolved' && lookup.resolution.reason === 'provider_mismatch') {
    log({ reason: 'provider_mismatch' });
    throw new EnvironmentSnapshotUnusableError(
      'provider_mismatch',
      ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL.provider_mismatch,
      candidate.reference.environmentId
    );
  }
  const decision = environmentSnapshotDecision(candidate, lookup);
  if (decision.kind === 'blocked') {
    log({
      reason: decision.block.reason,
      buildId: decision.block.buildId ?? undefined,
      environmentId: decision.block.environmentId,
    });
    await notifyPreparingRoutes(owners.routes.context(state), {
      step: ENVIRONMENT_SNAPSHOT_STEP,
      detail: decision.block.detail,
    });
    throw new EnvironmentSnapshotRequiredError(decision.block);
  }
  log({
    reason: lookup.kind === 'resolved' ? lookup.resolution.reason : lookup.kind,
    admission: lookup.kind === 'resolved' ? lookup.resolution.admission.status : undefined,
    sessionRevision: candidate.reference.configurationRevision,
    snapshotRevision:
      lookup.kind === 'resolved' ? (lookup.resolution.snapshot?.revision ?? undefined) : undefined,
    stale:
      lookup.kind === 'resolved' ? (lookup.resolution.snapshot?.stale ?? undefined) : undefined,
  });
  if (decision.snapshot !== undefined) {
    await notifyPreparingRoutes(owners.routes.context(state), {
      step: ENVIRONMENT_SNAPSHOT_STEP,
      detail: 'Using environment snapshot',
      ...(lookup.kind === 'resolved' && lookup.resolution.snapshot !== null
        ? { snapshotCapturedAt: lookup.resolution.snapshot.capturedAt }
        : {}),
    });
  }
  return {
    options: decision.snapshot === undefined ? {} : { snapshot: decision.snapshot },
    selection:
      decision.snapshot === undefined
        ? null
        : {
            source: 'environment',
            candidate,
            buildId: environmentBuildIdOfLookup(lookup),
          },
  };
}

function environmentRequiredBlock(
  reason: string,
  environmentId: string | undefined
): EnvironmentSnapshotBlock {
  const blockedEnvironmentId = environmentId ?? '';
  switch (reason) {
    case 'multiple_environments':
      return {
        reason: 'environment_snapshot_unavailable',
        detail: 'Sessions use different environment settings. Use matching settings and retry.',
        environmentId: blockedEnvironmentId,
        buildId: null,
      };
    case 'no_actor':
      return {
        reason: 'environment_snapshot_unavailable',
        detail: 'Could not verify the snapshot owner. Sign in again and retry.',
        environmentId: blockedEnvironmentId,
        buildId: null,
      };
    default:
      return {
        reason: 'environment_not_built',
        detail: 'No environment is selected. Choose an environment to start.',
        environmentId: blockedEnvironmentId,
        buildId: null,
      };
  }
}

/** What `launchWithSnapshotRetry` reads, answered by the platform and the owners. */
export function snapshotLaunchDeps(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  storage?: DurableObjectStorage
): SnapshotLaunchDeps {
  return {
    storage,
    sandboxId: platform.sandboxId,
    provider: () => owners.provider.adapter(),
    providerName: () => owners.provider.kind(),
    timers: () => platform.timers(),
    enqueue: task => platform.enqueue(task),
    readAllocation: () => owners.allocation.read(),
    workspaceAcceptsLaunch: () => workspaceMutable(db) && !owners.stop.inFlight(),
    stopRef: (ref, allocationId) => owners.provider.stopRef(ref, allocationId),
    startSnapshotRetry: (allocationId, createDeadlineAt, step) =>
      startSnapshotRetry(platform, owners, allocationId, createDeadlineAt, step),
    notifySnapshotStartStep: (allocationId, step, detail) =>
      notifySnapshotStartStep(platform, owners, allocationId, step, detail),
    failPendingWorkspaceRestore: (state, reason) =>
      failPendingWorkspaceRestore(platform, db, owners, state, reason),
  };
}

/**
 * Gives a snapshot launch retry its own bound by moving the create deadline,
 * and tells the preparing routes that the start is retried. Returns false
 * when the allocation is no longer this creating attempt.
 */
async function startSnapshotRetry(
  platform: Platform,
  owners: SnapshotStartOwners,
  allocationId: string,
  createDeadlineAt: number,
  step: 'restore' | typeof ENVIRONMENT_SNAPSHOT_STEP
): Promise<boolean> {
  return platform.enqueue(async () => {
    await platform.dispatch({
      type: 'snapshot-retry',
      at: Date.now(),
      allocationId,
      createDeadlineAt,
    });
    const state = await owners.allocation.read();
    if (state.kind !== 'creating' || state.allocationId !== allocationId) return false;
    await notifyPreparingRoutes(owners.routes.context(state), {
      step,
      detail: 'Retrying the snapshot start',
    });
    return true;
  });
}

export async function failWorkspaceSnapshotStart(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  allocationId: string,
  reason: WorkspaceSnapshotFailureReason,
  detail: string
): Promise<void> {
  await failSnapshotCreation(platform, owners, allocationId, {
    step: 'restore',
    detail,
    subtype: 'workspace_snapshot_start_failed',
    workspaceRecovery: { db, reason },
  });
}

/** End the current launch before retrying with a new allocation and credential. Runs in the queue. */
export async function failPendingWorkspaceRestore(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  state: AllocationState,
  reason: SnapshotStartFailureReason
): Promise<boolean> {
  if (state.kind !== 'creating' && state.kind !== 'starting') return false;
  const disk = pendingWorkspaceRestore(db, state.allocationId);
  if (!disk) return false;
  if (
    reason === 'transient' &&
    disk.restore.attempt === 1 &&
    (await routeRetryAllowed(owners.routes.context(state)))
  ) {
    writeWorkspaceSnapshotAllocation(db, {
      ...disk,
      restore: { ...disk.restore, retryAfterStop: true },
    });
    await notifyPreparingRoutes(owners.routes.context(state), {
      step: 'restore',
      detail: 'Waiting for the failed sandbox to stop',
    });
  } else {
    await failWorkspaceRestoreRoutes(db, owners, state, disk, reason);
  }
  await platform.dispatch({
    type: 'snapshot-cleanup',
    allocationId: disk.allocationId,
    at: Date.now(),
  });
  return true;
}

export async function failWorkspaceRestoreRoutes(
  db: SnapshotStartDatabase,
  owners: Pick<SnapshotStartOwners, 'routes'>,
  state: AllocationState,
  disk: NonNullable<ReturnType<typeof pendingWorkspaceRestore>>,
  reason: SnapshotStartFailureReason
): Promise<void> {
  writeWorkspaceSnapshotRecovery(db, disk, reason, {
    value: { ...disk.restore, retryAfterStop: undefined },
  });
  const ctx = owners.routes.context(state);
  await notifyPreparingRoutes(ctx, {
    step: 'restore',
    detail: snapshotStartFailure(
      { source: 'workspace', capturedAt: disk.restore.selected.capturedAt },
      reason
    ).detail,
  });
  for (const route of await listRoutes(db)) {
    if (route.state === 'preparing')
      await failCurrentAttempt(
        ctx,
        route.sessionId,
        route.attemptId,
        'workspace_setup_failed',
        'workspace_snapshot_start_failed',
        'workspace_snapshot_start_failed'
      );
  }
}

export async function failEnvironmentSnapshotRequired(
  platform: Platform,
  owners: SnapshotStartOwners,
  allocationId: string,
  block: EnvironmentSnapshotBlock
): Promise<void> {
  await failSnapshotCreation(platform, owners, allocationId, {
    step: ENVIRONMENT_SNAPSHOT_STEP,
    detail: block.detail,
    subtype: 'environment_snapshot_required',
    logFields: {
      source: 'environment',
      failureStage: 'environment_selection',
      reason: block.reason,
      environmentId: block.environmentId,
      buildId: block.buildId ?? undefined,
    },
  });
}

export async function failEnvironmentSnapshotUnusable(
  platform: Platform,
  owners: SnapshotStartOwners,
  allocationId: string,
  error: EnvironmentSnapshotUnusableError
): Promise<void> {
  await failSnapshotCreation(platform, owners, allocationId, {
    step: 'sandbox_create',
    detail: error.detail,
    subtype: 'environment_snapshot_required',
    logFields: {
      source: 'environment',
      failureStage: 'environment_selection',
      reason: error.reason,
      environmentId: error.environmentId,
    },
  });
}

export async function failSnapshotStart(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  allocationId: string,
  error: SnapshotStartFailureError
): Promise<void> {
  if (error.source === 'workspace') {
    await failSnapshotCreation(platform, owners, allocationId, {
      step: 'restore',
      detail: error.detail,
      subtype: 'workspace_snapshot_start_failed',
      workspaceRecovery: { db, reason: error.reason },
    });
    return;
  }
  const block = error.environmentBlock ?? {
    reason: 'environment_snapshot_start_failed',
    detail: error.detail,
    environmentId: '',
    buildId: null,
  };
  await failSnapshotCreation(platform, owners, allocationId, {
    step: ENVIRONMENT_SNAPSHOT_STEP,
    detail: block.detail,
    subtype: 'environment_snapshot_required',
    logFields: {
      ...error.diagnostic,
      failureReason: error.diagnostic?.reason,
      reason: block.reason,
      environmentId: block.environmentId,
      buildId: block.buildId ?? undefined,
    },
  });
}

/**
 * A wrapper connected while a snapshot launch was in flight, and the provider
 * then reported the image. The preparing routes fail with the snapshot's
 * reason and the allocation stops, so the next start selects the snapshot again
 * instead of continuing on the image. Runs on the serial queue.
 */
export async function failConnectedSnapshotMiss(
  platform: Platform,
  db: SnapshotStartDatabase,
  owners: SnapshotStartOwners,
  state: AllocationState,
  selection: SnapshotStartSelection,
  reason: SnapshotStartFailureReason
): Promise<void> {
  const failure = snapshotStartFailure(selection, reason);
  const ctx = owners.routes.context(state);
  if (failure.source === 'workspace' && state.allocationId !== null) {
    recordWorkspaceSnapshotRecovery(db, state.allocationId, reason, { value: undefined });
  }
  const step = failure.source === 'workspace' ? 'restore' : ENVIRONMENT_SNAPSHOT_STEP;
  const detail = failure.environmentBlock?.detail ?? failure.detail;
  await notifyPreparingRoutes(ctx, { step, detail });
  for (const route of await listRoutes(db)) {
    if (route.state !== 'preparing') continue;
    await onRouteFailed(
      ctx,
      route.sessionId,
      'workspace_setup_failed',
      failure.source === 'workspace'
        ? 'workspace_snapshot_start_failed'
        : 'environment_snapshot_required',
      true
    );
  }
  await platform.dispatch({
    type: 'stop-requested',
    at: Date.now(),
    reason: 'workspace_setup_failed',
  });
}

async function notifySnapshotStartStep(
  platform: Platform,
  owners: SnapshotStartOwners,
  allocationId: string,
  step: 'restore' | typeof ENVIRONMENT_SNAPSHOT_STEP | 'sandbox_create',
  detail: string
): Promise<void> {
  await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    if (state.kind !== 'creating' || state.allocationId !== allocationId) return;
    await notifyPreparingRoutes(owners.routes.context(state), { step, detail });
  });
}

type WorkspaceSnapshotDisk = NonNullable<ReturnType<typeof readWorkspaceSnapshotAllocation>>;

function writeWorkspaceSnapshotRecovery(
  db: SnapshotStartDatabase,
  disk: WorkspaceSnapshotDisk,
  reason: string,
  restore?: { value: WorkspaceSnapshotDisk['restore'] }
): void {
  writeWorkspaceSnapshotAllocation(db, {
    ...disk,
    ...(restore !== undefined ? { restore: restore.value } : {}),
    recovery: { allocationId: disk.allocationId, reason, failedAt: Date.now() },
  });
}

function recordWorkspaceSnapshotRecovery(
  db: SnapshotStartDatabase,
  allocationId: string,
  reason: string,
  restore?: { value: WorkspaceSnapshotDisk['restore'] }
): void {
  const disk = readWorkspaceSnapshotAllocation(db);
  if (disk?.allocationId !== allocationId) return;
  writeWorkspaceSnapshotRecovery(db, disk, reason, restore);
}

type SnapshotCreationFailure = {
  step: 'restore' | typeof ENVIRONMENT_SNAPSHOT_STEP | 'sandbox_create';
  detail: string;
  subtype: ControlPlaneWorkspaceFailureSubtype;
  workspaceRecovery?: { db: SnapshotStartDatabase; reason: string };
  logFields?: ControlDiagnosticFields;
};

/**
 * Records workspace restore recovery, notifies preparing routes, fails the
 * creating attempt's routes, and logs the blocked snapshot in one serialized
 * queue turn. Workspace recovery is recorded whenever the disk allocation
 * matches; route notification and creation failure apply only while that
 * allocation is still the creating attempt.
 */
async function failSnapshotCreation(
  platform: Platform,
  owners: SnapshotStartOwners,
  allocationId: string,
  failure: SnapshotCreationFailure
): Promise<void> {
  await platform.enqueue(async () => {
    if (failure.workspaceRecovery !== undefined) {
      recordWorkspaceSnapshotRecovery(
        failure.workspaceRecovery.db,
        allocationId,
        failure.workspaceRecovery.reason
      );
    }
    const state = await owners.allocation.read();
    if (state.kind === 'creating' && state.allocationId === allocationId) {
      await notifyPreparingRoutes(owners.routes.context(state), {
        step: failure.step,
        detail: failure.detail,
      });
      await owners.routes.failCreationNow(
        allocationId,
        false,
        'workspace_setup_failed',
        failure.subtype
      );
    }
    if (failure.logFields !== undefined) {
      logControlDiagnostic('snapshot_start_blocked', {
        sandboxId: platform.sandboxId,
        allocationId,
        ...failure.logFields,
      });
    }
  });
}
