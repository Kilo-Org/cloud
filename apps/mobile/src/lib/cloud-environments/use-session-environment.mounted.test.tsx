/* eslint-disable max-lines -- build-status batching, chunking, and poll-recovery cases share one mounted harness. */
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';
import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import { QueryClientProvider } from '@tanstack/react-query';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';

import { type SessionEnvironment, useSessionEnvironment } from './use-session-environment';

vi.mock('react-native', () => ({ Text: 'Text' }));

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

type BatchQueryOptions = {
  enabled?: boolean;
  staleTime?: number;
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
            staleTime: options?.staleTime,
          };
        },
      },
    },
  }),
}));

let session: SessionEnvironment | undefined = undefined;

function SessionEnvironmentProbe() {
  session = useSessionEnvironment({ organizationId: undefined, repository: REPOSITORY });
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
});

function mountProbe(queryClient = createTestQueryClient()) {
  const element = (
    <QueryClientProvider client={queryClient}>
      <SessionEnvironmentProbe />
    </QueryClientProvider>
  );
  TestRenderer.act(() => {
    renderer = TestRenderer.create(element);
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

  it('issues no build status query when no environment matches', async () => {
    state.environments = [];

    mountProbe();
    await waitFor(() => session?.matches !== undefined);

    expect(state.batchStatusCalls).toBe(0);
    expect(state.individualStatusCalls).toBe(0);
    expect(state.batchQueryOptions.every(entry => entry.options?.enabled === false)).toBe(true);
  });

  it('issues no build status query while the environment list is pending', async () => {
    mountProbe();
    await waitFor(() => session !== undefined);

    expect(state.batchStatusCalls).toBe(0);
    expect(state.individualStatusCalls).toBe(0);
    expect(state.batchQueryOptions.every(entry => entry.options?.enabled === false)).toBe(true);
  });

  it('chunks more than 100 matching environments into bounded batch queries', async () => {
    const environments = Array.from({ length: 150 }, (_, index) => ({
      ...ENVIRONMENT,
      id: `env-${index + 1}`,
      name: `Lab ${index + 1}`,
    }));
    state.environments = environments;

    mountProbe();
    await waitFor(() => state.batchStatusCalls >= 2);

    const serializedInputs = state.batchStatusInputs.map(input => JSON.stringify(input));
    const uniqueInputs = [...new Set(serializedInputs)];
    const batches = uniqueInputs.map(
      serialized => JSON.parse(serialized) as { environmentIds: string[] }
    );
    expect(batches.map(batch => batch.environmentIds)).toEqual([
      environments.slice(0, 100).map(environment => environment.id),
      environments.slice(100).map(environment => environment.id),
    ]);
    expect(batches.every(batch => batch.environmentIds.length <= 100)).toBe(true);
  });

  it('polls only active environments with the per-environment status query', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
        [SECOND_ENVIRONMENT.id]: {
          ok: true,
          status: statusWithActiveBuild(SECOND_ENVIRONMENT.id, false),
        },
      },
    };
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, true);

    mountProbe();
    await waitFor(() => state.individualStatusCalls >= 1);

    expect(state.individualStatusInputs).toContainEqual({ environmentId: ENVIRONMENT.id });
    expect(state.individualStatusInputs).not.toContainEqual({
      environmentId: SECOND_ENVIRONMENT.id,
    });

    expect('refetchInterval' in (state.batchQueryOptions.at(-1)?.options ?? {})).toBe(false);

    const pollInterval = state.individualQueryOptions.at(-1)?.options?.refetchInterval;
    expect(pollInterval).toBeTypeOf('function');
    if (pollInterval !== undefined) {
      const activeStatus = statusWithActiveBuild(ENVIRONMENT.id, true);
      const inactiveStatus = statusWithActiveBuild(ENVIRONMENT.id, false);
      expect(pollInterval({ state: { data: activeStatus } })).toBe(3_000);
      expect(pollInterval({ state: { data: inactiveStatus } })).toBe(false);
      expect(pollInterval({ state: { data: undefined } })).toBe(3_000);
    }
  });

  it('clears an active build when the poll reports completion', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
      },
    };
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, false);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);

    expect(session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild).toBeNull();
    expect(session?.buildStatusFailedFor(ENVIRONMENT.id)).toBe(false);
  });

  it('preserves the last known active build when an active entry fails', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
      },
    };
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, true);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);
    const pollsBeforeRetry = state.individualStatusCalls;

    state.batchResponse = { statuses: { [ENVIRONMENT.id]: { ok: false } } };
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    const activeStatus = statusWithActiveBuild(ENVIRONMENT.id, true);
    expect(session?.buildStatusFor(ENVIRONMENT.id)).toEqual(activeStatus);
    expect(state.individualStatusCalls).toBeGreaterThan(pollsBeforeRetry);
  });

  it('preserves the last known active build when the batch read fails', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
      },
    };
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, true);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    state.batchResponse = new Error('batch unavailable');
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFailedFor(ENVIRONMENT.id) === true);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toEqual(
      statusWithActiveBuild(ENVIRONMENT.id, true)
    );
  });

  it('keeps a fresh active batch snapshot over stale cached per-environment status', async () => {
    state.environments = [ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
      },
    };
    // Keep the per-environment refetch pending so only its stale cache is visible.
    state.individualResponse = new Promise<never>(() => undefined);

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      ['cloudEnvironments', 'buildStatus', { environmentId: ENVIRONMENT.id }],
      statusWithActiveBuild(ENVIRONMENT.id, false),
      { updatedAt: 1 }
    );

    mountProbe(queryClient);
    await waitFor(() => state.individualStatusCalls >= 1);
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(session?.buildStatusFor(ENVIRONMENT.id)).toEqual(
      statusWithActiveBuild(ENVIRONMENT.id, true)
    );
  });

  it('keeps a failed chunk entry failed after another entry completes its poll', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
        [SECOND_ENVIRONMENT.id]: {
          ok: true,
          status: statusWithActiveBuild(SECOND_ENVIRONMENT.id, false),
        },
      },
    };
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, true);

    mountProbe();
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    state.batchResponse = new Error('batch unavailable');
    state.individualResponse = statusWithActiveBuild(ENVIRONMENT.id, false);
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id)?.activeBuild === null);

    expect(session?.buildStatusFailedFor(SECOND_ENVIRONMENT.id)).toBe(true);
  });

  it('keeps successful environments while isolating a failed entry', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, false) },
        [SECOND_ENVIRONMENT.id]: { ok: false },
      },
    };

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

    state.batchResponse = {
      statuses: {
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, false) },
      },
    };
    TestRenderer.act(() => {
      session?.retryBuildStatus();
    });
    await waitFor(() => session?.buildStatusFor(ENVIRONMENT.id) !== undefined);

    expect(state.batchStatusCalls).toBe(2);
    expect(state.individualStatusCalls).toBe(0);
  });
});
