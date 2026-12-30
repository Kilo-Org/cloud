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

function scopedEnvelopeData<T>(envelope: FullEnvelope<T> | undefined, scopeKey: string) {
  return envelope?.scopeKey === scopeKey ? envelope.data : undefined;
}

type QueryResultWithPromise<TData, TError> = UseQueryResult<TData, TError> & {
  promise?: Promise<UseQueryResult<TData, TError>>;
};

function mapQueryResult<TData, TMapped, TError>(
  query: UseQueryResult<TData, TError>,
  map: (data: TData | undefined) => TMapped | undefined
): UseQueryResult<TMapped, TError> {
  const mapResult = (result: UseQueryResult<TData, TError>): UseQueryResult<TMapped, TError> => {
    const refetch = result.refetch;
    const mapped = {
      ...result,
      data: map(result.data),
      refetch: async (...args: Parameters<typeof refetch>) => mapResult(await refetch(...args)),
    } as unknown as QueryResultWithPromise<TMapped, TError>;
    const promise = (result as QueryResultWithPromise<TData, TError>).promise;
    if (promise) {
      mapped.promise = promise.then(resolved => mapResult(resolved));
    }
    return mapped;
  };
  return mapResult(query);
}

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
  // A failed compact read behaves like an unavailable live stream: the full
  // read takes over with its own remote polling so the setup card still loads.
  const compactLive = live.available && !compactQuery.isError;
  const compactLoaded = !live.available || compactQuery.isSuccess || compactQuery.isError;
  const compactAbsent = compactLive && compactQuery.isSuccess && compactQuery.data === null;
  const compactToken =
    compactLive && compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;
  const fullEnabled =
    enabled && compactLoaded && !compactAbsent && (compactToken !== null || !compactLive);
  const effectiveLive = compactLive ? live : UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  const keyPart = setupRunFullFetchKeyPart({ live: effectiveLive, compactToken });
  const fullBase = trpc.cloudEnvironments.setupRuns.getBySession.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [...fullBase.queryKey, keyPart],
    scopeKey,
    enabled: fullEnabled,
    refetchInterval: data =>
      setupRunFullQueryRefetchInterval({
        liveAvailable: effectiveLive.available,
        status: data?.status,
      }),
  });

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!compactLive || !fullEnabled || !fullIsError) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [compactLive, compactQuery.dataUpdatedAt, fullEnabled, fullIsError, refetchFull]);

  if (compactAbsent) {
    return mapQueryResult(
      compactQuery,
      () => null
    ) as unknown as UseQueryResult<SetupRunResponse | null>;
  }
  const result = mapQueryResult(fullQuery, envelope => scopedEnvelopeData(envelope, scopeKey));
  return {
    ...result,
    error: fullQuery.error ?? (compactLive ? compactQuery.error : null),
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
  const compactFailed = compactQuery.isError;
  const compactLoaded = compactQuery.isSuccess || compactFailed;
  const compactToken = compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;
  const fullBase = trpc.cloudEnvironments.setupRuns.listForEnvironment.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [
      ...fullBase.queryKey,
      compactFailed ? 'remote' : setupRunListFetchKeyPart(compactToken),
    ],
    scopeKey,
    enabled: enabled && compactLoaded,
    refetchInterval: data =>
      compactFailed && data?.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
  });

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!enabled || !compactQuery.isSuccess || !fullIsError) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [compactQuery.dataUpdatedAt, compactQuery.isSuccess, enabled, fullIsError, refetchFull]);

  const result = mapQueryResult(fullQuery, envelope => scopedEnvelopeData(envelope, scopeKey));
  return {
    ...result,
    error: fullQuery.error ?? (compactFailed ? null : compactQuery.error),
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
