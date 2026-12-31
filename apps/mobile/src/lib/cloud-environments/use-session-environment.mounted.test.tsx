/* eslint-disable max-lines -- build-status batching, chunking, and poll-recovery cases share one mounted harness. */
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';
import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';

import { type SessionEnvironment, useSessionEnvironment } from './use-session-environment';

vi.mock('react-native', () => ({ Text: 'Text' }));

const mockBuildStatusBatchMax = vi.hoisted(() => 2);

vi.mock('@kilocode/cloud-agent-sdk/environment-build-status', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ENVIRONMENT_BUILD_STATUS_BATCH_MAX: mockBuildStatusBatchMax,
}));

const ENVIRONMENT: EnvironmentSummaryRow = {
  id: 'env-1',
  name: 'Mobile parity lab',
  createdAt: '2026-01-01 00:00:00+00',
  updatedAt: '2026-01-01 00:00:00+00',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 1,
  configurationRevision: 1,
  sandboxAllocation: null,
  repositories: [{ platform: 'github', repoFullName: 'picker-lab/private-repo' }],
};

const KEY = 'personal|github|picker-lab/private-repo';
const REPOSITORY = {
  platform: 'github',
  fullName: 'picker-lab/private-repo',
  isPrivate: true,
} as const;
const OTHER_REPOSITORY = {
  platform: 'github',
  fullName: 'picker-lab/other-repo',
  isPrivate: true,
} as const;

type BatchRefetchOnMount =
  | boolean
  | 'always'
  | ((query: { state: { status?: string } }) => boolean | 'always');

type BatchQueryOptions = {
  enabled?: boolean;
  staleTime?: number;
  refetchOnMount?: BatchRefetchOnMount;
  refetchInterval?: (query: {
    state: { data?: unknown; dataUpdatedAt?: number };
  }) => number | false;
};

type IndividualQueryOptions = {
  staleTime?: number;
  refetchInterval?: (query: { state: { data: unknown } }) => number | false;
};

const state = vi.hoisted<{
  stored: Record<string, string>;
  forget: Mock<(key: string) => void>;
  /** The environments the list answers with; `null` keeps the answer pending. */
  environments: EnvironmentSummaryRow[] | null;
  batchStatusInputs: unknown[];
  batchQueryOptions: { options: BatchQueryOptions | undefined }[];
  batchStatusCalls: number;
  individualStatusInputs: unknown[];
  individualQueryOptions: { options: IndividualQueryOptions | undefined }[];
  individualStatusCalls: number;
  batchResponse: unknown;
  individualResponse: unknown;
}>(() => ({
  stored: {},
  forget: vi.fn<(key: string) => void>(),
  environments: null,
  batchStatusInputs: [],
  batchQueryOptions: [],
  batchStatusCalls: 0,
  individualStatusInputs: [],
  individualQueryOptions: [],
  individualStatusCalls: 0,
  batchResponse: { statuses: {} },
  individualResponse: undefined,
}));

const unrelated = vi.hoisted(() => ({
  otherOrganization: 0,
  otherBatch: 0,
  individual: 0,
}));

vi.mock('@/lib/hooks/environment-choice', () => ({
  usePersistedEnvironmentChoice: () => ({ stored: state.stored, saveEnvironmentChoice: vi.fn() }),
  forgetEnvironmentChoice: state.forget,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      list: {
        queryOptions: (input: unknown, options: { enabled: boolean }) => {
          const queryKey = ['cloudEnvironments', 'list', input];
          const listed = state.environments;
          if (listed === null) {
            return {
              queryKey,
              // Never resolves: this case is about a list that has not answered.
              queryFn: () =>
                new Promise<EnvironmentSummaryRow[]>(() => {
                  // The answer arrives only in tests that resolve the list.
                }),
              enabled: options.enabled,
            };
          }
          return {
            queryKey,
            queryFn: () => Promise.resolve(listed),
            initialData: listed,
            enabled: options.enabled,
          };
        },
      },
      buildStatus: {
        queryKey: (input?: unknown) =>
          input === undefined
            ? ['cloudEnvironments', 'buildStatus']
            : ['cloudEnvironments', 'buildStatus', input],
        queryOptions: (input: unknown, options?: IndividualQueryOptions) => {
          state.individualStatusInputs.push(input);
          state.individualQueryOptions.push({ options });
          return {
            queryKey: ['cloudEnvironments', 'buildStatus', input],
            queryFn: () => {
              state.individualStatusCalls += 1;
              return state.individualResponse instanceof Error
                ? Promise.reject(state.individualResponse)
                : Promise.resolve(state.individualResponse);
            },
            staleTime: options?.staleTime,
            refetchInterval: options?.refetchInterval,
          };
        },
      },
      buildStatuses: {
        queryKey: (input?: unknown) =>
          input === undefined
            ? ['cloudEnvironments', 'buildStatuses']
            : ['cloudEnvironments', 'buildStatuses', input],
        queryOptions: (input: unknown, options?: BatchQueryOptions) => {
          state.batchStatusInputs.push(input);
          state.batchQueryOptions.push({ options });
          return {
            queryKey: ['cloudEnvironments', 'buildStatuses', input],
            queryFn: () => {
              state.batchStatusCalls += 1;
              return state.batchResponse instanceof Error
                ? Promise.reject(state.batchResponse)
                : Promise.resolve(state.batchResponse);
            },
            enabled: options?.enabled,
            ...(options?.staleTime === undefined ? {} : { staleTime: options.staleTime }),
            ...(options?.refetchOnMount === undefined
              ? {}
              : { refetchOnMount: options.refetchOnMount }),
            refetchInterval: options?.refetchInterval,
          };
        },
      },
    },
  }),
}));

let session: SessionEnvironment | undefined = undefined;

function SessionEnvironmentProbe({
  organizationId,
  repository = REPOSITORY,
}: {
  organizationId?: string;
  repository?: typeof REPOSITORY | typeof OTHER_REPOSITORY;
}) {
  session = useSessionEnvironment({ organizationId, repository });
  return null;
}

function UnrelatedQueriesProbe() {
  useQuery({
    queryKey: [
      'cloudEnvironments',
      'buildStatuses',
      { environmentIds: ['unrelated-env'], organizationId: 'org-other' },
    ],
    queryFn: () => {
      unrelated.otherOrganization += 1;
      return Promise.resolve(null);
    },
    initialData: null,
    staleTime: Infinity,
  });
  useQuery({
    queryKey: ['cloudEnvironments', 'buildStatuses', { environmentIds: ['unrelated-env'] }],
    queryFn: () => {
      unrelated.otherBatch += 1;
      return Promise.resolve(null);
    },
    initialData: null,
    staleTime: Infinity,
  });
  useQuery({
    queryKey: ['cloudEnvironments', 'buildStatus', { environmentId: ENVIRONMENT.id }],
    queryFn: () => {
      unrelated.individual += 1;
      return Promise.resolve(null);
    },
    initialData: null,
    staleTime: Infinity,
  });
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  session = undefined;
  state.stored = {};
  state.forget.mockClear();
  state.environments = null;
  state.batchStatusInputs = [];
  state.batchQueryOptions = [];
  state.batchStatusCalls = 0;
  state.individualStatusInputs = [];
  state.individualQueryOptions = [];
  state.individualStatusCalls = 0;
  state.batchResponse = { statuses: {} };
  state.individualResponse = undefined;
  unrelated.otherOrganization = 0;
  unrelated.otherBatch = 0;
  unrelated.individual = 0;
});

function mountProbe(
  queryClient = createTestQueryClient(),
  props: {
    organizationId?: string;
    repository?: typeof REPOSITORY | typeof OTHER_REPOSITORY;
  } = {}
) {
  const element = (
    <QueryClientProvider client={queryClient}>
      <SessionEnvironmentProbe {...props} />
    </QueryClientProvider>
  );
  TestRenderer.act(() => {
    renderer = TestRenderer.create(element);
  });
}

function mountWithUnrelatedQueries(queryClient = createTestQueryClient()) {
  const element = (
    <QueryClientProvider client={queryClient}>
      <UnrelatedQueriesProbe />
      <SessionEnvironmentProbe />
    </QueryClientProvider>
  );
  TestRenderer.act(() => {
    renderer = TestRenderer.create(element);
  });
}

function batchOptionsFor(input: Record<string, unknown>) {
  for (let index = state.batchQueryOptions.length - 1; index >= 0; index -= 1) {
    if (JSON.stringify(state.batchStatusInputs[index]) === JSON.stringify(input)) {
      return state.batchQueryOptions[index]?.options;
    }
  }
  return undefined;
}

function pollIntervalFor(input: Record<string, unknown>, data: unknown) {
  return batchOptionsFor(input)?.refetchInterval?.({
    state: { data, dataUpdatedAt: Date.now() + 60_000 },
  });
}

describe('useSessionEnvironment stored choice', () => {
  it('drops a stored pick whose environment is no longer listed', () => {
    state.stored = { [KEY]: 'env-gone' };
    state.environments = [ENVIRONMENT];

    mountProbe();

    expect(state.forget).toHaveBeenCalledTimes(1);
    expect(state.forget).toHaveBeenCalledWith(KEY);
  });

  it('keeps a stored pick the list still offers', () => {
    state.stored = { [KEY]: ENVIRONMENT.id };
    state.environments = [ENVIRONMENT];

    mountProbe();

    expect(state.forget).not.toHaveBeenCalled();
  });

  it('keeps the pick while the list has not answered', () => {
    state.stored = { [KEY]: 'env-gone' };

    mountProbe();

    expect(state.forget).not.toHaveBeenCalled();
  });
});

describe('useSessionEnvironment build status batching', () => {
  const SECOND_ENVIRONMENT: EnvironmentSummaryRow = {
    ...ENVIRONMENT,
    id: 'env-2',
    name: 'Second lab',
  };

  function statusWithActiveBuild(environmentIdValue: string, active: boolean) {
    return {
      environmentId: environmentIdValue,
      supported: true,
      configurationRevision: 1,
      activeBuild: active ? { buildId: 'build-1', state: 'queued' } : null,
      latestBuild: null,
      published: null,
    };
  }

  function batchStatuses(entries: [string, boolean | 'failed'][]) {
    return {
      statuses: Object.fromEntries(
        entries.map(([environmentId, stateValue]) => [
          environmentId,
          stateValue === 'failed'
            ? { ok: false }
            : { ok: true, status: statusWithActiveBuild(environmentId, stateValue) },
        ])
      ),
    };
  }

  it('issues one batched build status query for several matching environments', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];

    mountProbe();
    await waitFor(() => state.batchStatusCalls === 1);

    expect(state.batchStatusInputs).toContainEqual({
      environmentIds: [ENVIRONMENT.id, SECOND_ENVIRONMENT.id],
    });
    expect(state.batchStatusCalls).toBe(1);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('reuses a fresh cached snapshot when remounted', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    const queryClient = createTestQueryClient();

    mountProbe(queryClient);
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    TestRenderer.act(() => {
      renderer?.unmount();
      renderer = undefined;
      session = undefined;
    });
    mountProbe(queryClient);
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(batchOptionsFor({ environmentIds: [ENVIRONMENT.id] })?.staleTime).toBeUndefined();
    expect(state.batchStatusCalls).toBe(1);
  });

  it('refetches a fresh cached snapshot in an error state when remounted', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    const queryClient = createTestQueryClient();
    const snapshotKey = [
      'cloudEnvironments',
      'buildStatuses',
      { environmentIds: [ENVIRONMENT.id] },
    ];

    mountProbe(queryClient);
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    state.batchResponse = new Error('snapshot unavailable');
    await TestRenderer.act(async () => {
      await queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
    });
    const snapshotQuery = queryClient.getQueryCache().find({ queryKey: snapshotKey, exact: true });
    await waitFor(() => snapshotQuery?.state.status === 'error');
    // A failed query is marked invalidated by default, which would make the
    // mount refetch depend on stale-by-time fallback rather than the error state.
    TestRenderer.act(() => {
      snapshotQuery?.setState({ ...snapshotQuery.state, isInvalidated: false });
    });

    TestRenderer.act(() => {
      renderer?.unmount();
      renderer = undefined;
      session = undefined;
    });
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);
    mountProbe(queryClient);

    await waitFor(
      () =>
        state.batchStatusCalls === 3 &&
        session?.buildStatusFailedFor(ENVIRONMENT.id) === false &&
        Boolean(session.buildStatusFor(ENVIRONMENT.id)?.activeBuild)
    );
    expect(queryClient.getQueryState(snapshotKey)?.status).toBe('success');
  });

  it('refetches a cached snapshot on remount once it is stale', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 0 },
        mutations: { retry: false },
      },
    });

    mountProbe(queryClient);
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    TestRenderer.act(() => {
      renderer?.unmount();
      renderer = undefined;
      session = undefined;
    });
    mountProbe(queryClient);
    await waitFor(() => state.batchStatusCalls === 2);

    expect(state.batchStatusCalls).toBe(2);
  });

  it('issues no build status query when no environment matches', async () => {
    state.environments = [];

    mountProbe();
    await waitFor(() => session?.matches !== undefined);

    expect(state.batchStatusCalls).toBe(0);
    expect(state.batchStatusInputs).toHaveLength(0);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('issues no build status query while the environment list is pending', async () => {
    mountProbe();
    await waitFor(() => session !== undefined);

    expect(state.batchStatusCalls).toBe(0);
    expect(state.batchStatusInputs).toHaveLength(0);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('chunks matching environments by the shared batch limit', async () => {
    const environments = Array.from({ length: 5 }, (_, index) => ({
      ...ENVIRONMENT,
      id: `env-${index + 1}`,
      name: `Lab ${index + 1}`,
    }));
    state.environments = environments;

    mountProbe();
    await waitFor(() => state.batchStatusCalls >= 3);

    const serializedInputs = state.batchStatusInputs.map(input => JSON.stringify(input));
    const uniqueInputs = [...new Set(serializedInputs)];
    const batches = uniqueInputs.map(
      serialized => JSON.parse(serialized) as { environmentIds: string[] }
    );
    expect(batches.map(batch => batch.environmentIds)).toEqual([
      environments.slice(0, mockBuildStatusBatchMax).map(environment => environment.id),
      environments
        .slice(mockBuildStatusBatchMax, mockBuildStatusBatchMax * 2)
        .map(environment => environment.id),
      environments.slice(mockBuildStatusBatchMax * 2).map(environment => environment.id),
    ]);
    expect(batches.every(batch => batch.environmentIds.length <= mockBuildStatusBatchMax)).toBe(
      true
    );
    expect(state.individualStatusCalls).toBe(0);
  });

  it('polls multiple active builds through their single batch query', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, true],
      [SECOND_ENVIRONMENT.id, true],
    ]);

    mountProbe();
    await waitFor(
      () =>
        session?.buildStatusFor(ENVIRONMENT.id) !== undefined &&
        session.buildStatusFor(SECOND_ENVIRONMENT.id) !== undefined
    );

    const input = { environmentIds: [ENVIRONMENT.id, SECOND_ENVIRONMENT.id] };
    expect(new Set(state.batchStatusInputs.map(entry => JSON.stringify(entry))).size).toBe(1);
    expect(state.individualStatusInputs).toHaveLength(0);
    expect(state.individualStatusCalls).toBe(0);

    const options = batchOptionsFor(input);
    expect(options?.refetchInterval).toBeTypeOf('function');
    expect(pollIntervalFor(input, state.batchResponse)).toBe(3_000);
    expect(
      pollIntervalFor(
        input,
        batchStatuses([
          [ENVIRONMENT.id, true],
          [SECOND_ENVIRONMENT.id, false],
        ])
      )
    ).toBe(3_000);
    expect(
      pollIntervalFor(
        input,
        batchStatuses([
          [ENVIRONMENT.id, false],
          [SECOND_ENVIRONMENT.id, false],
        ])
      )
    ).toBe(false);
  });

  it('polls only environments with an active build past the snapshot batch limit', async () => {
    const environments = Array.from({ length: 5 }, (_, index) => ({
      ...ENVIRONMENT,
      id: `env-${index + 1}`,
      name: `Lab ${index + 1}`,
    }));
    state.environments = environments;
    state.batchResponse = batchStatuses(
      environments.map(
        environment => [environment.id, environment.id === 'env-3'] as [string, boolean]
      )
    );

    mountProbe();
    await waitFor(
      () => state.batchStatusCalls >= 3 && session?.buildStatusFor('env-3') !== undefined
    );

    const snapshotInputs = [
      { environmentIds: environments.slice(0, 2).map(env => env.id) },
      { environmentIds: environments.slice(2, 4).map(env => env.id) },
      { environmentIds: environments.slice(4).map(env => env.id) },
    ];
    const activeInput = { environmentIds: ['env-3'] };

    for (const input of snapshotInputs) {
      expect(pollIntervalFor(input, state.batchResponse)).toBeUndefined();
    }
    expect(batchOptionsFor(activeInput)?.refetchInterval).toBeTypeOf('function');
    expect(pollIntervalFor(activeInput, state.batchResponse)).toBe(3_000);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('clears a snapshot chunk failure once an active build poll succeeds', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, true],
      [SECOND_ENVIRONMENT.id, false],
    ]);

    const queryClient = createTestQueryClient();
    mountProbe(queryClient);
    const snapshotKey = [
      'cloudEnvironments',
      'buildStatuses',
      { environmentIds: [ENVIRONMENT.id, SECOND_ENVIRONMENT.id] },
    ];
    const activeKey = ['cloudEnvironments', 'buildStatuses', { environmentIds: [ENVIRONMENT.id] }];
    await waitFor(
      () =>
        Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild) &&
        (queryClient.getQueryState(activeKey)?.dataUpdatedAt ?? 0) > 0
    );

    // Make the snapshot failure newer than the retained active status.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 5);
    });
    state.batchResponse = new Error('snapshot unavailable');
    await TestRenderer.act(async () => {
      await queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);
    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(true);
    expect(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild).toBeTruthy();

    // Make the successful poll newer than the snapshot failure.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 5);
    });
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, false],
      [SECOND_ENVIRONMENT.id, false],
    ]);
    await TestRenderer.act(async () => {
      await queryClient.refetchQueries({ queryKey: activeKey, exact: true });
    });
    await waitFor(
      () =>
        session?.buildStatusFailedFor(ENVIRONMENT.id) === false &&
        session.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null
    );

    // The completed poll keeps the snapshot failure cleared even after the
    // environment drops out of active polling and the hook re-renders.
    TestRenderer.act(() => {
      renderer?.update(
        <QueryClientProvider client={queryClient}>
          <SessionEnvironmentProbe />
        </QueryClientProvider>
      );
    });

    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild).toBeNull();
    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(true);
  });

  it('refetches a cached active-only poll chunk when the snapshot reports a new active build', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, true],
      [SECOND_ENVIRONMENT.id, false],
    ]);

    const queryClient = createTestQueryClient();
    const activeInput = { environmentIds: [ENVIRONMENT.id] };
    const activeKey = ['cloudEnvironments', 'buildStatuses', activeInput];
    queryClient.setQueryData(
      activeKey,
      batchStatuses([
        [ENVIRONMENT.id, false],
        [SECOND_ENVIRONMENT.id, false],
      ])
    );

    const activeCached = () =>
      queryClient.getQueryData<ReturnType<typeof batchStatuses>>(activeKey);
    mountProbe(queryClient);
    await waitFor(
      () =>
        state.batchStatusCalls === 2 &&
        activeCached()?.statuses[ENVIRONMENT.id]?.ok === true &&
        Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild)
    );

    const cached = activeCached();
    expect(cached?.statuses[ENVIRONMENT.id]?.ok).toBe(true);
    expect(pollIntervalFor(activeInput, cached)).toBe(3_000);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('keeps idle environments unaffected when an active build poll fails', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, true],
      [SECOND_ENVIRONMENT.id, false],
    ]);

    const queryClient = createTestQueryClient();
    mountProbe(queryClient);
    const activeKey = ['cloudEnvironments', 'buildStatuses', { environmentIds: [ENVIRONMENT.id] }];
    await waitFor(
      () =>
        Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild) &&
        queryClient.getQueryData(activeKey) !== undefined
    );

    state.batchResponse = new Error('poll unavailable');
    await TestRenderer.act(async () => {
      await queryClient.refetchQueries({ queryKey: activeKey, exact: true });
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(false);
    expect(session?.buildStatusFor(SECOND_ENVIRONMENT.id)?.activeBuild).toBeNull();
    expect(pollIntervalFor({ environmentIds: [ENVIRONMENT.id] }, undefined)).toBe(3_000);
    expect(
      pollIntervalFor(
        { environmentIds: [ENVIRONMENT.id, SECOND_ENVIRONMENT.id] },
        state.batchResponse
      )
    ).toBeUndefined();
  });

  it('stops polling a completed active build without re-reading idle environments', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, true],
      [SECOND_ENVIRONMENT.id, false],
    ]);

    mountProbe();
    const activeInput = { environmentIds: [ENVIRONMENT.id] };
    await waitFor(
      () =>
        Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild) &&
        batchOptionsFor(activeInput)?.refetchInterval !== undefined
    );
    expect(state.batchStatusCalls).toBe(2);

    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, false],
      [SECOND_ENVIRONMENT.id, false],
    ]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);
    expect(state.batchStatusCalls).toBe(4);

    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => state.batchStatusCalls === 5);

    expect(session?.buildStatusFor(SECOND_ENVIRONMENT.id)?.activeBuild).toBeNull();
    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(false);
    expect(pollIntervalFor(activeInput, state.batchResponse)).toBe(false);
  });

  it('clears an active build when the batch poll reports completion', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);

    mountProbe();
    await waitFor(() => Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild));
    const input = { environmentIds: [ENVIRONMENT.id] };

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);

    expect(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild).toBeNull();
    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(pollIntervalFor(input, state.batchResponse)).toBeUndefined();
    expect(state.batchStatusCalls).toBe(2);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('retains an active build and keeps polling when its entry fails, then recovers', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);
    const input = { environmentIds: [ENVIRONMENT.id] };

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, 'failed']]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toEqual(
      statusWithActiveBuild(ENVIRONMENT.id, true)
    );
    expect(pollIntervalFor(input, state.batchResponse)).toBe(3_000);

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);

    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(pollIntervalFor(input, state.batchResponse)).toBeUndefined();
  });

  it('retains an active build and keeps polling when the batch read fails, then recovers', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);
    const input = { environmentIds: [ENVIRONMENT.id] };

    state.batchResponse = new Error('batch unavailable');
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toEqual(
      statusWithActiveBuild(ENVIRONMENT.id, true)
    );
    expect(pollIntervalFor(input, undefined)).toBe(3_000);

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);

    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(pollIntervalFor(input, state.batchResponse)).toBeUndefined();
  });

  it('keeps successful environments while isolating a failed entry', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = batchStatuses([
      [ENVIRONMENT.id, false],
      [SECOND_ENVIRONMENT.id, 'failed'],
    ]);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
    expect(session?.buildStatusFor(SECOND_ENVIRONMENT.id)).toBeUndefined();
    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(true);
  });

  it('marks every matching environment failed when the batch query fails', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = new Error('batch unavailable');

    mountProbe();
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toBeUndefined();
    expect(session?.buildStatusFor(SECOND_ENVIRONMENT.id)).toBeUndefined();
    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(true);
  });

  it('retries the batched build status query', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = new Error('batch unavailable');

    mountProbe();
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(state.batchStatusCalls).toBe(2);
    expect(state.individualStatusCalls).toBe(0);
  });

  it('retries only the mounted matching batch queries in the current scope', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = new Error('batch unavailable');

    mountWithUnrelatedQueries();
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, false]]);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(state.batchStatusCalls).toBe(2);
    expect(state.individualStatusCalls).toBe(0);
    expect(unrelated.otherOrganization).toBe(0);
    expect(unrelated.otherBatch).toBe(0);
    expect(unrelated.individual).toBe(0);
  });

  it('does not retain an active status across organization scopes', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);

    const queryClient = createTestQueryClient();
    mountProbe(queryClient, { organizationId: 'org-a' });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild !== null);

    state.batchResponse = batchStatuses([[ENVIRONMENT.id, 'failed']]);
    TestRenderer.act(() => {
      renderer?.update(
        <QueryClientProvider client={queryClient}>
          <SessionEnvironmentProbe organizationId="org-b" />
        </QueryClientProvider>
      );
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toBeUndefined();
  });

  it('does not retain an active status across repository scopes', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = batchStatuses([[ENVIRONMENT.id, true]]);

    const queryClient = createTestQueryClient();
    mountProbe(queryClient, { repository: REPOSITORY });
    await waitFor(() => Boolean(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild));

    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = new Error('batch unavailable');
    TestRenderer.act(() => {
      renderer?.update(
        <QueryClientProvider client={queryClient}>
          <SessionEnvironmentProbe repository={OTHER_REPOSITORY} />
        </QueryClientProvider>
      );
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toBeUndefined();
  });
});
