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
   * reads keep their own error state, so a still-failing attempt has nobody to
   * reject to, and an unhandled rejection would be the only result.
   */
  retry: () => Promise<void>;
  isRetrying: boolean;
};

export type PausedReadsRetry = PausedReadRetry & {
  lastAttemptFailed: boolean;
  clearLastAttemptFailed: () => void;
};

/** Deliberate-retry state for a set of reads; `retry` is inert while an attempt runs. */
export function usePausedReadsRetry(queryKeys: QueryKey[]): PausedReadsRetry {
  const queryClient = useQueryClient();
  // React state cannot arbitrate two taps in the same tick: both closures
  // would read the still-false `isRetrying` and both would start an attempt.
  // The ref is one admission guard checked before the first `await`; the
  // state only mirrors it for the spinner.
  const inFlight = useRef(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [lastAttemptFailed, setLastAttemptFailed] = useState(false);
  const queryKeysRef = useRef(queryKeys);
  queryKeysRef.current = queryKeys;
  const retry = useCallback(async () => {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setIsRetrying(true);
    setLastAttemptFailed(false);
    try {
      const attempts = await Promise.allSettled(
        queryKeysRef.current.map(queryKey => retryPausedRead(queryClient, queryKey))
      );
      // Each query retains its own error; wait for every request to settle
      // before allowing another attempt.
      setLastAttemptFailed(attempts.some(attempt => attempt.status === 'rejected'));
    } catch {
      // Settled here, not rethrown: the queries retain their failures and the
      // screen re-derives its failure branch from them.
    } finally {
      inFlight.current = false;
      setIsRetrying(false);
    }
  }, [queryClient]);
  const clearLastAttemptFailed = useCallback(() => {
    setLastAttemptFailed(false);
  }, []);
  return { retry, isRetrying, lastAttemptFailed, clearLastAttemptFailed };
}

/** Deliberate-retry state for one read; `retry` is inert while an attempt runs. */
export function usePausedReadRetry(queryKey: QueryKey): PausedReadRetry {
  const { retry, isRetrying } = usePausedReadsRetry([queryKey]);
  return { retry, isRetrying };
}
