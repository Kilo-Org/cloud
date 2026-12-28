import { useQuery } from '@tanstack/react-query';
import {
  useCodeReviewCancellationAnalysis,
  useCodeReviewDailyStats,
  useCodeReviewDashboardStats,
  useCodeReviewErrorAnalysis,
  useCodeReviewErrorSessions,
  useCodeReviewOverviewStats,
  useCodeReviewPerformanceStats,
  useCodeReviewQueueHealthStats,
  useCodeReviewUserSegmentation,
  useCodeReviewWaitTimeStats,
  useSearchOrganizations,
  useSearchUsers,
} from './hooks';

jest.mock('@tanstack/react-query', () => ({
  useQuery: jest.fn(options => options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const createQueryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const createProcedure = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => createQueryKey(path, input),
    queryOptions: (input?: unknown) => ({ queryKey: createQueryKey(path, input) }),
  });
  const codeReviews = new Proxy(
    {},
    {
      get: (_target, property) => createProcedure(['admin', 'codeReviews', String(property)]),
    }
  );

  return {
    useTRPC: () => ({
      admin: {
        codeReviews,
      },
    }),
  };
});

type QueryOptions = {
  queryKey: readonly unknown[];
  enabled?: boolean;
  refetchOnWindowFocus?: boolean;
};

const mockedUseQuery = jest.mocked(useQuery);

function readOptions(run: () => unknown): QueryOptions {
  mockedUseQuery.mockClear();
  run();
  return mockedUseQuery.mock.calls.at(-1)![0] as unknown as QueryOptions;
}

const filterParams = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-02T00:00:00.000Z',
  userId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
  ownershipType: 'personal' as const,
  retryAccountingMode: 'all_attempts' as const,
};

describe('code review telemetry hooks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('disables automatic window-focus refetches on every telemetry hook', () => {
    const runs: Array<() => unknown> = [
      () => useCodeReviewDashboardStats(filterParams),
      () => useCodeReviewQueueHealthStats(filterParams),
      () => useCodeReviewOverviewStats(filterParams),
      () => useCodeReviewDailyStats(filterParams),
      () => useCodeReviewPerformanceStats(filterParams),
      () => useCodeReviewWaitTimeStats(filterParams),
      () => useCodeReviewCancellationAnalysis(filterParams),
      () => useCodeReviewErrorAnalysis(filterParams),
      () => useCodeReviewUserSegmentation(filterParams),
      () => useCodeReviewErrorSessions({ ...filterParams, errorMessage: 'failed' }),
      () => useSearchUsers('alice'),
      () => useSearchOrganizations('acme'),
    ];

    for (const run of runs) {
      expect(readOptions(run).refetchOnWindowFocus).toBe(false);
    }
  });

  it('keys queue health only by scope filters and ignores historical filter fields', () => {
    const first = readOptions(() => useCodeReviewQueueHealthStats(filterParams));
    const second = readOptions(() =>
      useCodeReviewQueueHealthStats({
        ...filterParams,
        startDate: '2026-02-01T00:00:00.000Z',
        endDate: '2026-02-02T00:00:00.000Z',
        retryAccountingMode: 'final_outcome',
      })
    );

    expect(first.queryKey).toEqual(second.queryKey);
    expect(first.queryKey).toEqual([
      ['admin', 'codeReviews', 'getQueueHealthStats'],
      {
        type: 'query',
        input: {
          userId: filterParams.userId,
          organizationId: filterParams.organizationId,
          ownershipType: filterParams.ownershipType,
        },
      },
    ]);
  });

  it('enables queue health without requiring a date range', () => {
    const options = readOptions(() =>
      useCodeReviewQueueHealthStats({ ownershipType: 'organization' })
    );

    expect(options.enabled).toBe(true);
  });

  it('passes includeQueueHealth through dashboard stats options', () => {
    const options = readOptions(() =>
      useCodeReviewDashboardStats({ ...filterParams, includeQueueHealth: false })
    );

    expect(options.queryKey).toEqual([
      ['admin', 'codeReviews', 'getDashboardStats'],
      {
        type: 'query',
        input: { ...filterParams, includeQueueHealth: false },
      },
    ]);
  });
});
