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
  refetchInterval?: (query: { state: { data: { statuses: unknown } } }) => number | false;
};

const state = vi.hoisted<{
  stored: Record<string, string>;
  forget: Mock<(key: string) => void>;
  /** The environments the list answers with; `null` keeps the answer pending. */
  environments: EnvironmentSummaryRow[] | null;
  batchStatusInputs: unknown[];
  batchQueryOptions: { options: BatchQueryOptions | undefined }[];
  batchStatusCalls: number;
  individualStatusCalls: number;
  batchResponse: unknown;
}>(() => ({
  stored: {},
  forget: vi.fn<(key: string) => void>(),
  environments: null,
  batchStatusInputs: [],
  batchQueryOptions: [],
  batchStatusCalls: 0,
  individualStatusCalls: 0,
  batchResponse: { statuses: {} },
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
        queryOptions: (input: unknown) => ({
          queryKey: ['cloudEnvironments', 'buildStatus', input],
          queryFn: () => {
            state.individualStatusCalls += 1;
            return Promise.resolve(undefined);
          },
        }),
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
            refetchInterval: options?.refetchInterval,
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
  state.individualStatusCalls = 0;
  state.batchResponse = { statuses: {} };
});

function mountProbe() {
  const element = (
    <QueryClientProvider client={createTestQueryClient()}>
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

  it('polls through the single batched query only while a build is active', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];

    mountProbe();
    await waitFor(() => state.batchQueryOptions.length > 0);

    const refetchInterval = state.batchQueryOptions.at(-1)?.options?.refetchInterval;
    expect(refetchInterval).toBeTypeOf('function');
    if (refetchInterval === undefined) {
      return;
    }
    const intervalFor = (statuses: unknown) => refetchInterval({ state: { data: { statuses } } });

    expect(
      intervalFor({
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, true) },
        [SECOND_ENVIRONMENT.id]: {
          ok: true,
          status: statusWithActiveBuild(SECOND_ENVIRONMENT.id, false),
        },
      })
    ).toBe(3_000);
    expect(
      intervalFor({
        [ENVIRONMENT.id]: { ok: true, status: statusWithActiveBuild(ENVIRONMENT.id, false) },
        [SECOND_ENVIRONMENT.id]: {
          ok: false,
        },
      })
    ).toBe(false);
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
