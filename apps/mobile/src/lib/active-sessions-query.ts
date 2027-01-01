/**
 * The shared `activeSessions.list` query.
 *
 * Lives apart from `active-sessions-live-sync-mount.tsx` on purpose: the mount
 * module owns app-wide native side effects (the socket lease and the app-owned
 * needs-input notification, which loads expo-router and expo-notifications) and
 * is imported only by the `(app)` layout, while this query is consumed by every
 * Agents list surface. Keeping the query out of the mount keeps those native
 * modules off the list screens' import graph.
 */

import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { refreshActiveSessionsWithFallback } from '@/lib/active-sessions-live-sync';
import {
  buildActiveSessionsTrayInput,
  type CachedActiveSessionsData,
} from '@/lib/active-sessions-live';
import { useAuth } from '@/lib/auth/auth-context';
import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type UseAgentSessionsOptions } from '@/lib/agent-session-queries';
import { useOrganization } from '@/lib/organization-context';
import { captureActiveSessionsQueryRefresh, fenceActiveSessionsQuery } from '@/lib/query-client';
import { useTRPC } from '@/lib/trpc';

type ActiveSessionsQueryOptions<T> = UseAgentSessionsOptions & {
  /**
   * Narrow the observer's `data` to a focused value. The selector runs inside
   * React Query's observer against the full cached payload and never mutates
   * or narrows the shared query cache. When provided, notifications are
   * limited to `data` changes, so unrelated cache updates that select the same
   * value do not re-render the consumer.
   */
  select?: (data: CachedActiveSessionsData) => T;
};

function identity<T>(value: T): T {
  return value;
}

/** Shared active query for the live-only and combined hooks. */
export function useActiveSessions<T = CachedActiveSessionsData>(
  options?: ActiveSessionsQueryOptions<T>
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { hasSession, isLoading, isSigningOut, authEpoch } = useAuth();
  const { isLoaded } = useOrganization();
  const canRead =
    hasSession &&
    !isLoading &&
    !isSigningOut &&
    isLoaded &&
    options?.enabled !== false &&
    !isSignOutActive();
  const input = useMemo(
    () => buildActiveSessionsTrayInput(options?.organizationId),
    [options?.organizationId]
  );
  const queryKey = useMemo(() => trpc.activeSessions.list.queryKey(input), [trpc, input]);
  const queryOptions = trpc.activeSessions.list.queryOptions(input, {
    // The floor poll is owned by `useActiveSessionsFloorPoll` in the live-sync
    // mount, scoped to the routes whose UI reads the cache: every tab (the tab
    // layout renders the Agents needs-input badge from it on all of them) plus
    // the share sheet. Socket writes remain the instant CLI path. React Query
    // must not poll here: its fetch path notifies every mounted observer on
    // every successful fetch, which is what re-rendered every live row on a
    // timer.
    refetchInterval: false,
    enabled: canRead,
  });
  const queryFn = queryOptions.queryFn;
  const select = options?.select;
  const active = useQuery({
    ...queryOptions,
    queryFn:
      queryFn &&
      fenceActiveSessionsQuery(queryFn, () => isCurrentAuthEpoch(authEpoch) && !isSignOutActive()),
    select: select ?? (identity as (data: CachedActiveSessionsData) => T),
    ...(select === undefined ? {} : { notifyOnChangeProps: ['data'] as const }),
  });
  const scope = useMemo(() => ({ queryKey, canRead, authEpoch }), [queryKey, canRead, authEpoch]);
  const currentScope = useRef<typeof scope | null>(scope);
  currentScope.current = scope;
  useEffect(() => {
    currentScope.current = scope;
    return () => {
      currentScope.current = null;
    };
  }, [scope]);

  const refetch = async (): Promise<boolean> => {
    const isCurrentScope = () =>
      canRead &&
      currentScope.current === scope &&
      isCurrentAuthEpoch(authEpoch) &&
      !isSignOutActive();
    if (!isCurrentScope()) {
      return false;
    }
    const refresh = captureActiveSessionsQueryRefresh(queryClient, queryKey);
    const accepted = await refreshActiveSessionsWithFallback(queryKey, {
      isCurrent: () => isCurrentScope() && refresh.isCurrent(),
      fallback: async () => {
        await active.refetch();
      },
    });
    return accepted && isCurrentScope() && refresh.hasAcceptedResult();
  };
  return { ...active, queryKey, canRead, authEpoch, refetch };
}
