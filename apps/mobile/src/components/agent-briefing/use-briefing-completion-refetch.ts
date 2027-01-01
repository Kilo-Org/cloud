import { useEffect, useRef, useState } from 'react';

/**
 * Refetches briefing report data once per report generation while the screen is
 * active and online, and schedules a single bounded retry on failure.
 *
 * Coordination invariants:
 * - Completion refetch is deduplicated per `${reportId}:${reportDataUpdatedAt}`
 *   generation and only runs when active, online, and neither isFetching nor
 *   reportFetching is in flight.
 * - A failed or throwing refetch schedules at most one 15-second retry timer.
 *   When it fires, it clears the dedup marker and increments completionRetryToken
 *   so the next effect pass retries the same generation.
 * - Unmount clears any pending retry timer; mounted checks prevent state updates
 *   or further retries after unmount.
 */
export function useBriefingCompletionRefetch({
  reportId,
  reportDataUpdatedAt,
  active,
  offline,
  isFetching,
  reportFetching,
  refetchReport,
}: {
  readonly reportId: string;
  readonly reportDataUpdatedAt: number;
  readonly active: boolean;
  readonly offline: boolean;
  readonly isFetching: boolean;
  readonly reportFetching: boolean;
  readonly refetchReport: () => Promise<{ isSuccess: boolean }>;
}) {
  const completionRefetchedFor = useRef<string | null>(null);
  const completionRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const [completionRetryToken, setCompletionRetryToken] = useState(0);

  // Track mount state and clear any pending retry timer on unmount.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (completionRetryTimer.current !== null) {
        clearTimeout(completionRetryTimer.current);
        completionRetryTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // Only refetch while active, online, and when no poll/query fetch is in flight.
    if (!active || offline || isFetching || reportFetching) {
      return;
    }
    const generation = `${reportId}:${reportDataUpdatedAt}`;
    // Deduplicate completion refetches per report generation.
    if (completionRefetchedFor.current === generation) {
      return;
    }
    completionRefetchedFor.current = generation;
    // Schedule at most one 15-second retry after a failed or throwing refetch.
    const retry = () => {
      if (!mounted.current || completionRetryTimer.current !== null) {
        return;
      }
      completionRetryTimer.current = setTimeout(() => {
        completionRetryTimer.current = null;
        // Clear the dedup marker so the token bump can retry this generation.
        completionRefetchedFor.current = null;
        if (mounted.current) {
          setCompletionRetryToken(token => token + 1);
        }
      }, 15_000);
    };
    const run = async () => {
      try {
        const result = await refetchReport();
        if (!result.isSuccess) {
          retry();
        }
      } catch {
        retry();
      }
    };
    void run();
  }, [
    active,
    completionRetryToken,
    isFetching,
    offline,
    refetchReport,
    reportDataUpdatedAt,
    reportFetching,
    reportId,
  ]);
}
