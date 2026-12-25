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
  isLoading: boolean;
  isError: boolean;
};

/**
 * Derive the state from the `listFindings` counters the server computes with
 * `canStartAnalysis` (`runningCount < concurrencyLimit` is exactly `allowed`).
 *
 * A failed read is reported before a loading one so a retryable error never
 * masquerades as a spinner, and absent counters under a settled read stay
 * `loading`: the client has no authoritative count, so it must not offer the
 * action.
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
  const { runningCount, concurrencyLimit } = capacity;
  if (runningCount === undefined || concurrencyLimit === undefined) {
    return 'loading';
  }
  return runningCount < concurrencyLimit ? 'available' : 'full';
}

export type SecurityFindingsPagesCapacityInput = {
  pages?:
    | readonly {
        runningCount?: number | undefined;
        concurrencyLimit?: number | undefined;
      }[]
    | undefined;
  isLoading: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
};

/**
 * Derive capacity from the `listFindings` pages the findings list already
 * fetched, using the most recent page's counters (pages are appended in order
 * and trimmed from the oldest end once the retention bound is exceeded).
 *
 * A failed page-one refetch surfaces as `error`, while a failed next-page
 * fetch keeps the counters from the delivered pages so pagination never turns
 * into a false capacity-blocking notice.
 */
export function getSecurityFindingsPagesCapacityState({
  pages,
  isLoading,
  isError,
  isFetchNextPageError,
}: SecurityFindingsPagesCapacityInput): SecurityAnalysisCapacityState {
  const lastPage = pages?.at(-1);
  return getSecurityAnalysisCapacityState({
    runningCount: lastPage?.runningCount,
    concurrencyLimit: lastPage?.concurrencyLimit,
    isLoading,
    isError: isError && !isFetchNextPageError,
  });
}

export type SecurityFindingsPagesPollInput = {
  pages?: SecurityFindingsPagesCapacityInput['pages'];
  hasError: boolean;
};

/**
 * How often the findings list refetches its own pages while the owner is at the
 * limit. The list derives the capacity notice from those pages, so it also
 * carries the bounded refresh the removed capacity probe used to provide: poll
 * only while the latest delivered page reports `full`, and stop on a failed
 * read so the notice's explicit Retry owns recovery instead of a silent loop.
 */
export function getSecurityFindingsPagesRefetchInterval({
  pages,
  hasError,
}: SecurityFindingsPagesPollInput): number | false {
  return getSecurityFindingsPagesCapacityState({
    pages,
    isLoading: false,
    isError: hasError,
    isFetchNextPageError: false,
  }) === 'full'
    ? SECURITY_ANALYSIS_CAPACITY_POLL_MS
    : false;
}
