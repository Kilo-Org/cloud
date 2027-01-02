/** React Query hooks for managing cloud agent repository environments. */
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  environmentRepositoryMembers,
  type EnvironmentRepositoryFilter,
  type EnvironmentRepositoryMember,
  type EnvironmentRepositorySelection,
  type EnvironmentResponse,
  type EnvironmentSecretChange,
  type EnvironmentSummary,
} from '@kilocode/cloud-agent-profile';
import type { EnvironmentBuildLogs } from '@cloud-agent-shared/environment-build-status';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';

export type { EnvironmentResponse, EnvironmentSecretChange, EnvironmentSummary };

/** One repository of an environment, as the settings UI shows it. */
export type EnvironmentMemberResponse = EnvironmentRepositoryMember;

export { environmentRepositoryMembers as environmentMembers };

/** The selected repository, in the shape the picker and dialog need. */
export type EnvironmentRepository = EnvironmentRepositorySelection;

// Never fetched: the query is disabled until a repository is selected.
const NO_REPOSITORY: EnvironmentRepositoryFilter = { platform: 'github', fullName: '' };

type UseEnvironmentsOptions = {
  organizationId?: string;
  repository: EnvironmentRepository | undefined;
  enabled?: boolean;
};

export function useCloudAgentEnvironments(options: UseEnvironmentsOptions) {
  const { organizationId, repository, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.cloudEnvironments.list.queryOptions(
      {
        organizationId,
        repository: repository ?? NO_REPOSITORY,
      },
      {
        enabled: enabled && !!repository,
        staleTime: 30_000,
      }
    )
  );
}

/**
 * The environments that match the selected repository. `matches` is undefined
 * while loading and after a failed load; `isLoading` tells them apart. The same
 * repository may match several environments.
 */
export function useRepositoryEnvironments(options: UseEnvironmentsOptions): {
  matches: EnvironmentSummary[] | undefined;
  isLoading: boolean;
} {
  const { data, isLoading } = useCloudAgentEnvironments(options);
  return { matches: data, isLoading };
}

type UseEnvironmentOptions = {
  organizationId?: string;
  enabled?: boolean;
};

/** Every environment for the owner, across repositories (settings view). */
export function useCloudAgentEnvironmentsForOwner(options: UseEnvironmentOptions) {
  const trpc = useTRPC();
  const { organizationId, enabled = true } = options;

  return useQuery(
    trpc.cloudEnvironments.listAll.queryOptions({ organizationId }, { enabled, staleTime: 30_000 })
  );
}

export function useCloudAgentEnvironment(
  environmentId: string | null,
  options: UseEnvironmentOptions = {}
) {
  const { organizationId, enabled = true } = options;
  const trpc = useTRPC();

  return useQuery(
    trpc.cloudEnvironments.get.queryOptions(
      { organizationId, environmentId: environmentId ?? '' },
      {
        enabled: enabled && !!environmentId,
        staleTime: 30_000,
      }
    )
  );
}

export function useCloudAgentEnvironmentMutations() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.cloudEnvironments.list.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.cloudEnvironments.listAll.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.cloudEnvironments.get.queryKey() }),
      // A saved change bumps the configuration revision the build detail shows.
      queryClient.invalidateQueries({
        queryKey: trpc.cloudEnvironments.buildStatus.queryKey(),
      }),
    ]);
  };

  const createEnvironment = useMutation(
    trpc.cloudEnvironments.create.mutationOptions({ onSuccess: invalidate })
  );
  const updateEnvironment = useMutation(
    trpc.cloudEnvironments.update.mutationOptions({ onSuccess: invalidate })
  );
  const deleteEnvironment = useMutation(
    trpc.cloudEnvironments.delete.mutationOptions({ onSuccess: invalidate })
  );

  return { createEnvironment, updateEnvironment, deleteEnvironment };
}

const BUILD_POLL_MS = 3_000;
const BUILD_LOG_WINDOW = 500;
const BUILD_LOGS_QUERY_KEY = [['cloudEnvironments', 'buildLogs']] as const;

function withBuildLogsViewerKey<TKey extends readonly unknown[]>(
  queryKey: TKey,
  viewerScopeKey: string
): TKey {
  return [...queryKey, viewerScopeKey] as unknown as TKey;
}

function clearBuildLogsQueries(
  queryClient: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  keepViewerScopeKey?: string
): void {
  const predicate = keepViewerScopeKey
    ? (query: { queryKey: readonly unknown[] }) =>
        query.queryKey.length < 3 ||
        query.queryKey[query.queryKey.length - 1] !== keepViewerScopeKey
    : undefined;
  const filters = {
    queryKey: BUILD_LOGS_QUERY_KEY,
    ...(predicate ? { predicate } : {}),
  };
  void queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
}

function mergeBuildLogs(
  cached: EnvironmentBuildLogs,
  latest: EnvironmentBuildLogs
): EnvironmentBuildLogs {
  const linesBySeq = new Map<number, EnvironmentBuildLogs['lines'][number]>();
  for (const line of cached.lines) linesBySeq.set(line.seq, line);
  for (const line of latest.lines) linesBySeq.set(line.seq, line);
  return {
    ...latest,
    lines: [...linesBySeq.values()].sort((a, b) => a.seq - b.seq).slice(-BUILD_LOG_WINDOW),
  };
}

/**
 * Snapshot build status for one environment. It polls only while `poll` is set
 * (the detail is open) and a build is active, so an idle environment costs no
 * requests.
 */
export function useEnvironmentBuildStatus(
  environmentId: string | null,
  options: UseEnvironmentOptions & { poll?: boolean } = {}
) {
  const { organizationId, enabled = true, poll = false } = options;
  const trpc = useTRPC();
  return useQuery(
    trpc.cloudEnvironments.buildStatus.queryOptions(
      { organizationId, environmentId: environmentId ?? '' },
      {
        enabled: enabled && !!environmentId,
        staleTime: 10_000,
        refetchInterval: query => (poll && query.state.data?.activeBuild ? BUILD_POLL_MS : false),
      }
    )
  );
}

/**
 * The latest retained build output. The log, not the build status, decides when
 * to stop: a build that finishes between status polls would otherwise freeze
 * at the lines fetched before it ended, leaving the failure tail unread.
 */
export function useEnvironmentBuildLogs(
  environmentId: string | null,
  buildId: string | null,
  options: UseEnvironmentOptions & { live?: boolean } = {}
) {
  const { organizationId, enabled = true, live = false } = options;
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const viewer = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const viewerId = viewer.kiloUserId ?? viewer.id;
  const viewerSession = utsStatus?.viewerSession ?? null;
  const identityReset = utsStatus?.identityReset ?? 0;
  const resolvedViewerScopeKey =
    viewer.status === 'authenticated' && viewerId
      ? `${viewerId}:${viewerSession ?? 'none'}:${identityReset}`
      : null;
  const lastViewerScopeKeyRef = useRef<string | null>(null);
  if (resolvedViewerScopeKey !== null) lastViewerScopeKeyRef.current = resolvedViewerScopeKey;
  // A transiently unavailable viewer read keeps the last resolved scope so cached build logs
  // survive instead of being treated as a sign-out or viewer switch.
  const viewerScopeKey =
    resolvedViewerScopeKey ??
    (viewer.status === 'authenticated' ? lastViewerScopeKeyRef.current : null);
  const hasViewerIdentity = viewerScopeKey !== null;
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const clearedAfterPeerNoticeRef = useRef(false);
  const peerNoticeIdentityRef = useRef<string | null | undefined>(undefined);
  const currentViewerIdentityRef = useRef<string>('signed-out');
  currentViewerIdentityRef.current = viewerScopeKey ?? 'signed-out';
  useEffect(() => {
    if (!peerSignedOut) {
      clearedAfterPeerNoticeRef.current = false;
      return;
    }
    if (resolvedViewerScopeKey === null) {
      clearedAfterPeerNoticeRef.current = true;
      return;
    }
    if (
      clearedAfterPeerNoticeRef.current ||
      peerNoticeIdentityRef.current !== resolvedViewerScopeKey
    ) {
      peerNoticeIdentityRef.current = undefined;
      clearedAfterPeerNoticeRef.current = false;
      setPeerSignedOut(false);
    }
  }, [peerSignedOut, resolvedViewerScopeKey]);
  const effectiveViewerScopeKey =
    hasViewerIdentity && !peerSignedOut ? (viewerScopeKey ?? 'signed-out') : 'signed-out';
  const input = useMemo(
    () => ({ organizationId, environmentId: environmentId ?? '', buildId: buildId ?? '' }),
    [organizationId, environmentId, buildId]
  );
  const baseQueryOptions = trpc.cloudEnvironments.buildLogs.queryOptions(input);
  const scopedQueryKey = useMemo(
    () => withBuildLogsViewerKey(baseQueryOptions.queryKey, effectiveViewerScopeKey),
    [baseQueryOptions.queryKey, effectiveViewerScopeKey]
  );
  const active = enabled && !!environmentId && !!buildId && hasViewerIdentity && !peerSignedOut;
  const previousViewerScopeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousViewerScopeRef.current;
    previousViewerScopeRef.current = effectiveViewerScopeKey;
    if (previous !== undefined && previous !== effectiveViewerScopeKey) {
      clearBuildLogsQueries(
        queryClient,
        hasViewerIdentity && !peerSignedOut ? effectiveViewerScopeKey : undefined
      );
    }
  }, [effectiveViewerScopeKey, hasViewerIdentity, peerSignedOut, queryClient]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      clearBuildLogsQueries(queryClient);
      peerNoticeIdentityRef.current = currentViewerIdentityRef.current;
      setPeerSignedOut(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queryClient]);

  return useQuery({
    ...baseQueryOptions,
    queryKey: scopedQueryKey,
    enabled: active,
    refetchInterval: query => {
      if (!active) return false;
      if (query.state.data?.complete === true) return false;
      return live || query.state.data !== undefined ? BUILD_POLL_MS : false;
    },
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<EnvironmentBuildLogs>(scopedQueryKey);
      if (!cached || cached.buildId !== input.buildId) {
        return trpcClient.cloudEnvironments.buildLogs.query(input, { signal });
      }
      const cachedNextCursor = cached.nextCursor;
      const latest = await trpcClient.cloudEnvironments.buildLogs.query(
        { ...input, cursor: cachedNextCursor },
        { signal }
      );
      const current = queryClient.getQueryData<EnvironmentBuildLogs>(scopedQueryKey);
      if (
        !current ||
        current.buildId !== input.buildId ||
        current.nextCursor !== cachedNextCursor
      ) {
        // The scoped cache entry was evicted or replaced while the cursor page was in flight,
        // so the delta cannot be committed as the complete log. Skip the reload when this
        // request was aborted, such as by the eviction's own cancellation.
        if (signal.aborted) {
          throw Object.assign(new Error('Environment build logs request aborted'), {
            name: 'AbortError',
          });
        }
        return trpcClient.cloudEnvironments.buildLogs.query(input, { signal });
      }
      return mergeBuildLogs(current, latest);
    },
  });
}

/**
 * Build/Refresh and Cancel. A Build request keeps its request id until the
 * server answers, so a retry after a lost response cannot start a second build.
 */
export function useEnvironmentBuildMutations() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Survives re-renders: a retried Build after a lost response reuses its id.
  const pendingRequestIds = useRef(new Map<string, string>()).current;

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.cloudEnvironments.buildStatus.queryKey(),
      }),
      queryClient.invalidateQueries({ queryKey: trpc.cloudEnvironments.buildLogs.queryKey() }),
    ]);
  };

  const buildMutation = useMutation(
    trpc.cloudEnvironments.build.mutationOptions({ onSettled: invalidate })
  );
  const cancelBuild = useMutation(
    trpc.cloudEnvironments.cancelBuild.mutationOptions({ onSettled: invalidate })
  );

  const requestBuild = async (input: {
    organizationId?: string;
    environmentId: string;
    expectedRevision: number;
  }) => {
    const key = `${input.environmentId}:${input.expectedRevision}`;
    const requestId = pendingRequestIds.get(key) ?? crypto.randomUUID();
    pendingRequestIds.set(key, requestId);
    const result = await buildMutation.mutateAsync({ ...input, requestId });
    pendingRequestIds.delete(key);
    return result;
  };

  return { requestBuild, isRequesting: buildMutation.isPending, cancelBuild };
}
