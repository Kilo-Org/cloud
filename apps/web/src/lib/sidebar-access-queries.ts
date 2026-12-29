import type { QueryClient } from '@tanstack/react-query';

/** Most cached account entries kept for each sidebar access check. */
export const SIDEBAR_ACCESS_MAX_ENTRIES_PER_CHECK = 4;

export const SIDEBAR_ACCESS_STALE_TIME = 30_000;
export const SIDEBAR_ACCESS_GC_TIME = 60_000;

export const SIDEBAR_ACCESS_QUERY_OPTIONS = {
  staleTime: SIDEBAR_ACCESS_STALE_TIME,
  gcTime: SIDEBAR_ACCESS_GC_TIME,
  refetchOnMount: true,
} as const;

export type SidebarAccessPrefix = 'userExports' | 'kfactory';

export type SidebarAccessUser =
  | { id?: string | null; google_user_email?: string | null }
  | null
  | undefined;

export function sidebarAccessQueryKey(
  prefix: SidebarAccessPrefix,
  user: SidebarAccessUser,
  workspace?: string
) {
  return workspace === undefined
    ? ([prefix, 'uiAccess', user?.id, user?.google_user_email] as const)
    : ([prefix, 'uiAccess', user?.id, user?.google_user_email, workspace] as const);
}

export function sidebarAccessRootKey(prefix: SidebarAccessPrefix) {
  return [prefix, 'uiAccess'] as const;
}

export type SidebarAccessInvalidationOptions = {
  refetchType?: 'active' | 'inactive' | 'all' | 'none';
  preserveActiveFetching?: boolean;
};

/** Mark every cached sidebar access check stale so the next mount reads fresh access. */
export function invalidateSidebarAccessQueries(
  queryClient: QueryClient | null | undefined,
  options?: SidebarAccessInvalidationOptions
): void {
  if (!queryClient) return;
  const refetch = options?.refetchType === undefined ? {} : { refetchType: options.refetchType };
  const preserveActiveFetching = options?.preserveActiveFetching === true;
  for (const prefix of ['userExports', 'kfactory'] as const) {
    const queryKey = sidebarAccessRootKey(prefix);
    if (preserveActiveFetching) {
      const activeFetching = new Set(
        queryClient
          .getQueryCache()
          .findAll({ queryKey })
          .filter(query => query.getObserversCount() > 0 && query.state.fetchStatus === 'fetching')
      );
      void queryClient.cancelQueries({
        queryKey,
        predicate: query => !activeFetching.has(query),
      });
    } else {
      // Cancel first: an in-flight check that started before the auth transition must not settle
      // afterwards and clear the invalidation with the previous account's access.
      void queryClient.cancelQueries({ queryKey });
    }
    void queryClient.invalidateQueries({ queryKey, ...refetch }, { cancelRefetch: false });
  }
}

/** Evict the oldest inactive entries beyond the per-prefix cap. */
export function pruneSidebarAccessCache(
  queryClient: QueryClient,
  prefix: SidebarAccessPrefix
): void {
  const queries = queryClient.getQueryCache().findAll({ queryKey: sidebarAccessRootKey(prefix) });
  const excess = queries.length - SIDEBAR_ACCESS_MAX_ENTRIES_PER_CHECK;
  if (excess <= 0) return;
  // Skip fetching queries: this runs inside the active query's fetch, and an unmounted sidebar can
  // leave that query unobserved with no timestamp yet, which would otherwise evict itself.
  const inactive = queries
    .filter(query => query.getObserversCount() === 0 && query.state.fetchStatus !== 'fetching')
    .sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt);
  for (const query of inactive.slice(0, excess)) {
    queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
  }
}
