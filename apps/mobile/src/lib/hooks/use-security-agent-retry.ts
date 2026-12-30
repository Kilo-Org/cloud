import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { retryPausedRead, usePausedReadRetry } from '@/lib/query/retry-paused-read';
import { useTRPC } from '@/lib/trpc';

// `repositories: false` omits the repository read when the caller never enabled it.
export function useRetrySecurityAgentSettings(
  scope: string,
  options: { repositories?: 'list' | 'count' | false } = {}
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [isRetrying, setIsRetrying] = useState(false);
  // Whether the last deliberate attempt still ended in a failed fetch. The
  // entry screen turns that into a distinguishable "still failing" state: an
  // identical error screen after a retry is indistinguishable from a retry
  // that never ran.
  const [lastAttemptFailed, setLastAttemptFailed] = useState(false);
  const repositoriesMode = options.repositories ?? 'list';
  const retry = async () => {
    if (isRetrying) {
      return;
    }
    setIsRetrying(true);
    setLastAttemptFailed(false);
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
    const attempts = await Promise.allSettled(
      keys.map(queryKey => retryPausedRead(queryClient, queryKey))
    );
    // Each query retains its own error; wait for every request to settle before
    // allowing another attempt. The existing tRPC transport bounds request time.
    setLastAttemptFailed(attempts.some(attempt => attempt.status === 'rejected'));
    setIsRetrying(false);
  };
  const clearLastAttemptFailed = useCallback(() => {
    setLastAttemptFailed(false);
  }, []);
  return { retry, isRetrying, lastAttemptFailed, clearLastAttemptFailed };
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
