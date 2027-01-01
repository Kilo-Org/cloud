import { type QueryClient } from '@tanstack/react-query';

type ForegroundRefreshClient = Pick<QueryClient, 'refetchQueries'>;

/**
 * Refresh an active foreground query only while it is stale or invalidated.
 * Fresh cached entries are left untouched according to their effective
 * `staleTime`, and stale or invalidated entries share one in-flight request.
 */
export function refreshForegroundQueryIfStale(
  queryClient: ForegroundRefreshClient,
  queryKey: readonly unknown[]
): Promise<void> {
  return queryClient.refetchQueries(
    {
      queryKey,
      exact: true,
      type: 'active',
      stale: true,
    },
    { cancelRefetch: false }
  );
}

/**
 * The multi-attempt `NOT_FOUND` retry budget belongs to the initial
 * pending-ingest metadata read only. A foreground or content refresh makes at
 * most one lookup, so a missing session cannot replay that budget on every
 * regain.
 */
export function foregroundMetadataRefreshOptions<T extends { retry?: unknown }>(
  options: T
): Omit<T, 'retry'> & { retry: false } {
  const next: Omit<T, 'retry'> & { retry: false } = { ...options, retry: false };
  return next;
}
