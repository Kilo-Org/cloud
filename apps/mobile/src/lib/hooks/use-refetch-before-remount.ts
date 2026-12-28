import { withDeadline } from '@kilocode/event-service';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { isReconcilableInfiniteQuery, reconcileFirstPage } from '@/lib/query/infinite-retention';

/**
 * Bound on a recovery refetch. A read that cannot settle (a query paused while
 * the device has no usable connection) must not leave Retry spinning: the
 * remount happens when the deadline lands and the refetch continues in the
 * background.
 */
const RECOVERY_REFETCH_DEADLINE_MS = 10_000;

/**
 * Recover the reads under one prefix without bursting the cache.
 *
 * - Inactive entries (the unmounted screen, other organizations, stale filter
 *   variants) are evicted without a request. The remounted screen then reads
 *   fresh instead of replaying a poisoned cached payload, and no unmounted
 *   screen is fetched; the crashed screen's own entry is inactive because it
 *   unmounted with the throw.
 * - Active infinite queries with cached pages reconcile page one only, so Retry
 *   does not fan out over every retained page.
 * - Every other enabled active query (standard reads, and infinite reads with no
 *   cached pages yet) is refetched. Disabled reads and reads outside the prefix
 *   are left alone.
 */
async function recoverQueryPrefix(
  queryClient: QueryClient,
  queryKey: readonly unknown[]
): Promise<void> {
  const activeInfiniteKeys = queryClient
    .getQueryCache()
    .findAll({ queryKey })
    .filter(
      query =>
        query.observers.length > 0 && !query.isDisabled() && isReconcilableInfiniteQuery(query)
    )
    .map(query => query.queryKey);

  // A disabled active query still has an observer, and its cache entry is
  // kept so it can fetch when it is enabled; only unobserved entries go.
  queryClient.removeQueries({
    queryKey,
    type: 'inactive',
    predicate: query => query.getObserversCount() === 0,
  });

  await Promise.all([
    ...activeInfiniteKeys.map(key => reconcileFirstPage(queryClient, key)),
    queryClient.refetchQueries({
      queryKey,
      type: 'active',
      predicate: query => !query.isDisabled() && !isReconcilableInfiniteQuery(query),
    }),
  ]);
}

/**
 * The recovery action a render-error fallback offers: refresh the active reads
 * of the failed screen, then remount it.
 *
 * Refreshing first is what recovers a cached-payload failure. Bumping the
 * remount in the same tick would mount the fresh boundary against the very
 * cached payload that just threw, so it would throw again and pin the fallback
 * through the refetch. Only the given prefixes are touched, so a failure on one
 * screen never bursts the rest of the app's cache. Inactive entries under those
 * prefixes are evicted without fetching, and active infinite queries reconcile
 * page one instead of refetching every retained page.
 *
 * Shared by the tab stack boundary and the authenticated screen boundary so the
 * two recoveries keep one contract.
 */
export function useRefetchBeforeRemount(
  queryPrefixes: readonly (readonly unknown[])[],
  remount: () => void
) {
  const queryClient = useQueryClient();
  const [isRetrying, setIsRetrying] = useState(false);

  const retry = useCallback(() => {
    setIsRetrying(true);
    void (async () => {
      try {
        await withDeadline(RECOVERY_REFETCH_DEADLINE_MS, async () => {
          await Promise.all(
            queryPrefixes.map(queryKey => recoverQueryPrefix(queryClient, queryKey))
          );
        });
      } catch {
        // A read that cannot settle inside the deadline must not leave Retry
        // spinning; the remount still rebinds the screen to its reads.
      } finally {
        setIsRetrying(false);
        remount();
      }
    })();
  }, [queryClient, queryPrefixes, remount]);

  return { retry, isRetrying };
}
