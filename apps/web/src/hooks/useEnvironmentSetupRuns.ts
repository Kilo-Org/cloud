'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  isAgentActiveSetupRunStatus,
  isOpenSetupRunStatus,
  type OpenSetupRunSummary,
} from '@kilocode/cloud-agent-profile';
import { useTRPC } from '@/lib/trpc/utils';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';
import type { SetupRunCompact } from '@/lib/cloud-agent/environment-setup/read';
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
  consumeSeeded?: (queryKey: readonly unknown[]) => boolean;
}) {
  const queryClient = useQueryClient();
  const baseQueryFn = params.base.queryFn;
  const consumeSeeded = params.consumeSeeded;
  return useQuery<FullEnvelope<T>>({
    queryKey: params.queryKey,
    enabled: params.enabled,
    queryFn: async context => {
      if (typeof baseQueryFn !== 'function') throw new Error('Missing setup-run query function');
      if (consumeSeeded?.(context.queryKey)) {
        const seeded = queryClient.getQueryData<FullEnvelope<T>>(context.queryKey);
        if (seeded) return seeded;
      }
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
  const queryClient = useQueryClient();
  const enabled = options.enabled !== false && !!cloudAgentSessionId;
  const live = options.liveState ?? UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  const input = {
    organizationId: options.organizationId,
    cloudAgentSessionId: cloudAgentSessionId ?? '',
  };
  const scopeKey = `${options.organizationId ?? ''}:${cloudAgentSessionId ?? ''}`;
  const compactBase = trpc.cloudEnvironments.setupRuns.getBySessionCompact.queryOptions(input);
  const withCompactBase =
    trpc.cloudEnvironments.setupRuns.getBySessionWithCompact.queryOptions(input);
  const fullBase = trpc.cloudEnvironments.setupRuns.getBySession.queryOptions(input);

  const [settledKey, setSettledKey] = useState<string | null>(null);
  const initialSettled = settledKey === scopeKey;
  const liveRef = useRef(live);
  liveRef.current = live;
  const seededFullKeys = useRef(new Set<string>());

  // The combined initial read fetches the full run and compact token together,
  // so the first load never waits on a sequential compact-then-full waterfall.
  const withCompactQuery = useQuery({
    ...withCompactBase,
    enabled: enabled && live.available && !initialSettled,
    staleTime: Infinity,
    queryFn: async context => {
      const baseQueryFn = withCompactBase.queryFn;
      if (typeof baseQueryFn !== 'function') {
        throw new Error('Missing setup-run with-compact query function');
      }
      const liveAtRequest = liveRef.current;
      const result = (await baseQueryFn(context as never)) as {
        run: SetupRunResponse | null;
        compact: {
          id: string;
          status: SetupRunResponse['status'];
          draftEnvironmentId: string | null;
          targetEnvironmentId: string | null;
          publishedEnvironmentId: string | null;
          cloudAgentSessionId: string | null;
          token: string;
        } | null;
      };
      if (queryClient.getQueryData(compactBase.queryKey) === undefined) {
        queryClient.setQueryData(compactBase.queryKey, result.compact);
      }
      if (result.compact) {
        const effectiveLive = liveAtRequest.available
          ? liveAtRequest
          : UNAVAILABLE_SETUP_RUN_LIVE_STATE;
        const keyPart = setupRunFullFetchKeyPart({
          live: effectiveLive,
          compactToken: result.compact.token,
        });
        const fullKey = [...fullBase.queryKey, keyPart];
        if (queryClient.getQueryData(fullKey) === undefined) {
          queryClient.setQueryData(fullKey, { scopeKey, data: result.run });
        }
        seededFullKeys.current.add(JSON.stringify(fullKey));
      }
      return result;
    },
  });

  useEffect(() => {
    if (!enabled || !live.available) return;
    if (withCompactQuery.isSuccess) {
      setSettledKey(scopeKey);
    }
  }, [enabled, live.available, scopeKey, withCompactQuery.isSuccess]);

  useEffect(() => {
    seededFullKeys.current.clear();
  }, [scopeKey]);

  const compactQuery = useQuery(
    trpc.cloudEnvironments.setupRuns.getBySessionCompact.queryOptions(input, {
      enabled: enabled && live.available && initialSettled && withCompactQuery.isSuccess,
      staleTime: POLL_INTERVAL_MS,
      refetchInterval: query =>
        live.available && isAgentActive(query.state.data?.status) ? POLL_INTERVAL_MS : false,
    })
  );
  // A failed compact read behaves like an unavailable live stream: the full
  // read takes over with its own remote polling so the setup card still loads.
  const compactLive = live.available && withCompactQuery.isSuccess && !compactQuery.isError;
  const compactSettled =
    withCompactQuery.isError ||
    (withCompactQuery.isSuccess && (compactQuery.isSuccess || compactQuery.isError));
  const compactLoaded =
    !live.available || withCompactQuery.isError || (initialSettled && compactSettled);
  const compactAbsent = compactLive && compactQuery.isSuccess && compactQuery.data === null;
  const compactToken =
    compactLive && compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;
  const fullEnabled =
    enabled && compactLoaded && !compactAbsent && (compactToken !== null || !compactLive);
  const effectiveLive = compactLive ? live : UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  const keyPart = setupRunFullFetchKeyPart({ live: effectiveLive, compactToken });
  const fullQueryKey = [...fullBase.queryKey, keyPart];
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: fullQueryKey,
    scopeKey,
    enabled: fullEnabled,
    refetchInterval: data =>
      setupRunFullQueryRefetchInterval({
        liveAvailable: effectiveLive.available,
        status: data?.status,
      }),
    consumeSeeded: queryKey => {
      const key = JSON.stringify(queryKey);
      if (!seededFullKeys.current.has(key)) return false;
      seededFullKeys.current.delete(key);
      return true;
    },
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
  const queryClient = useQueryClient();
  const enabled = options.enabled !== false && !!environmentId;
  const input = { organizationId: options.organizationId, environmentId: environmentId ?? '' };
  const scopeKey = `${options.organizationId ?? ''}:${environmentId ?? ''}`;
  const compactBase =
    trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryOptions(input);
  const withCompactBase =
    trpc.cloudEnvironments.setupRuns.listForEnvironmentWithCompact.queryOptions(input);
  const fullBase = trpc.cloudEnvironments.setupRuns.listForEnvironment.queryOptions(input);

  const [settledKey, setSettledKey] = useState<string | null>(null);
  const initialSettled = settledKey === scopeKey;
  const seededFullKeys = useRef(new Set<string>());

  const withCompactQuery = useQuery({
    ...withCompactBase,
    enabled: enabled && !initialSettled,
    staleTime: Infinity,
    queryFn: async context => {
      const baseQueryFn = withCompactBase.queryFn;
      if (typeof baseQueryFn !== 'function') {
        throw new Error('Missing setup-run list with-compact query function');
      }
      const result = (await baseQueryFn(context as never)) as {
        runs: SetupRunResponse[];
        compact: { token: string; runs: SetupRunCompact[] };
      };
      if (queryClient.getQueryData(compactBase.queryKey) === undefined) {
        queryClient.setQueryData(compactBase.queryKey, result.compact);
      }
      const fullKey = [...fullBase.queryKey, setupRunListFetchKeyPart(result.compact.token)];
      if (queryClient.getQueryData(fullKey) === undefined) {
        queryClient.setQueryData(fullKey, { scopeKey, data: result.runs });
      }
      seededFullKeys.current.add(JSON.stringify(fullKey));
      return result;
    },
  });

  useEffect(() => {
    if (!enabled) return;
    if (withCompactQuery.isSuccess) {
      setSettledKey(scopeKey);
    }
  }, [enabled, scopeKey, withCompactQuery.isSuccess]);

  useEffect(() => {
    seededFullKeys.current.clear();
  }, [scopeKey]);

  const compactQuery = useQuery(
    trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryOptions(input, {
      enabled: enabled && initialSettled && withCompactQuery.isSuccess,
      staleTime: POLL_INTERVAL_MS,
      refetchInterval: query =>
        query.state.data?.runs.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
    })
  );
  const compactFailed = withCompactQuery.isError || compactQuery.isError;
  const compactSettled = compactQuery.isSuccess || compactQuery.isError;
  const compactLoaded =
    withCompactQuery.isError || (initialSettled && withCompactQuery.isSuccess && compactSettled);
  const compactToken = compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;
  const fullQueryKey = [
    ...fullBase.queryKey,
    compactFailed ? 'remote' : setupRunListFetchKeyPart(compactToken),
  ];
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: fullQueryKey,
    scopeKey,
    enabled: enabled && compactLoaded && (compactToken !== null || compactFailed),
    refetchInterval: data =>
      compactFailed && data?.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
    consumeSeeded: queryKey => {
      const key = JSON.stringify(queryKey);
      if (!seededFullKeys.current.has(key)) return false;
      seededFullKeys.current.delete(key);
      return true;
    },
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
        trpc.cloudEnvironments.setupRuns.getBySessionWithCompact.queryKey(),
        trpc.cloudEnvironments.setupRuns.listForEnvironment.queryKey(),
        trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryKey(),
        trpc.cloudEnvironments.setupRuns.listForEnvironmentWithCompact.queryKey(),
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
