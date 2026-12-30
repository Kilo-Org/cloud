import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { classifyPermission } from '@/lib/code-reviewer-status';
import { type SecurityAgentConfig } from '@/lib/security-agent';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { retryPausedRead, usePausedReadRetry } from '@/lib/query/retry-paused-read';
import {
  getSecurityAnalysisCapacityState,
  SECURITY_ANALYSIS_CAPACITY_POLL_MS,
} from '@/lib/security-analysis-capacity';
import { useTRPC } from '@/lib/trpc';

// Mutation hooks (save config, set enabled, trigger sync, track interaction)
// live in use-security-agent-mutations.ts — split out to stay under the
// 300-line file limit. Re-exported here so existing call sites importing
// from this module are unaffected.
export {
  useSaveSecurityAgentConfig,
  useSetSecurityAgentEnabled,
  useTrackSecurityAgentInteraction,
  useTriggerSecuritySync,
} from '@/lib/hooks/use-security-agent-mutations';

// Personal and org procedures resolve to nominally distinct tRPC option
// types even when structurally identical, so we can't pick between them
// with a ternary and spread the result — we always call both hooks (one
// disabled) and return whichever is active. See use-code-reviewer.ts:32.

export function useSecurityAgentPermissionStatus(scope: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getPermissionStatus.queryOptions(),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getPermissionStatus.queryOptions({
      organizationId: scope,
    }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

export function useSecurityAgentConfig(scope: string): UseQueryResult<SecurityAgentConfig> {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getConfig.queryOptions(),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getConfig.queryOptions({ organizationId: scope }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return (
    isPersonalSecurityScope(scope) ? personal : organization
  ) as UseQueryResult<SecurityAgentConfig>;
}

export function useSecurityAgentRepositories(scope: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getRepositories.queryOptions(),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getRepositories.queryOptions({ organizationId: scope }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

export function useSecurityAgentRepositoryCount(scope: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getRepositoryCount.queryOptions(),
    enabled: options?.enabled !== false && isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getRepositoryCount.queryOptions({ organizationId: scope }),
    enabled: options?.enabled !== false && !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

export function useRetrySecurityAgentSettings(
  scope: string,
  options: { repositories?: 'list' | 'count' } = {}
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
    const keys = isPersonalSecurityScope(scope)
      ? [
          trpc.securityAgent.getPermissionStatus.queryKey(),
          trpc.securityAgent.getConfig.queryKey(),
          repositoriesMode === 'count'
            ? trpc.securityAgent.getRepositoryCount.queryKey()
            : trpc.securityAgent.getRepositories.queryKey(),
        ]
      : [
          trpc.organizations.securityAgent.getPermissionStatus.queryKey({ organizationId: scope }),
          trpc.organizations.securityAgent.getConfig.queryKey({ organizationId: scope }),
          repositoriesMode === 'count'
            ? trpc.organizations.securityAgent.getRepositoryCount.queryKey({
                organizationId: scope,
              })
            : trpc.organizations.securityAgent.getRepositories.queryKey({ organizationId: scope }),
          trpc.organizations.list.queryKey(),
        ];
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
    ? trpc.securityAgent.getRepositories.queryKey()
    : trpc.organizations.securityAgent.getRepositories.queryKey({ organizationId: scope });
  return usePausedReadRetry(queryKey);
}

export function useSecurityAgentDashboardStats(scope: string, repoFullName?: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getDashboardStats.queryOptions({ repoFullName }),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getDashboardStats.queryOptions({
      organizationId: scope,
      repoFullName,
    }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

export function useSecurityAgentLastSyncTime(scope: string, repoFullName?: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getLastSyncTime.queryOptions({ repoFullName }),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getLastSyncTime.queryOptions({
      organizationId: scope,
      repoFullName,
    }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

// Personal scope always has full access; the shared permission classifier owns
// the organization role policy. `organizations.list` is already fetched
// app-wide for the org switcher, so this reuses that cache rather than adding
// a new procedure (mirrors useCanEditReviewer in use-code-reviewer.ts:234).
//
// A real org-scope fetch failure otherwise collapses into the same
// `undefined` role as "still loading" and "genuinely unauthorized", which
// callers used to read as permission-denied. `useSecurityAgentCapability`
// below tells those apart; it's the only exported consumer of this query.
//
// This read comes through the hook that owns the `organizations.list` options.
// One cache entry serves every consumer, and React Query keeps the last
// observer's options for all of them. An observer with defaulted options would
// therefore drop the offline settle for every other consumer while it is
// mounted, and leave their reads paused with no data.
function useSecurityAgentOrgRoleQuery(scope: string) {
  const isPersonal = isPersonalSecurityScope(scope);
  const query = useOrganizationsList({ enabled: !isPersonal });
  if (isPersonal) {
    // The org list is irrelevant to the personal scope, but even a disabled
    // observer surfaces the SHARED cache entry's error state (populated
    // app-wide, e.g. by Profile) — mask it so an organizations.list outage
    // can never block the personal Security Agent.
    return {
      role: undefined,
      error: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: query.refetch,
      hasData: true,
      isPending: false,
      fetchStatus: 'idle' as const,
    };
  }
  return {
    role: query.data?.find(org => org.organizationId === scope)?.role,
    error: query.error,
    isLoading: query.isLoading,
    isError: query.isError,
    isFetching: query.isFetching,
    refetch: query.refetch,
    hasData: query.data !== undefined,
    isPending: query.isPending,
    fetchStatus: query.fetchStatus,
  };
}

// Discriminated capability state for consumers (e.g. audit-report access)
// that must distinguish "still loading"/"failed to load" from "resolved:
// no access" instead of treating an undefined role as permission-denied.
type SecurityAgentCapabilityStatus = 'loading' | 'error' | 'denied' | 'allowed';

export function useSecurityAgentCapability(scope: string) {
  const { role, error, isLoading, isError, isFetching, refetch, hasData, isPending, fetchStatus } =
    useSecurityAgentOrgRoleQuery(scope);
  const permission = classifyPermission({
    isPersonal: isPersonalSecurityScope(scope),
    isLoading,
    isError,
    isFetching,
    hasData,
    role,
    refetch: () => void refetch(),
  });
  const canManage = permission.status === 'ready' && permission.canEdit;
  let status: SecurityAgentCapabilityStatus = 'loading';
  if (permission.status === 'ready') {
    status = permission.canEdit ? 'allowed' : 'denied';
  } else {
    status = permission.status;
  }

  return {
    canManage,
    status,
    /** The unread role list's own error, so a load-failure surface can name its cause. */
    error,
    isLoading,
    isError,
    isFetching,
    /** A role read with no data yet: in flight, or not started. */
    isPending,
    refetch,
    fetchStatus,
  };
}

// Reuses listFindings (status: 'open', limit 1) instead of a dedicated
// procedure — the concurrency numbers ride along on every findings fetch.
// `state` is the derived, single-source answer every action surface reads
// ("still loading" / "failed to load" / "full" / "available"); the raw counts
// and flags stay for callers that need them.
// Pass `enabled: false` when the caller offers no start action: the read polls
// while the owner is at the limit, which no other state needs.
export function useSecurityAnalysisCapacity(
  scope: string,
  enabled = true,
  referenceUpdatedAt?: number
) {
  const trpc = useTRPC();
  const capacityInput = { status: 'open' as const, limit: 1, offset: 0 };
  // While the owner is at the limit nothing on this screen changes when a
  // running analysis finishes, and the list does not poll its own result set —
  // so re-read the counters until a slot frees up, then stop.
  const refetchInterval = (query: {
    state: {
      data?: {
        runningCount?: number;
        concurrencyLimit?: number;
        canStartAnalysis?: boolean;
      };
      error?: unknown;
      dataUpdatedAt?: number;
      errorUpdatedAt?: number;
    };
  }) => {
    if (!enabled) {
      return false;
    }
    const failed = Boolean(query.state.error);
    const runningCount = query.state.data?.runningCount;
    const concurrencyLimit = query.state.data?.concurrencyLimit;
    const canStartAnalysis = query.state.data?.canStartAnalysis;
    const hasCapacityData =
      canStartAnalysis !== undefined ||
      (runningCount !== undefined && concurrencyLimit !== undefined);
    const stamp = failed ? (query.state.errorUpdatedAt ?? 0) : (query.state.dataUpdatedAt ?? 0);
    if (
      (failed || hasCapacityData) &&
      referenceUpdatedAt !== undefined &&
      referenceUpdatedAt > stamp
    ) {
      // A newer delivered findings page supersedes a cached probe answer, so
      // the probe re-reads instead of serving stale counters.
      return SECURITY_ANALYSIS_CAPACITY_POLL_MS;
    }
    // A failed read keeps the last counts, so the full state must not win here:
    // the notice's explicit retry owns recovery, not a silent poll.
    return getSecurityAnalysisCapacityState({
      runningCount,
      concurrencyLimit,
      canStartAnalysis,
      isLoading: false,
      isError: failed,
    }) === 'full'
      ? SECURITY_ANALYSIS_CAPACITY_POLL_MS
      : false;
  };
  const personal = useQuery({
    ...trpc.securityAgent.listFindings.queryOptions(capacityInput),
    enabled: enabled && isPersonalSecurityScope(scope),
    refetchInterval,
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.listFindings.queryOptions({
      organizationId: scope,
      ...capacityInput,
    }),
    enabled: enabled && !isPersonalSecurityScope(scope),
    refetchInterval,
  });
  const active = isPersonalSecurityScope(scope) ? personal : organization;
  const runningCount = active.data?.runningCount;
  const concurrencyLimit = active.data?.concurrencyLimit;
  const canStartAnalysis = active.data?.canStartAnalysis;
  return {
    runningCount,
    concurrencyLimit,
    canStartAnalysis,
    state: getSecurityAnalysisCapacityState({
      runningCount,
      concurrencyLimit,
      canStartAnalysis,
      isLoading: active.isLoading,
      isError: active.isError,
    }),
    isLoading: active.isLoading,
    isError: active.isError,
    dataUpdatedAt: active.dataUpdatedAt,
    errorUpdatedAt: active.errorUpdatedAt,
    refetch: active.refetch,
  };
}
