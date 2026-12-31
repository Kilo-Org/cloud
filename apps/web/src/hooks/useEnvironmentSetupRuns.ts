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

type CompactRunSnapshot = {
  id: string;
  status: SetupRunResponse['status'];
  draftEnvironmentId: string | null;
  targetEnvironmentId: string | null;
  publishedEnvironmentId: string | null;
  cloudAgentSessionId: string | null;
  token: string;
};

type CompactSessionSnapshot = CompactRunSnapshot | null;
type CompactListSnapshot = { token: string; runs: CompactRunSnapshot[] };

function compactRunFromResponse(run: SetupRunResponse): CompactRunSnapshot | null {
  if (run.compactToken === undefined) return null;
  return {
    id: run.id,
    status: run.status,
    draftEnvironmentId: run.draftEnvironmentId,
    targetEnvironmentId: run.targetEnvironmentId,
    publishedEnvironmentId: run.publishedEnvironmentId,
    cloudAgentSessionId: run.cloudAgentSessionId,
    token: run.compactToken,
  };
}

function compactSessionSeed(
  data: SetupRunResponse | null | undefined
): CompactSessionSnapshot | undefined {
  if (data === undefined) return undefined;
  if (data === null) return null;
  return compactRunFromResponse(data) ?? undefined;
}

function compactListFingerprint(runs: readonly Pick<CompactRunSnapshot, 'id' | 'token'>[]): string {
  return runs.flatMap(run => [run.id, run.token]).join('\u001f');
}

function compactListSeed(
  data: readonly SetupRunResponse[] | undefined
): CompactListSnapshot | undefined {
  if (data === undefined) return undefined;
  const runs: CompactRunSnapshot[] = [];
  for (const response of data) {
    const run = compactRunFromResponse(response);
    if (!run) return undefined;
    runs.push(run);
  }
  return { token: compactListFingerprint(runs), runs };
}

function responseListFingerprint(runs: readonly SetupRunResponse[]): string | null {
  const tokens: Array<{ id: string; token: string }> = [];
  for (const run of runs) {
    if (run.compactToken === undefined) return null;
    tokens.push({ id: run.id, token: run.compactToken });
  }
  return compactListFingerprint(tokens);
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

  const [fullKeyState, setFullKeyState] = useState<{ scopeKey: string; token: string | null }>(
    () => ({ scopeKey, token: null })
  );
  const [compactFailedState, setCompactFailedState] = useState<{
    scopeKey: string;
    failed: boolean;
  }>(() => ({ scopeKey, failed: false }));
  const [compactAbsentState, setCompactAbsentState] = useState<{
    scopeKey: string;
    absent: boolean;
  }>(() => ({ scopeKey, absent: false }));
  const [initialSettledState, setInitialSettledState] = useState<{
    scopeKey: string;
    settled: boolean;
  }>(() => ({ scopeKey, settled: false }));
  const fullKeyToken = fullKeyState.scopeKey === scopeKey ? fullKeyState.token : null;
  const compactFailed = compactFailedState.scopeKey === scopeKey && compactFailedState.failed;
  const compactAbsentCached = compactAbsentState.scopeKey === scopeKey && compactAbsentState.absent;
  const initialSettled = initialSettledState.scopeKey === scopeKey && initialSettledState.settled;
  // A failed compact read behaves like an unavailable live stream: the full
  // read takes over with its own remote polling so the setup card still loads.
  const effectiveLive = live.available && !compactFailed ? live : UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  const keyPart = setupRunFullFetchKeyPart({ live: effectiveLive, compactToken: fullKeyToken });
  const fullBase = trpc.cloudEnvironments.setupRuns.getBySession.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [...fullBase.queryKey, keyPart],
    scopeKey,
    enabled: enabled && !compactAbsentCached,
    refetchInterval: data =>
      setupRunFullQueryRefetchInterval({
        liveAvailable: effectiveLive.available,
        status: data?.status,
      }),
  });
  const fullData = scopedEnvelopeData(fullQuery.data, scopeKey);

  const initialFullSettled = initialSettled || fullQuery.isSuccess || fullQuery.isError;
  const compactReady = enabled && live.available && initialFullSettled;
  // Only seed compact polling from a settled full response; cached or
  // placeholder data may be stale while a fresh full read is still in flight.
  const compactSeed =
    fullQuery.isSuccess && !fullQuery.isPlaceholderData && !fullQuery.isFetching
      ? compactSessionSeed(fullData)
      : undefined;
  const compactOptions = trpc.cloudEnvironments.setupRuns.getBySessionCompact.queryOptions(input, {
    enabled: compactReady,
    staleTime: POLL_INTERVAL_MS,
    initialData: compactSeed,
    refetchInterval: query =>
      live.available && isAgentActive(query.state.data?.status) ? POLL_INTERVAL_MS : false,
  });
  const compactQuery = useQuery({
    ...compactOptions,
    queryKey: compactReady
      ? compactOptions.queryKey
      : ([...compactOptions.queryKey, 'pending'] as unknown as typeof compactOptions.queryKey),
  });

  const compactLive = live.available && !compactQuery.isError;
  const compactAbsent = compactLive && compactQuery.isSuccess && compactQuery.data === null;
  const compactToken =
    compactLive && compactQuery.isSuccess ? (compactQuery.data?.token ?? null) : null;

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!initialFullSettled) return;
    setInitialSettledState(prev => {
      if (prev.scopeKey === scopeKey && prev.settled) return prev;
      return { scopeKey, settled: true };
    });
  }, [initialFullSettled, scopeKey]);
  useEffect(() => {
    if (!compactReady) return;
    setCompactFailedState(prev => {
      if (prev.scopeKey === scopeKey && prev.failed === compactQuery.isError) return prev;
      return { scopeKey, failed: compactQuery.isError };
    });
  }, [compactQuery.isError, compactReady, scopeKey]);
  useEffect(() => {
    setCompactAbsentState(prev => {
      if (prev.scopeKey === scopeKey && prev.absent === compactAbsent) return prev;
      return { scopeKey, absent: compactAbsent };
    });
  }, [compactAbsent, scopeKey]);
  const compactWouldAdvanceKey =
    compactLive &&
    compactQuery.isSuccess &&
    compactToken !== null &&
    compactToken !== (fullData?.compactToken ?? null) &&
    compactQuery.dataUpdatedAt > fullQuery.dataUpdatedAt &&
    compactToken !== fullKeyToken;
  useEffect(() => {
    if (!compactLive || !compactQuery.isSuccess || compactToken === null) return;
    const baseline = fullData?.compactToken ?? null;
    if (compactToken === baseline) return;
    if (compactQuery.dataUpdatedAt <= fullQuery.dataUpdatedAt) return;
    setFullKeyState(prev =>
      prev.scopeKey === scopeKey && prev.token === compactToken
        ? prev
        : { scopeKey, token: compactToken }
    );
  }, [
    compactLive,
    compactQuery.isSuccess,
    compactQuery.dataUpdatedAt,
    compactToken,
    fullData?.compactToken,
    fullQuery.dataUpdatedAt,
    scopeKey,
  ]);
  useEffect(() => {
    if (!enabled || !compactLive || !compactQuery.isSuccess || !fullIsError || compactAbsent) {
      return;
    }
    if (compactWouldAdvanceKey) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [
    enabled,
    compactLive,
    compactQuery.isSuccess,
    compactAbsent,
    compactWouldAdvanceKey,
    compactQuery.dataUpdatedAt,
    fullIsError,
    refetchFull,
  ]);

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

  const [fullKeyState, setFullKeyState] = useState<{ scopeKey: string; token: string | null }>(
    () => ({ scopeKey, token: null })
  );
  const [compactFailedState, setCompactFailedState] = useState<{
    scopeKey: string;
    failed: boolean;
  }>(() => ({ scopeKey, failed: false }));
  const [initialSettledState, setInitialSettledState] = useState<{
    scopeKey: string;
    settled: boolean;
  }>(() => ({ scopeKey, settled: false }));
  const fullKeyToken = fullKeyState.scopeKey === scopeKey ? fullKeyState.token : null;
  const compactFailed = compactFailedState.scopeKey === scopeKey && compactFailedState.failed;
  const initialSettled = initialSettledState.scopeKey === scopeKey && initialSettledState.settled;
  const fullBase = trpc.cloudEnvironments.setupRuns.listForEnvironment.queryOptions(input);
  const fullQuery = useScopedFullQuery({
    base: fullBase,
    queryKey: [
      ...fullBase.queryKey,
      compactFailed ? 'remote' : setupRunListFetchKeyPart(fullKeyToken),
    ],
    scopeKey,
    enabled,
    refetchInterval: data =>
      compactFailed && data?.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
  });
  const fullData = scopedEnvelopeData(fullQuery.data, scopeKey);

  const initialFullSettled = initialSettled || fullQuery.isSuccess || fullQuery.isError;
  const compactReady = enabled && initialFullSettled;
  // Only seed compact polling from a settled full response; cached or
  // placeholder data may be stale while a fresh full read is still in flight.
  const compactSeed =
    fullQuery.isSuccess && !fullQuery.isPlaceholderData && !fullQuery.isFetching
      ? compactListSeed(fullData)
      : undefined;
  const compactOptions = trpc.cloudEnvironments.setupRuns.listForEnvironmentCompact.queryOptions(
    input,
    {
      enabled: compactReady,
      staleTime: POLL_INTERVAL_MS,
      initialData: compactSeed,
      refetchInterval: query =>
        query.state.data?.runs.some(run => isAgentActive(run.status)) ? POLL_INTERVAL_MS : false,
    }
  );
  const compactQuery = useQuery({
    ...compactOptions,
    queryKey: compactReady
      ? compactOptions.queryKey
      : ([...compactOptions.queryKey, 'pending'] as unknown as typeof compactOptions.queryKey),
  });

  const compactFailedNow = compactQuery.isError;
  const compactFingerprint =
    compactQuery.isSuccess && compactQuery.data
      ? compactListFingerprint(compactQuery.data.runs)
      : null;
  const fullFingerprint =
    fullQuery.isSuccess && fullData !== undefined ? responseListFingerprint(fullData) : null;

  const lastRetriedAt = useRef<number | null>(null);
  const fullIsError = fullQuery.isError;
  const refetchFull = fullQuery.refetch;
  useEffect(() => {
    if (!initialFullSettled) return;
    setInitialSettledState(prev => {
      if (prev.scopeKey === scopeKey && prev.settled) return prev;
      return { scopeKey, settled: true };
    });
  }, [initialFullSettled, scopeKey]);
  useEffect(() => {
    if (!compactReady) return;
    setCompactFailedState(prev => {
      if (prev.scopeKey === scopeKey && prev.failed === compactFailedNow) return prev;
      return { scopeKey, failed: compactFailedNow };
    });
  }, [compactFailedNow, compactReady, scopeKey]);
  const compactWouldAdvanceKey =
    compactQuery.isSuccess &&
    compactFingerprint !== null &&
    (fullFingerprint === null || compactFingerprint !== fullFingerprint) &&
    compactQuery.dataUpdatedAt > fullQuery.dataUpdatedAt &&
    compactFingerprint !== fullKeyToken;
  useEffect(() => {
    if (!compactQuery.isSuccess || compactFingerprint === null) return;
    if (fullFingerprint !== null && compactFingerprint === fullFingerprint) return;
    if (compactQuery.dataUpdatedAt <= fullQuery.dataUpdatedAt) return;
    setFullKeyState(prev =>
      prev.scopeKey === scopeKey && prev.token === compactFingerprint
        ? prev
        : { scopeKey, token: compactFingerprint }
    );
  }, [
    compactQuery.isSuccess,
    compactQuery.dataUpdatedAt,
    compactFingerprint,
    fullFingerprint,
    fullQuery.dataUpdatedAt,
    scopeKey,
  ]);
  useEffect(() => {
    if (!enabled || !compactQuery.isSuccess || !fullIsError) return;
    if (compactWouldAdvanceKey) return;
    if (lastRetriedAt.current === compactQuery.dataUpdatedAt) return;
    lastRetriedAt.current = compactQuery.dataUpdatedAt;
    void refetchFull();
  }, [
    compactQuery.dataUpdatedAt,
    compactQuery.isSuccess,
    compactWouldAdvanceKey,
    enabled,
    fullIsError,
    refetchFull,
  ]);

  const result = mapQueryResult(fullQuery, envelope => scopedEnvelopeData(envelope, scopeKey));
  return {
    ...result,
    error: fullQuery.error ?? (compactFailedNow ? null : compactQuery.error),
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
