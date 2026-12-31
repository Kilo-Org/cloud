import { type BriefingSummary as BriefingSummaryPayload } from '@kilocode/app-shared/agent-briefing';
import { useQueries, useQueryClient } from '@tanstack/react-query';

import { briefingAccessDenied, briefingReportMissing } from '@/lib/agent-briefing-state';
import { useTRPC } from '@/lib/trpc';
import { isMissingQueryProcedureError } from '@/lib/trpc-error';

export type SummaryPollState = {
  readonly status: BriefingSummaryPayload['status'] | undefined;
  readonly error: unknown;
  readonly isFetching: boolean;
};

export const EMPTY_SUMMARY_POLL_STATE: SummaryPollState = {
  status: undefined,
  error: undefined,
  isFetching: false,
};

/**
 * Polls the narrow summary status only while the loaded report is still
 * generating. Creating the query once the full report exists lets it read
 * `initialData` when its cache entry is first created, so the freshly fetched
 * report status seeds a fresh 15-second poll window.
 */
export function useSummaryStatusPoll({
  reportId,
  initialStatus,
  initialUpdatedAt,
  active,
  enabled,
}: {
  readonly reportId: string;
  readonly initialStatus: BriefingSummaryPayload['status'] | undefined;
  readonly initialUpdatedAt: number;
  readonly active: boolean;
  readonly enabled: boolean;
}): SummaryPollState {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const queryOptions = trpc.agentBriefing.summaryStatus.queryOptions({ reportId });
  const currentError = active ? queryClient.getQueryState(queryOptions.queryKey)?.error : undefined;
  const pollingAllowed =
    enabled &&
    !briefingAccessDenied(currentError) &&
    !briefingReportMissing(currentError) &&
    !isMissingQueryProcedureError(currentError);
  const options = {
    ...queryOptions,
    enabled: pollingAllowed,
    initialData: { status: initialStatus ?? 'unavailable' },
    initialDataUpdatedAt: initialUpdatedAt,
    staleTime: 15_000,
    refetchInterval: (current: {
      state: { data?: { status?: BriefingSummaryPayload['status'] }; error?: unknown };
    }) => {
      const error = current.state.error;
      if (briefingAccessDenied(error) || briefingReportMissing(error)) {
        return false;
      }
      const status = current.state.data?.status;
      return status === 'pending' || status === 'running' ? 15_000 : false;
    },
    refetchIntervalInBackground: false,
    retry: (failureCount: number, error: unknown) =>
      !briefingReportMissing(error) && !briefingAccessDenied(error) && failureCount < 3,
  };
  const [query] = useQueries<(typeof options)[]>({
    queries: active ? [options] : [],
  });
  if (!query) {
    return EMPTY_SUMMARY_POLL_STATE;
  }
  return {
    status: query.data.status,
    error: query.error,
    isFetching: query.isFetching,
  };
}
