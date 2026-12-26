/**
 * Client-side view of an owner's analysis capacity.
 *
 * `loading`, `error`, `full` and `available` used to collapse into a single
 * boolean, so a row could only disable its Analyze action without saying why.
 * The state is derived here once and shared by every surface that offers the
 * action (the findings list and the analysis detail panel).
 */
export type SecurityAnalysisCapacityState = 'loading' | 'error' | 'available' | 'full';

/**
 * How often the capacity read repeats while the owner is at the limit. Bounded
 * to the confirmed-full state: a user who stays on the list sees the action
 * re-enable once a running analysis finishes, and a settled or free capacity
 * never polls.
 */
export const SECURITY_ANALYSIS_CAPACITY_POLL_MS = 5000;

export type SecurityAnalysisCapacityCounts = {
  runningCount?: number | undefined;
  concurrencyLimit?: number | undefined;
  /** Server admission decision returned additively by `listFindings`. */
  canStartAnalysis?: boolean | undefined;
  isLoading: boolean;
  isError: boolean;
};

/**
 * Derive the state from the server's `canStartAnalysis` decision, falling back
 * to `runningCount < concurrencyLimit` only when an older server omits it.
 *
 * A failed read is reported before a loading one so a retryable error never
 * masquerades as a spinner, and absent capacity data under a settled read
 * stays `loading`: the client has no authoritative answer, so it must not
 * offer the action.
 */
export function getSecurityAnalysisCapacityState(
  capacity: SecurityAnalysisCapacityCounts
): SecurityAnalysisCapacityState {
  if (capacity.isError) {
    return 'error';
  }
  if (capacity.isLoading) {
    return 'loading';
  }
  if (capacity.canStartAnalysis !== undefined) {
    return capacity.canStartAnalysis ? 'available' : 'full';
  }
  const { runningCount, concurrencyLimit } = capacity;
  if (runningCount === undefined || concurrencyLimit === undefined) {
    return 'loading';
  }
  return runningCount < concurrencyLimit ? 'available' : 'full';
}
