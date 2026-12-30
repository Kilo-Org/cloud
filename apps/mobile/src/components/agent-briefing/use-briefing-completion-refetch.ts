import { useEffect, useRef, useState } from 'react';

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
    if (!active || offline || isFetching || reportFetching) {
      return;
    }
    const generation = `${reportId}:${reportDataUpdatedAt}`;
    if (completionRefetchedFor.current === generation) {
      return;
    }
    completionRefetchedFor.current = generation;
    const retry = () => {
      if (!mounted.current || completionRetryTimer.current !== null) {
        return;
      }
      completionRetryTimer.current = setTimeout(() => {
        completionRetryTimer.current = null;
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
