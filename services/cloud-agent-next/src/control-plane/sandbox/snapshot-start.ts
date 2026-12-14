import { withTimeout } from '@kilocode/worker-utils';
import { isContainersLaunchInterrupted } from '../../sandbox-containers/launch-interrupted.js';
import { DEADLINE_MS } from '../../sandbox-control/deadlines.js';
import { diagnosticCause, logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  snapshotStartsDuringCreate,
  type ProviderAdapter,
  type ProviderLaunchOptions,
  type ProviderLaunchResult,
  type ProviderStartupCommand,
} from '../../sandbox-control/provider.js';
import { providerFailureReason } from '../../sandbox-control/provider-failure.js';
import {
  snapshotStartFailureIsPermanent,
  type SnapshotStartFailureReason,
} from '../../sandbox-control/snapshots.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { AllocationState, SandboxTimers } from './allocation.js';
import {
  ENVIRONMENT_SNAPSHOT_MESSAGES,
  environmentSnapshotStartBlock,
  type EnvironmentLaunchCandidate,
  type EnvironmentSnapshotBlock,
} from './environment-snapshot-launch.js';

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

type SnapshotRetryStep = 'restore' | 'environment_snapshot';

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
        return {
          result: withTimeout(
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
            ),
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
      if (workspaceRestoreRequiresHello) {
        const providerFailure = providerFailureReason(error);
        if (providerFailure !== undefined && providerFailure !== 'sandbox_lost') {
          logAttempt('failed', providerFailure);
          throw error;
        }
      }
      failure = {
        failureStage: timedOut ? 'launch_deadline' : 'provider_rejection',
        reason: timedOut ? 'launch_deadline' : 'provider_rejected',
        errorName: error instanceof Error ? diagnosticCause(error.name) : 'unknown',
        cause: error instanceof Error ? diagnosticCause(error.message) : 'unknown',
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
    const retryStep = source === 'workspace' ? 'restore' : 'environment_snapshot';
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
