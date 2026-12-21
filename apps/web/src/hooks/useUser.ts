import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useUtsBrowserStatus } from '@/components/auth/uts-browser-status-context';
import type { ClientUser } from '@/lib/user/client-user';

type UserQueryResult = UseQueryResult<ClientUser | null>;
type DerivedUserState =
  | { status: 'pending'; data: undefined }
  | { status: 'success'; data: ClientUser | null };

/**
 * Overrides the result fields that the provider derives from the browser session without
 * spreading TanStack's tracked result (which would read every tracked getter on every render).
 */
function withDerivedState(query: UserQueryResult, state: DerivedUserState): UserQueryResult {
  const pending = state.status === 'pending';
  return new Proxy(query, {
    get(target, prop, receiver) {
      switch (prop) {
        case 'data':
          return state.data;
        case 'status':
          return state.status;
        case 'isPending':
          return pending;
        case 'isSuccess':
          return !pending;
        case 'isError':
        case 'isRefetching':
        case 'isLoadingError':
        case 'isRefetchError':
          return false;
        case 'isLoading':
        case 'isFetching':
          return pending;
        case 'fetchStatus':
          return pending ? 'fetching' : 'idle';
        case 'error':
          return null;
        default:
          return Reflect.get(target, prop, receiver);
      }
    },
  });
}

async function fetchUser(init?: RequestInit): Promise<ClientUser | null> {
  const res = init === undefined ? await fetch('/api/user') : await fetch('/api/user', init);
  if (res.status === 401 || res.status === 403) {
    return null;
  }
  if (!res.ok) {
    throw new Error('Failed to fetch user');
  }
  return res.json() as Promise<ClientUser>;
}

export function useUser(viewerAttempt?: string | null) {
  const uts = useUtsBrowserStatus();
  const queryClient = useQueryClient();
  const explicit = viewerAttempt !== undefined;
  // A bare useUser() inside UtsSessionProvider follows the provider's browser session
  // instead of owning a separate ['user'] cache entry. External callers (including the
  // provider itself, which passes an explicit attempt) keep the existing query contract.
  const active = uts !== null && !explicit;
  const attempt = explicit ? viewerAttempt : uts === null ? undefined : (uts.viewerAttempt ?? null);
  // While the session check has not settled, a bare UTS caller may still read the
  // SSR seed from ['user'] without ever fetching it. Once retired, the seed is ignored.
  const seedReadOnly = active && attempt === null;
  const identityReset = active ? (uts.identityReset ?? 0) : 0;
  const viewerRetained = active ? (uts.viewerRetained ?? true) : true;
  const viewerSession = active ? (uts.viewerSession ?? null) : null;
  const utsStatus = uts?.status;
  const retainedViewer = useRef<{
    user: ClientUser;
    identityReset: number;
    viewerSession: string | null;
  } | null>(null);

  const query = useQuery({
    queryKey:
      seedReadOnly || attempt === undefined ? ['user'] : ['user', 'browser-session', attempt],
    enabled: seedReadOnly ? false : attempt !== null && (attempt !== undefined || uts === null),
    ...(attempt !== undefined && !seedReadOnly && { gcTime: 0, refetchOnWindowFocus: false }),
    queryFn: context =>
      attempt === undefined
        ? fetchUser()
        : fetchUser({ signal: context.signal, cache: 'no-store' }),
  });

  const querySettled = attempt !== null && !query.isPending && query.fetchStatus !== 'fetching';

  useEffect(() => {
    if (!active || utsStatus !== 'authenticated' || !viewerRetained) {
      retainedViewer.current = null;
      return;
    }
    if (
      retainedViewer.current !== null &&
      (retainedViewer.current.identityReset !== identityReset ||
        retainedViewer.current.viewerSession !== viewerSession)
    ) {
      retainedViewer.current = null;
    }
    if (attempt === null) return;
    if (query.data !== undefined) {
      retainedViewer.current =
        query.data === null ? null : { user: query.data, identityReset, viewerSession };
    } else if (querySettled) {
      retainedViewer.current = null;
    }
  }, [
    active,
    attempt,
    identityReset,
    query.data,
    querySettled,
    utsStatus,
    viewerRetained,
    viewerSession,
  ]);

  if (!active) return query;

  if (uts.status === 'unauthenticated') {
    return withDerivedState(query, { status: 'success', data: null });
  }

  // The seed stays visible while the first signed-in session check settles and until the
  // viewer read it triggers answers; once retired, only resolved viewer data or the
  // unauthenticated result above can surface.
  const seedVisible =
    uts.seedRetired !== true &&
    (uts.checkSettled === false || (uts.status === 'authenticated' && viewerRetained));
  const seedData = seedVisible ? queryClient.getQueryData<ClientUser | null>(['user']) : undefined;
  const retained =
    uts.status === 'authenticated' && viewerRetained
      ? retainedViewer.current !== null &&
        retainedViewer.current.identityReset === identityReset &&
        retainedViewer.current.viewerSession === viewerSession
        ? retainedViewer.current.user
        : uts.viewerUser
      : undefined;

  if (attempt !== null) {
    if (query.data !== undefined) {
      return query;
    }
    // A fresh viewer attempt replaces its query entry, and a session revalidation clears the
    // attempt while the check is in flight. Both are non-sign-out transitions: keep the last
    // resolved identity (or the still-visible SSR seed) instead of flashing a loading state.
    if (query.isPending || query.fetchStatus === 'fetching') {
      if (retained !== undefined) {
        return withDerivedState(query, { status: 'success', data: retained });
      }
      if (seedData !== undefined) {
        return withDerivedState(query, { status: 'success', data: seedData });
      }
    }
    return query;
  }

  if (retained !== undefined) {
    return withDerivedState(query, { status: 'success', data: retained });
  }

  if (seedVisible && seedData !== undefined) {
    return withDerivedState(query, { status: 'success', data: seedData });
  }

  return withDerivedState(query, { status: 'pending', data: undefined });
}
