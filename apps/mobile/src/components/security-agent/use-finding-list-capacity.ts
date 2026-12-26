import {
  type ListFindingsFilters,
  useSecurityFindingsFirstPageRefetch,
} from '@/lib/hooks/use-security-findings';
import { useSecurityAnalysisCapacity } from '@/lib/hooks/use-security-agent';
import { isLaterInfinitePageError } from '@/lib/query/infinite-retention';
import { getSecurityAnalysisCapacityState } from '@/lib/security-analysis-capacity';

type FindingListCapacitySource = {
  data?: {
    pages: readonly {
      runningCount?: number;
      concurrencyLimit?: number;
      canStartAnalysis?: boolean;
    }[];
  };
  isLoading: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
  dataUpdatedAt: number;
};

type FindingListCapacityOptions = {
  scope: string;
  hasAnalyzableRow: boolean;
  findings: FindingListCapacitySource;
  filters: ListFindingsFilters;
};

/**
 * Derive the list's capacity from its delivered findings pages and keep the
 * one-row capacity probe polling only while the delivered page reports full.
 */
export function useFindingListCapacity({
  scope,
  hasAnalyzableRow,
  findings,
  filters,
}: FindingListCapacityOptions) {
  const refetchFindingsFirstPage = useSecurityFindingsFirstPageRefetch(scope, filters);
  const latestPage = findings.data?.pages.at(-1);
  const pageState = getSecurityAnalysisCapacityState({
    runningCount: latestPage?.runningCount,
    concurrencyLimit: latestPage?.concurrencyLimit,
    canStartAnalysis: latestPage?.canStartAnalysis,
    isLoading: findings.isLoading,
    // A pagination failure or a failed refetch of a later retained page must
    // not clobber the counters the delivered pages carry; only a page-one
    // failure leaves the capacity unknown.
    isError:
      findings.isError &&
      !findings.isFetchNextPageError &&
      !isLaterInfinitePageError(findings.error, filters.offset ?? 0),
  });
  const probeEnabled = hasAnalyzableRow && pageState === 'full';
  const probe = useSecurityAnalysisCapacity(scope, probeEnabled, findings.dataUpdatedAt);
  const probeStamp = probe.isError ? probe.errorUpdatedAt : probe.dataUpdatedAt;
  const probeAnswered =
    probe.isError ||
    probe.canStartAnalysis !== undefined ||
    (probe.runningCount !== undefined && probe.concurrencyLimit !== undefined);
  const state =
    probeEnabled && probeAnswered && probeStamp >= findings.dataUpdatedAt ? probe.state : pageState;
  // Retry only what failed: the probe when it owns the failure, otherwise page
  // one through the shared reconcile path rather than every retained page.
  const retry = () => (probeEnabled ? probe.refetch() : refetchFindingsFirstPage());
  return { state, retry };
}
