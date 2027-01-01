import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { type QueryKey } from '@tanstack/react-query';
import { useCallback } from 'react';

import { usePausedReadRetry, usePausedReadsRetry } from '@/lib/query/retry-paused-read';
import { useTRPC } from '@/lib/trpc';

// `repositories: false` omits the repository read when the caller never enabled it.
export function useRetrySecurityAgentSettings(
  scope: string,
  options: { repositories?: 'list' | 'count' | false } = {}
) {
  const trpc = useTRPC();
  const repositoriesMode = options.repositories ?? 'list';
  const getQueryKeys = useCallback((): QueryKey[] => {
    const isPersonal = isPersonalSecurityScope(scope);
    const keys: QueryKey[] = isPersonal
      ? [trpc.securityAgent.getPermissionStatus.queryKey(), trpc.securityAgent.getConfig.queryKey()]
      : [
          trpc.organizations.securityAgent.getPermissionStatus.queryKey({ organizationId: scope }),
          trpc.organizations.securityAgent.getConfig.queryKey({ organizationId: scope }),
        ];
    if (repositoriesMode === 'count') {
      keys.push(
        isPersonal
          ? trpc.securityAgent.getRepositoryCount.queryKey()
          : trpc.organizations.securityAgent.getRepositoryCount.queryKey({ organizationId: scope })
      );
    } else if (repositoriesMode === 'list') {
      keys.push(
        isPersonal
          ? trpc.securityAgent.getRepositories.queryKey({ includeDependabotAlerts: false })
          : trpc.organizations.securityAgent.getRepositories.queryKey({
              organizationId: scope,
              includeDependabotAlerts: false,
            })
      );
    }
    if (!isPersonal) {
      keys.push(trpc.organizations.list.queryKey());
    }
    return keys;
  }, [repositoriesMode, scope, trpc]);
  return usePausedReadsRetry(getQueryKeys);
}

// Per-read retry for the one paused surface: the settings config read, vs the
// settings-wide attempt above. It mirrors the query key that read uses.
export function useRetrySecurityAgentConfig(scope: string) {
  const trpc = useTRPC();
  const queryKey = isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getConfig.queryKey()
    : trpc.organizations.securityAgent.getConfig.queryKey({ organizationId: scope });
  return usePausedReadRetry(queryKey);
}

// Per-read retry for the one query the repository picker's banner waits on, vs
// the settings-wide attempt above. It mirrors the query key that read uses.
export function useRetrySecurityAgentRepositories(scope: string) {
  const trpc = useTRPC();
  const queryKey = isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getRepositories.queryKey({ includeDependabotAlerts: false })
    : trpc.organizations.securityAgent.getRepositories.queryKey({
        organizationId: scope,
        includeDependabotAlerts: false,
      });
  return usePausedReadRetry(queryKey);
}
