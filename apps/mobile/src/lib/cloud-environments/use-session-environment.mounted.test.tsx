import { createElement } from 'react';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';
import { QueryClientProvider } from '@tanstack/react-query';
import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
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

const SECOND_ENVIRONMENT: EnvironmentSummaryRow = {
  ...ENVIRONMENT,
  id: 'env-2',
  name: 'Mobile parity lab two',
};

const KEY = 'personal|github|picker-lab/private-repo';
const REPOSITORY = {
  platform: 'github',
  fullName: 'picker-lab/private-repo',
  isPrivate: true,
} as const;

type BuildStatusEntry = { ok: true; status: EnvironmentBuildStatusRow } | { ok: false };
type RefetchInterval = (query: {
  state: { data?: Record<string, BuildStatusEntry> };
}) => number | false;

const state = vi.hoisted<{
  stored: Record<string, string>;
  forget: Mock<(key: string) => void>;
  /** The environments the list answers with; `null` keeps the answer pending. */
  environments: EnvironmentSummaryRow[] | null;
  buildStatusesData: Record<string, BuildStatusEntry>;
  buildStatusesError: Error | null;
  buildStatusRequests: number;
  legacyStatusRequests: number;
  buildStatusInputs: { environmentIds: string[]; organizationId?: string }[];
  buildStatusOptions: { enabled?: boolean; refetchInterval?: RefetchInterval } | null;
  result: SessionEnvironment | undefined;
}>(() => ({
  stored: {},
  forget: vi.fn<(key: string) => void>(),
  environments: null,
  buildStatusesData: {},
  buildStatusesError: null,
  buildStatusRequests: 0,
  legacyStatusRequests: 0,
  buildStatusInputs: [],
  buildStatusOptions: null,
  result: undefined,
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
      buildStatuses: {
        queryKey: () => ['cloudEnvironments', 'buildStatuses'],
        queryOptions: (
          input: { environmentIds: string[]; organizationId?: string },
          options: { enabled?: boolean; refetchInterval?: RefetchInterval } = {}
        ) => {
          state.buildStatusInputs.push(input);
          state.buildStatusOptions = options;
          return {
            queryKey: ['cloudEnvironments', 'buildStatuses', input],
            queryFn: () => {
              state.buildStatusRequests += 1;
              return state.buildStatusesError === null
                ? Promise.resolve(state.buildStatusesData)
                : Promise.reject(state.buildStatusesError);
            },
            ...options,
          };
        },
      },
      buildStatus: {
        queryKey: () => ['cloudEnvironments', 'buildStatus'],
        queryOptions: (input: unknown) => ({
          queryKey: ['cloudEnvironments', 'buildStatus', input],
          queryFn: () => {
            state.legacyStatusRequests += 1;
            return Promise.resolve(undefined);
          },
        }),
      },
    },
  }),
}));

function buildStatus(
  environmentId: string,
  activeState: 'queued' | 'succeeded' | null = null
): EnvironmentBuildStatusRow {
  return {
    environmentId,
    supported: true,
    configurationRevision: 1,
    activeBuild:
      activeState === null
        ? null
        : {
            buildId: '00000000-0000-4000-8000-000000000001',
            state: activeState,
          },
  } as unknown as EnvironmentBuildStatusRow;
}

function SessionEnvironmentProbe() {
  state.result = useSessionEnvironment({ organizationId: undefined, repository: REPOSITORY });
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  state.forget.mockClear();
  Object.assign(state, {
    stored: {},
    environments: null,
    buildStatusesData: {},
    buildStatusesError: null,
    buildStatusRequests: 0,
    legacyStatusRequests: 0,
    buildStatusInputs: [],
    buildStatusOptions: null,
    result: undefined,
  });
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

async function renderProbe(): Promise<void> {
  const rendered = await renderWithProviders(createElement(SessionEnvironmentProbe), {
    queryClient: createTestQueryClient(),
  });
  renderer = rendered.renderer;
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
  it('reads every matching environment build status in a single query', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.buildStatusesData = {
      'env-1': { ok: true, status: buildStatus('env-1') },
      'env-2': { ok: true, status: buildStatus('env-2') },
    };
    await renderProbe();
    await waitFor(
      () =>
        state.result?.buildStatusFor('env-1') !== undefined &&
        state.result.buildStatusFor('env-2') !== undefined
    );
    expect(state.buildStatusRequests).toBe(1);
    expect(state.legacyStatusRequests).toBe(0);
    expect(state.buildStatusInputs.at(-1)?.environmentIds).toEqual(['env-1', 'env-2']);
    expect(state.result?.buildStatusFor('env-1')?.environmentId).toBe('env-1');
    expect(state.result?.buildStatusFor('env-2')?.environmentId).toBe('env-2');
  });

  it('does not fetch build statuses when no environment matches', async () => {
    state.environments = [];
    await renderProbe();
    await waitFor(() => state.result?.matches !== undefined);
    await act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(state.buildStatusRequests).toBe(0);
    expect(state.legacyStatusRequests).toBe(0);
    expect(state.buildStatusOptions?.enabled).toBe(false);
  });

  it('isolates a failed environment from healthy environments in the batch', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.buildStatusesData = {
      'env-1': { ok: true, status: buildStatus('env-1') },
      'env-2': { ok: false },
    };
    await renderProbe();
    await waitFor(() => state.result?.buildStatusFailedFor('env-2') === true);
    expect(state.result?.buildStatusFor('env-1')?.environmentId).toBe('env-1');
    expect(state.result?.buildStatusFailedFor('env-1')).toBe(false);
    expect(state.result?.buildStatusFor('env-2')).toBeUndefined();
    expect(state.result?.buildStatusFailedFor('env-2')).toBe(true);
  });

  it('marks every matched environment failed when the whole batch fails', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.buildStatusesError = new Error('batch failed');
    await renderProbe();
    await waitFor(
      () =>
        state.result?.buildStatusFailedFor('env-1') === true &&
        state.result.buildStatusFailedFor('env-2')
    );
    expect(state.result?.buildStatusFor('env-1')).toBeUndefined();
    expect(state.result?.buildStatusFor('env-2')).toBeUndefined();
  });

  it('polls from the single batch query only while a build is active', async () => {
    state.environments = [ENVIRONMENT, SECOND_ENVIRONMENT];
    state.buildStatusesData = {
      'env-1': { ok: true, status: buildStatus('env-1', 'queued') },
      'env-2': { ok: true, status: buildStatus('env-2', 'succeeded') },
    };
    await renderProbe();
    await waitFor(() => state.result?.buildStatusFor('env-1') !== undefined);
    expect(state.buildStatusRequests).toBe(1);
    const interval = state.buildStatusOptions?.refetchInterval;
    expect(interval).toBeTypeOf('function');
    expect(interval?.({ state: { data: state.buildStatusesData } })).toBe(3_000);
    expect(
      interval?.({
        state: {
          data: { 'env-1': { ok: true, status: buildStatus('env-1', 'succeeded') } },
        },
      })
    ).toBe(false);
  });

  it('refetches the batch when retrying build statuses', async () => {
    state.environments = [ENVIRONMENT];
    state.buildStatusesData = {
      'env-1': { ok: true, status: buildStatus('env-1') },
    };

    await renderProbe();
    await waitFor(() => state.result?.buildStatusFor('env-1') !== undefined);
    expect(state.buildStatusRequests).toBe(1);

    await act(async () => {
      state.result?.retryBuildStatus();
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    await waitFor(() => state.buildStatusRequests === 2);
  });
});
