import {
  type ListFindingsFilters,
  useSecurityFindingsFirstPageRefetch,
} from '@/lib/hooks/use-security-findings';
import { isLaterInfinitePageError } from '@/lib/query/infinite-retention';
import { getSecurityAnalysisCapacityState } from '@/lib/security-analysis-capacity';

type FindingListCapacitySource = {
  data?: { pages: readonly { runningCount?: number; concurrencyLimit?: number }[] };
  isLoading: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
};

type FindingListCapacityOptions = {
  scope: string;
  findings: FindingListCapacitySource;
  filters: ListFindingsFilters;
};

/**
 * Derive the list's capacity from its delivered findings pages.
 */
export function useFindingListCapacity({ scope, findings, filters }: FindingListCapacityOptions) {
  const refetchFindingsFirstPage = useSecurityFindingsFirstPageRefetch(scope, filters);
  const latestPage = findings.data?.pages.at(-1);
  const pageState = getSecurityAnalysisCapacityState({
    runningCount: latestPage?.runningCount,
    concurrencyLimit: latestPage?.concurrencyLimit,
    isLoading: findings.isLoading,
    // A pagination failure or a failed refetch of a later retained page must
    // not clobber the counters the delivered pages carry; only a page-one
    // failure leaves the capacity unknown.
    isError:
      findings.isError &&
      !findings.isFetchNextPageError &&
      !isLaterInfinitePageError(findings.error, filters.offset ?? 0),
  });
  // Retry through the shared reconcile path rather than every retained page.
  const retry = () => refetchFindingsFirstPage();
  return { state: pageState, retry, refetchFirstPage: refetchFindingsFirstPage };
}
