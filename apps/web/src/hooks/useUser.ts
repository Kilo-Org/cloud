import { useQuery } from '@tanstack/react-query';
import type { ClientUser } from '@/lib/user/client-user';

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
  return useQuery({
    queryKey: viewerAttempt === undefined ? ['user'] : ['user', 'browser-session', viewerAttempt],
    enabled: viewerAttempt !== null,
    ...(viewerAttempt !== undefined && { gcTime: 0, refetchOnWindowFocus: false }),
    queryFn: context =>
      fetchUser(
        viewerAttempt === undefined ? undefined : { signal: context.signal, cache: 'no-store' }
      ),
  });
}
