import { useQuery, type UseQueryResult } from '@tanstack/react-query';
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
  const explicit = viewerAttempt !== undefined;
  // A bare useUser() inside UtsSessionProvider follows the provider's browser session
  // instead of owning a separate ['user'] cache entry. External callers (including the
  // provider itself, which passes an explicit attempt) keep the existing query contract.
  const active = uts !== null && !explicit;
  const attempt = explicit ? viewerAttempt : uts === null ? undefined : (uts.viewerAttempt ?? null);
  // While the session check has not settled, a bare UTS caller may still read the
  // SSR seed from ['user'] without ever fetching it. Once retired, the seed is ignored.
  const seedReadOnly = active && attempt === null;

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

  if (!active) return query;

  if (attempt !== null) {
    return query;
  }

  if (uts.status === 'unauthenticated') {
    return withDerivedState(query, { status: 'success', data: null });
  }

  const seedVisible = uts.checkSettled === false && uts.seedRetired !== true;
  if (seedVisible && query.data !== undefined) {
    return query;
  }

  return withDerivedState(query, { status: 'pending', data: undefined });
}
