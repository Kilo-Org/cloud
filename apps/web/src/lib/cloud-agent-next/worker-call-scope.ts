import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import {
  logWorkerConnectProcedure,
  statusClassOf,
  type WorkerConnectDestination,
  type WorkerConnectProcedureOutcome,
} from '@kilocode/web-shared/lib/worker-connect-retry';

/**
 * The replay cutoff for a caller that has no whole-call deadline: a connect
 * that failed long after request ingress does not get a second attempt that
 * could outlive the control plane's 15-second window.
 */
export const WORKER_CALL_REPLAY_DEADLINE_MS = CONTROL_PLANE_DEADLINE_MS;

/**
 * A read budget's own abort timer can fire a few milliseconds before the
 * absolute deadline the transport derives from the same window. Treat that
 * narrow band as an expiry so a deadline never reads as an arbitrary error.
 */
export const WORKER_CALL_EXPIRY_TOLERANCE_MS = 50;

/**
 * Per-call budget for one eligible Worker call.
 *
 * `deadlineAt` is an absolute deadline for the whole call: both attempts and
 * the response body. It comes from the caller (the mobile procedure window or
 * the route's existing upstream budget) and never resets at the transport.
 *
 * `replayDeadlineAt` is used only when the caller has no whole-call deadline:
 * the first attempt keeps the response wait it had before, and only the replay
 * is cut at this absolute time.
 */
export type WorkerCallBudget = {
  signal?: AbortSignal;
  deadlineAt?: number;
  replayDeadlineAt?: number;
};

export type WorkerCallScope = {
  destination: WorkerConnectDestination;
  procedure: string;
  budget: WorkerCallBudget;
  retryDispatched: boolean;
};

const storage = new AsyncLocalStorage<WorkerCallScope>();

/** The scope of the outbound call running in this async context, if any. */
export function currentWorkerCallScope(): WorkerCallScope | undefined {
  return storage.getStore();
}

/**
 * Run one eligible Worker call under a scope the outbound transport can read.
 *
 * `httpLink`'s `fetch` callback gets no operation context, so the scope is the
 * only channel that carries the caller's deadline and identity to the
 * transport. It runs the whole procedure call, including its body read, in one
 * async context; the transport creates its per-attempt deadline from
 * `budget.deadlineAt`, never from a fresh clock.
 *
 * The procedure outcome line is written only when this call actually dispatched
 * a replay, and never claims a recovered user turn.
 */
export async function withWorkerCallScope<T>(
  scope: WorkerCallScope,
  work: () => Promise<T>
): Promise<T> {
  let outcome: WorkerConnectProcedureOutcome | undefined;
  try {
    const result = await storage.run(scope, work);
    outcome = { outcome: 'completed' };
    return result;
  } catch (error) {
    outcome = classifyProcedureFailure(scope, error);
    throw error;
  } finally {
    if (scope.retryDispatched && outcome !== undefined) {
      logWorkerConnectProcedure({
        destination: scope.destination,
        procedure: scope.procedure,
        ...outcome,
      });
    }
  }
}

function classifyProcedureFailure(
  scope: WorkerCallScope,
  error: unknown
): WorkerConnectProcedureOutcome {
  const now = Date.now();
  // The absolute deadline wins over the caller signal: a mobile read's budget
  // timer can fire at the same moment as a caller disconnect, and that outcome
  // is an expiry, not a cancellation.
  if (
    scope.budget.deadlineAt !== undefined &&
    now + WORKER_CALL_EXPIRY_TOLERANCE_MS >= scope.budget.deadlineAt
  ) {
    return { outcome: 'expiry' };
  }
  if (
    scope.retryDispatched &&
    scope.budget.replayDeadlineAt !== undefined &&
    now + WORKER_CALL_EXPIRY_TOLERANCE_MS >= scope.budget.replayDeadlineAt
  ) {
    return { outcome: 'expiry' };
  }
  if (scope.budget.signal?.aborted === true) return { outcome: 'cancellation' };

  const { code, httpStatus } = readCloudAgentErrorFields(error);
  if (code !== undefined || httpStatus !== undefined) {
    return {
      outcome: 'error',
      errorKind: 'trpc',
      ...(code === undefined ? {} : { trpcCode: code }),
      ...(httpStatus === undefined ? {} : { statusClass: statusClassOf(httpStatus) }),
    };
  }
  return { outcome: 'error', errorKind: 'transport' };
}
