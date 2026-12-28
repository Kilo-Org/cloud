/**
 * Hourly invariant execution: run the stuck-job check once over Axiom and
 * hand its findings to the shared episode runner.
 *
 * The tick stores the last completed check hour in `SignalStateDO` and runs
 * the check again on the first tick of every hour that has not completed,
 * so a skipped or failed hour-boundary tick retries five minutes later
 * instead of waiting for the next hour. `completed` is true only when the
 * query returned a verdict: an unavailable or schema-drifting result
 * completes nothing, so it opens nothing, closes nothing, and is retried on
 * the next tick.
 */
import type { AxiomClient } from './axiom';
import type { SignalFinding } from './detectors';
import {
  evaluateStuckJobs,
  JobCompletionRowSchema,
  STUCK_JOB_LOOKBACK_MINUTES,
  stuckJobApl,
} from './invariants';

const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;

/** Start of the UTC hour containing `nowMs`. */
export function invariantHourStartMs(nowMs: number): number {
  return Math.floor(nowMs / HOUR_MS) * HOUR_MS;
}

/**
 * A check is due when the current hour has not completed yet. Ticks arrive
 * in order, so at most the current hour can be outstanding.
 */
export function isInvariantCheckDue(lastCompletedHourMs: number | null, nowMs: number): boolean {
  return lastCompletedHourMs === null || lastCompletedHourMs < invariantHourStartMs(nowMs);
}

export type InvariantRunResult = {
  findings: SignalFinding[];
  /** True when the query produced a verdict this run. */
  completed: boolean;
  /** `ok`, `violation`, `schema_error`, or `unavailable:<reason>`, for the run log. */
  status: string;
};

/** Run the stuck-job check once. Never throws. */
export async function runInvariantChecks(
  axiomClient: AxiomClient,
  nowMs: number
): Promise<InvariantRunResult> {
  const queried = await axiomClient({
    apl: stuckJobApl(nowMs),
    startMs: nowMs - STUCK_JOB_LOOKBACK_MINUTES * MINUTE_MS,
    endMs: nowMs,
    rowSchema: JobCompletionRowSchema,
    maxRows: 500,
  });
  if (queried.status !== 'ok') {
    return { findings: [], completed: false, status: `unavailable:${queried.reason}` };
  }
  const evaluation = evaluateStuckJobs(queried.rows, nowMs);
  if (evaluation.kind === 'schema_error') {
    return { findings: [], completed: false, status: 'schema_error' };
  }
  return {
    findings: evaluation.findings,
    completed: true,
    status: evaluation.findings.length > 0 ? 'violation' : 'ok',
  };
}
