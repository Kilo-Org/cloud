import { type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

/**
 * Deliberately refetches one paused read and settles its result.
 *
 * An uncached refetch reuses its paused promise, even with `cancelRefetch`
 * (`Query.fetch` returns the running retryer's promise whenever the read is
 * not idle and has no data). Cancel first, then bypass the online manager for
 * this deliberate attempt only: the read either answers or fails instead of
 * waiting for connectivity. The original options go back in `finally`, so a
 * failed attempt cannot leave the forced policy behind; the rejection reaches
 * the caller, which settles it and leaves the read's own error state intact.
 */
export async function retryPausedRead(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query) {
    return;
  }
  const options = query.options;
  await queryClient.cancelQueries({ queryKey, exact: true });
  try {
    await queryClient.query({
      ...options,
      queryKey,
      networkMode: 'always',
      retry: false,
      staleTime: 0,
    });
  } finally {
    query.setOptions(options);
  }
}

/** What a paused-read retry hook hands its screen: the action and its busy state. */
export type PausedReadRetry = {
  /**
   * Runs one deliberate attempt. The returned promise always resolves: the
   * read keeps its own error state, so a still-failing attempt has nobody to
   * reject to, and an unhandled rejection would be the only result.
   */
  retry: () => Promise<void>;
  isRetrying: boolean;
};

/** Multi-read retry state, including whether the last attempt still ended in a failure. */
export type PausedReadsRetry = PausedReadRetry & {
  lastAttemptFailed: boolean;
  clearLastAttemptFailed: () => void;
};

/** Deliberate-retry state for a set of paused reads; `retry` is inert while an attempt runs. */
export function usePausedReadsRetry(getQueryKeys: () => QueryKey[]): PausedReadsRetry {
  const queryClient = useQueryClient();
  // React state cannot arbitrate two taps in the same tick: both closures
  // would read the still-false `isRetrying` and both would start an attempt.
  // The ref is one admission guard checked before the first `await`; the
  // state only mirrors it for the spinner.
  const inFlight = useRef(false);
  const [isRetrying, setIsRetrying] = useState(false);
  // Whether the last deliberate attempt still ended in a failed fetch. The
  // entry screen turns that into a distinguishable "still failing" state: an
  // identical error screen after a retry is indistinguishable from a retry
  // that never ran.
  const [lastAttemptFailed, setLastAttemptFailed] = useState(false);
  const clearLastAttemptFailed = useCallback(() => {
    setLastAttemptFailed(false);
  }, []);
  const retry = useCallback(async () => {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setIsRetrying(true);
    setLastAttemptFailed(false);
    try {
      const attempts = await Promise.allSettled(
        getQueryKeys().map(queryKey => retryPausedRead(queryClient, queryKey))
      );
      // Each query retains its own error; wait for every request to settle
      // before allowing another attempt. The existing tRPC transport bounds
      // request time.
      setLastAttemptFailed(attempts.some(attempt => attempt.status === 'rejected'));
    } finally {
      inFlight.current = false;
      setIsRetrying(false);
    }
  }, [queryClient, getQueryKeys]);
  return { retry, isRetrying, lastAttemptFailed, clearLastAttemptFailed };
}

/** Deliberate-retry state for one read; `retry` is inert while an attempt runs. */
export function usePausedReadRetry(queryKey: QueryKey): PausedReadRetry {
  const getQueryKeys = useCallback(() => [queryKey], [queryKey]);
  const { retry, isRetrying } = usePausedReadsRetry(getQueryKeys);
  return { retry, isRetrying };
}
