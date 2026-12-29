'use client';

import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  isAgentActiveSetupRunStatus,
  isOpenSetupRunStatus,
  type OpenSetupRunSummary,
} from '@kilocode/cloud-agent-profile';
import { useTRPC } from '@/lib/trpc/utils';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';
import {
  setupRunFullFetchKeyPart,
  setupRunListFetchKeyPart,
  UNAVAILABLE_SETUP_RUN_LIVE_STATE,
  type SetupRunLiveState,
} from '@/lib/cloud-agent/environment-setup/live-state';

export type { SetupRunResponse };

type Options = { organizationId?: string; enabled?: boolean };

type SetupRunReadOptions = Options & { liveState?: SetupRunLiveState };

export function isOpenEnvironmentSetupRun(status: SetupRunResponse['status'] | undefined) {
  return status !== undefined && isOpenSetupRunStatus(status);
}

const POLL_INTERVAL_MS = 5000;

/** Poll only while the agent can still change the run; user decisions refresh on mutation. */
function isAgentActive(status: SetupRunResponse['status'] | undefined): boolean {
  return status !== undefined && isAgentActiveSetupRunStatus(status);
}

export function setupRunFullQueryRefetchInterval(input: {
  liveAvailable: boolean;
  status: SetupRunResponse['status'] | undefined;
}): number | false {
  if (input.liveAvailable) return false;
  return isAgentActive(input.status) ? POLL_INTERVAL_MS : false;
}

type FullEnvelope<T> = { scopeKey: string; data: T };

type BaseQueryOptions<T> = {
  queryKey: readonly unknown[];
  queryFn?: ((context: never) => T | Promise<T>) | symbol;
};

function useScopedFullQuery<T>(params: {
  base: BaseQueryOptions<T>;
  queryKey: readonly unknown[];
  scopeKey: string;
  enabled: boolean;
  refetchInterval: (data: T | undefined) => number | false;
}) {
  const baseQueryFn = params.base.queryFn;
  return useQuery<FullEnvelope<T>>({
    queryKey: params.queryKey,
    enabled: params.enabled,
    queryFn: async context => {
      if (typeof baseQueryFn !== 'function') throw new Error('Missing setup-run query function');
      return { scopeKey: params.scopeKey, data: await baseQueryFn(context as never) };
    },
    refetchInterval: query => {
      const envelope = query.state.data;
      if (!envelope || envelope.scopeKey !== params.scopeKey) {
        return params.refetchInterval(undefined);
      }
      return params.refetchInterval(envelope.data);
    },
    placeholderData: previous =>
      previous && previous.scopeKey === params.scopeKey ? previous : undefined,
  });
}

export function useEnvironmentSetupEnabled({ organizationId, enabled = true }: Options = {}) {
  const trpc = useTRPC();
  return useQuery(
    trpc.cloudEnvironments.setupRuns.isEnabled.queryOptions(
      { organizationId },
      { enabled, staleTime: 60_000 }
    )
  );
}

/** Standalone run reads have no live session stream, so they keep full remote polling. */
export function useEnvironmentSetupRun(runId: string | null, options: Options = {}) {
  const trpc = useTRPC();
  return useQuery(
    trpc.cloudEnvironments.setupRuns.get.queryOptions(
      { organizationId: options.organizationId, runId: runId ?? '' },
      {
        enabled: options.enabled !== false && !!runId,
        refetchInterval: query =>
          isAgentActive(query.state.data?.status) ? POLL_INTERVAL_MS : false,
      }
    )
  );
}

export function useEnvironmentSetupRunBySession(
  cloudAgentSessionId: string | null,
  options: SetupRunReadOptions = {}
): UseQueryResult<SetupRunResponse | null> {
  const trpc = useTRPC();
  const enabled = options.enabled !== false && !!cloudAgentSessionId;
  const live = options.liveState ?? UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  const input = {
    organizationId: options.organizationId,
    cloudAgentSessionId: cloudAgentSessionId ?? '',
  };
  const scopeKey = `${options.organizationId ?? ''}:${cloudAgentSessionId ?? ''}`;

  const compactQuery = useQuery(
    trpc.cloudEnvironments.setupRuns.getBySessionCompact.queryOptions(input, {
      enabled: enabled && live.available,
      refetchInterval: query =>
        live.available && isAgentActive(query.state.data?.status) ? POLL_INTERVAL_MS : false,
    })
  );
  const compactLoaded = !live.available || compactQuery.isSuccess;
  const compactAbsent = live.available && compactQuery.isSuccess && compactQuery.data === null;
  const compactToken =
    live.available && compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;
  const fullEnabled =
    enabled && compactLoaded && !compactAbsent && (compactToken !== null || !live.available);
  const keyPart = setupRunFullFetchKeyPart({ live, compactToken });
  const fullBase = trpc.cloudEnvironments.setupRuns.getBySession.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [...fullBase.queryKey, keyPart],
    scopeKey,
    enabled: fullEnabled,
    refetchInterval: data =>
      setupRunFullQueryRefetchInterval({ liveAvailable: live.available, status: data?.status }),
  });

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!live.available || !fullEnabled || !fullIsError) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [compactQuery.dataUpdatedAt, fullEnabled, fullIsError, live.available, refetchFull]);

  if (compactAbsent) {
    return { ...compactQuery, data: null } as unknown as UseQueryResult<SetupRunResponse | null>;
  }
  const envelope = fullQuery.data;
  const data = envelope?.scopeKey === scopeKey ? envelope.data : undefined;
  return {
    ...fullQuery,
    data,
    error: fullQuery.error ?? (live.available ? compactQuery.error : null),
  } as unknown as UseQueryResult<SetupRunResponse | null>;
}

export function useEnvironmentSetupRunsForEnvironment(
  environmentId: string | null,
  options: Options = {}
): UseQueryResult<SetupRunResponse[]> {
  const trpc = useTRPC();
  const enabled = options.enabled !== false && !!environmentId;
  const input = { organizationId: options.organizationId, environmentId: environmentId ?? '' };
  const scopeKey = `${options.organizationId ?? ''}:${environmentId ?? ''}`;

  const compactQuery = useQuery(
    trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryOptions(input, {
      enabled,
      refetchInterval: query =>
        query.state.data?.runs.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
    })
  );
  const compactLoaded = compactQuery.isSuccess;
  const compactToken = compactLoaded ? (compactQuery.data?.token ?? null) : null;
  const fullBase = trpc.cloudEnvironments.setupRuns.listForEnvironment.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [...fullBase.queryKey, setupRunListFetchKeyPart(compactToken)],
    scopeKey,
    enabled: enabled && compactLoaded,
    refetchInterval: () => false,
  });

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!enabled || !compactLoaded || !fullIsError) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [compactLoaded, compactQuery.dataUpdatedAt, enabled, fullIsError, refetchFull]);

  const envelope = fullQuery.data;
  const data = envelope?.scopeKey === scopeKey ? envelope.data : undefined;
  return {
    ...fullQuery,
    data,
    error: fullQuery.error ?? compactQuery.error,
  } as unknown as UseQueryResult<SetupRunResponse[]>;
}

export function useOpenEnvironmentSetupRuns(options: Options = {}) {
  const trpc = useTRPC();
  const enabled = options.enabled !== false;
  return useQuery(
    trpc.cloudEnvironments.setupRuns.listOpen.queryOptions(
      { organizationId: options.organizationId },
      {
        enabled,
        refetchInterval: query =>
          enabled && query.state.data?.some(run => isAgentActive(run.status))
            ? POLL_INTERVAL_MS
            : false,
      }
    )
  );
}

export function openSetupRunEnvironmentIds(
  runs: readonly OpenSetupRunSummary[] | undefined
): Set<string> {
  const ids = new Set<string>();
  for (const run of runs ?? []) {
    if (!isOpenSetupRunStatus(run.status)) continue;
    if (run.draftEnvironmentId) ids.add(run.draftEnvironmentId);
    if (run.targetEnvironmentId) ids.add(run.targetEnvironmentId);
    if (run.publishedEnvironmentId) ids.add(run.publishedEnvironmentId);
  }
  return ids;
}

export function useEnvironmentSetupRunMutations() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await Promise.all(
      [
        trpc.cloudEnvironments.setupRuns.get.queryKey(),
        trpc.cloudEnvironments.setupRuns.getCompact.queryKey(),
        trpc.cloudEnvironments.setupRuns.getBySession.queryKey(),
        trpc.cloudEnvironments.setupRuns.getBySessionCompact.queryKey(),
        trpc.cloudEnvironments.setupRuns.listForEnvironment.queryKey(),
        trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryKey(),
        trpc.cloudEnvironments.setupRuns.listOpen.queryKey(),
        trpc.cloudEnvironments.list.queryKey(),
        trpc.cloudEnvironments.listAll.queryKey(),
        trpc.cloudEnvironments.get.queryKey(),
        trpc.cloudEnvironments.buildStatus.queryKey(),
      ].map(queryKey => queryClient.invalidateQueries({ queryKey }))
    );
  };
  return {
    start: useMutation(
      trpc.cloudEnvironments.setupRuns.start.mutationOptions({ onSuccess: invalidate })
    ),
    resolveSecretRequests: useMutation(
      trpc.cloudEnvironments.setupRuns.resolveSecretRequests.mutationOptions({
        onSuccess: invalidate,
      })
    ),
    resolveNetworkRequests: useMutation(
      trpc.cloudEnvironments.setupRuns.resolveNetworkRequests.mutationOptions({
        onSuccess: invalidate,
      })
    ),
    publish: useMutation(
      trpc.cloudEnvironments.setupRuns.publish.mutationOptions({ onSuccess: invalidate })
    ),
    revert: useMutation(
      trpc.cloudEnvironments.setupRuns.revert.mutationOptions({ onSuccess: invalidate })
    ),
    cancel: useMutation(
      trpc.cloudEnvironments.setupRuns.cancel.mutationOptions({ onSuccess: invalidate })
    ),
    resume: useMutation(
      trpc.cloudEnvironments.setupRuns.resume.mutationOptions({ onSuccess: invalidate })
    ),
    buildSnapshot: useMutation(
      trpc.cloudEnvironments.setupRuns.buildSnapshot.mutationOptions({ onSuccess: invalidate })
    ),
  };
}
