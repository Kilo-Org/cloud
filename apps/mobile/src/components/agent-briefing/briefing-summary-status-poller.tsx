import { type BriefingSummary as BriefingSummaryPayload } from '@kilocode/app-shared/agent-briefing';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { briefingAccessDenied, briefingReportMissing } from '@/lib/agent-briefing-state';
import { useTRPC } from '@/lib/trpc';

export type SummaryPollState = {
  readonly generation: string;
  readonly status: BriefingSummaryPayload['status'] | undefined;
  readonly error: unknown;
  readonly isFetching: boolean;
};

export const EMPTY_SUMMARY_POLL_STATE: SummaryPollState = {
  generation: '',
  status: undefined,
  error: undefined,
  isFetching: false,
};

/**
 * Polls the narrow summary status only while the loaded report is still
 * generating. Mounting this component only after the full report exists lets
 * the query read `initialData` when its cache entry is first created, so the
 * freshly fetched report status seeds a fresh 15-second poll window.
 */
export function SummaryStatusPoller({
  reportId,
  generation,
  initialStatus,
  initialUpdatedAt,
  enabled,
  onState,
}: {
  readonly reportId: string;
  readonly generation: string;
  readonly initialStatus: BriefingSummaryPayload['status'];
  readonly initialUpdatedAt: number;
  readonly enabled: boolean;
  readonly onState: (state: SummaryPollState) => void;
}) {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.agentBriefing.summaryStatus.queryOptions({ reportId }),
    enabled,
    initialData: { status: initialStatus },
    initialDataUpdatedAt: initialUpdatedAt,
    staleTime: 15_000,
    refetchInterval: current => {
      const error = current.state.error;
      if (briefingAccessDenied(error) || briefingReportMissing(error)) {
        return false;
      }
      const status = current.state.data?.status;
      return status === 'pending' || status === 'running' ? 15_000 : false;
    },
    refetchIntervalInBackground: false,
    retry: (failureCount, error) =>
      !briefingReportMissing(error) && !briefingAccessDenied(error) && failureCount < 3,
  });
  const status = query.data.status;
  const error = query.error;
  const isFetching = query.isFetching;
  useEffect(() => {
    onState({ generation, status, error, isFetching });
  }, [error, generation, isFetching, onState, status]);
  return null;
}
