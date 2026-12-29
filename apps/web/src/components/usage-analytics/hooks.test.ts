import { createRequire } from 'node:module';
import { QueryClient } from '@tanstack/react-query';
import {
  commonFilters,
  EMPTY_FILTERS,
  personalUsageQueryInputs,
  USAGE_BREAKDOWN_LIMITS,
  USAGE_TABLE_EXPORT_ROWS,
  type UsageFilters,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';
import type * as HooksModule from './hooks';

const mockQueryClient = {
  query: jest.fn(),
};
const mockUseQuery = jest.fn();
const mockGetDashboardQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['getDashboard', input],
}));
const mockGetTimeseriesQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['getTimeseries', input],
}));
const mockGetTableQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['getTable', input],
}));
const mockResolveOrgUsersQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['resolveOrgUsers', input],
}));

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
  };
});

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (...args: unknown[]) => mockUseQuery(...args),
    useQueryClient: () => mockQueryClient,
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    usageAnalytics: {
      getDashboard: { queryOptions: mockGetDashboardQueryOptions },
      getTimeseries: { queryOptions: mockGetTimeseriesQueryOptions },
      getTable: { queryOptions: mockGetTableQueryOptions },
      resolveOrgUsers: { queryOptions: mockResolveOrgUsersQueryOptions },
    },
  }),
}));

const {
  periodToDateRange,
  shouldRetryUsageQuery,
  USAGE_QUERY_TRPC_OPTIONS,
  useLoadUsageExport,
  useUsageDashboard,
  useUsageTable,
  useUsageTimeseries,
} = createRequire(__filename)('./hooks') as typeof HooksModule;

const HOUR_MS = 60 * 60 * 1000;
const USAGE_STALE_TIME_MS = 5 * 60 * 1000;
const USAGE_TRPC_OPTIONS = { trpc: { context: { skipBatch: true } } };

describe('periodToDateRange', () => {
  it('ends rolling windows at the next whole UTC hour and starts them an hour earlier', () => {
    const now = new Date('2026-12-07T10:25:42.123Z');
    expect(periodToDateRange('7d', now)).toEqual({
      startDate: '2026-11-30T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('30d', now)).toEqual({
      startDate: '2026-11-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(periodToDateRange('1y', now)).toEqual({
      startDate: '2025-12-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  it('always covers the period back from now', () => {
    for (const iso of [
      '2026-12-07T23:30:00.000Z',
      '2026-12-31T23:30:00.000Z',
      '2028-02-29T23:59:00.000Z',
      '2029-02-28T23:30:00.000Z',
    ]) {
      const now = new Date(iso);
      for (const [period, days] of [
        ['7d', 7],
        ['30d', 30],
      ] as const) {
        const range = periodToDateRange(period, now);
        expect(Date.parse(range.startDate)).toBeLessThanOrEqual(
          now.getTime() - days * 24 * HOUR_MS
        );
        expect(Date.parse(range.endDate)).toBeGreaterThanOrEqual(now.getTime());
      }
      const yearAgo = new Date(now);
      yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
      const year = periodToDateRange('1y', now);
      const yearStart = Date.parse(year.startDate);
      // Across a leap day the compute charges limit wins over the extra hour.
      if (Date.parse(year.endDate) - yearStart < 366 * 24 * HOUR_MS) {
        expect(yearStart).toBeLessThanOrEqual(yearAgo.getTime());
      }
    }
  });

  it('keeps an end that is exactly on an hour boundary', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(periodToDateRange('7d', now).endDate).toBe('2026-12-07T10:00:00.000Z');
  });

  it('returns the same range for every moment within an hour', () => {
    const first = periodToDateRange('30d', new Date('2026-12-07T10:00:00.001Z'));
    const last = periodToDateRange('30d', new Date('2026-12-07T11:00:00.000Z'));
    expect(last).toEqual(first);
  });

  it('starts today at UTC midnight and ends at the next whole hour', () => {
    expect(periodToDateRange('today', new Date('2026-12-07T10:25:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  it('keeps today anchored to the current day in its last hour', () => {
    expect(periodToDateRange('today', new Date('2026-12-07T23:30:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-08T00:00:00.000Z',
    });
  });

  it('never returns an empty window for today at UTC midnight', () => {
    const range = periodToDateRange('today', new Date('2026-12-07T00:00:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBe(HOUR_MS);
  });

  it('leaves yesterday on whole UTC days', () => {
    expect(periodToDateRange('yesterday', new Date('2026-12-07T10:25:42.123Z'))).toEqual({
      startDate: '2026-12-06T00:00:00.000Z',
      endDate: '2026-12-07T00:00:00.000Z',
    });
  });

  it('keeps a year within the compute charges one-year limit across a leap day', () => {
    const range = periodToDateRange('1y', new Date('2028-12-07T10:25:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBeLessThanOrEqual(
      366 * 24 * HOUR_MS
    );
  });
});

type ExportArgs = Parameters<typeof useLoadUsageExport>[0];

function exportArgs(overrides: Partial<ExportArgs> = {}): ExportArgs {
  return {
    organizationId: 'org-1',
    dateRange: {
      startDate: '2026-12-01T00:00:00.000Z',
      endDate: '2026-12-08T00:00:00.000Z',
    },
    granularity: 'day',
    costSource: 'cost',
    filters: EMPTY_FILTERS,
    groupBy: ['user', 'project'],
    userOrganizationIds: ['org-1'],
    isKnownUser: () => false,
    ...overrides,
  };
}

describe('useLoadUsageExport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryClient.query.mockReset();
  });

  it('requests export rows and resolves deduped unknown users up to the lookup cap', async () => {
    const rows = [
      { dimensions: {} },
      { dimensions: { user: '' } },
      { dimensions: { user: 'known-user' } },
      { dimensions: { user: 'u-0' } },
      { dimensions: { user: 'known-user' } },
      ...Array.from({ length: 1005 }, (_, index) => ({
        dimensions: { user: `u-${index}` },
      })),
    ];
    const resolvedUsers = [{ id: 'u-0' }, { id: 'u-999' }];
    mockQueryClient.query
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ users: resolvedUsers });
    const args = exportArgs({
      organizationId: null,
      organizationIds: ['org-2', 'org-3'],
      userOrganizationIds: ['org-2', 'org-3'],
      isKnownUser: id => id === 'known-user',
    });

    await expect(useLoadUsageExport(args)()).resolves.toEqual({ rows, users: resolvedUsers });

    const expectedRowsInput = {
      ...commonFilters(args),
      groupBy: args.groupBy,
      limit: USAGE_TABLE_EXPORT_ROWS,
    };
    const expectedUserIds = Array.from({ length: 1000 }, (_, index) => `u-${index}`);

    expect(mockGetTableQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetTableQueryOptions).toHaveBeenCalledWith(expectedRowsInput, USAGE_TRPC_OPTIONS);
    expect(mockQueryClient.query).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        queryKey: ['getTable', expectedRowsInput],
        staleTime: USAGE_STALE_TIME_MS,
      })
    );
    expect(Object.values(mockQueryClient.query.mock.calls[0]?.[0] ?? {})).toContain(
      shouldRetryUsageQuery
    );
    expect(mockResolveOrgUsersQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockResolveOrgUsersQueryOptions).toHaveBeenCalledWith(
      { organizationIds: ['org-2', 'org-3'], userIds: expectedUserIds },
      USAGE_TRPC_OPTIONS
    );
    expect(mockQueryClient.query).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        queryKey: [
          'resolveOrgUsers',
          { organizationIds: ['org-2', 'org-3'], userIds: expectedUserIds },
        ],
        staleTime: USAGE_STALE_TIME_MS,
      })
    );
    expect(Object.values(mockQueryClient.query.mock.calls[1]?.[0] ?? {})).toContain(
      shouldRetryUsageQuery
    );
  });

  it('omits user resolution when userOrganizationIds is empty', async () => {
    const rows = [{ dimensions: { user: 'u-1' } }];
    mockQueryClient.query.mockResolvedValueOnce({ rows });
    const args = exportArgs({
      userOrganizationIds: [],
      isKnownUser: () => false,
    });

    await expect(useLoadUsageExport(args)()).resolves.toEqual({ rows, users: [] });

    expect(mockGetTableQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
    expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
  });

  it('omits user resolution when rows have no user dimensions', async () => {
    const rows = [{ dimensions: {} }, { dimensions: { user: '' } }];
    mockQueryClient.query.mockResolvedValueOnce({ rows });
    const args = exportArgs({
      userOrganizationIds: ['org-1'],
      isKnownUser: () => false,
    });

    await expect(useLoadUsageExport(args)()).resolves.toEqual({ rows, users: [] });

    expect(mockGetTableQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
    expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
  });

  it('omits user resolution when every user ID is already known', async () => {
    const rows = [{ dimensions: { user: 'known-a' } }, { dimensions: { user: 'known-b' } }];
    mockQueryClient.query.mockResolvedValueOnce({ rows });
    const args = exportArgs({
      userOrganizationIds: ['org-1'],
      isKnownUser: id => id === 'known-a' || id === 'known-b',
    });

    await expect(useLoadUsageExport(args)()).resolves.toEqual({ rows, users: [] });

    expect(mockGetTableQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
    expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
  });

  it('reuses inline table user labels and omits them from the follow-up lookup', async () => {
    const rows = [
      { dimensions: { user: 'inline-user' } },
      { dimensions: { user: 'missing-user' } },
    ];
    const inlineUsers = [{ id: 'inline-user', name: 'Inline', email: 'inline@example.test' }];
    const resolvedUsers = [{ id: 'missing-user', name: 'Missing', email: 'missing@example.test' }];
    mockQueryClient.query
      .mockResolvedValueOnce({ rows, users: inlineUsers })
      .mockResolvedValueOnce({ users: resolvedUsers });
    const args = exportArgs();

    await expect(useLoadUsageExport(args)()).resolves.toEqual({
      rows,
      users: [...inlineUsers, ...resolvedUsers],
    });

    expect(mockResolveOrgUsersQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockResolveOrgUsersQueryOptions).toHaveBeenCalledWith(
      { organizationIds: ['org-1'], userIds: ['missing-user'] },
      USAGE_TRPC_OPTIONS
    );
  });

  it('omits the follow-up lookup when inline table labels cover every user', async () => {
    const rows = [{ dimensions: { user: 'inline-a' } }, { dimensions: { user: 'inline-b' } }];
    const inlineUsers = [
      { id: 'inline-a', name: 'Inline A', email: 'inline-a@example.test' },
      { id: 'inline-b', name: 'Inline B', email: 'inline-b@example.test' },
    ];
    mockQueryClient.query.mockResolvedValueOnce({ rows, users: inlineUsers });
    const args = exportArgs();

    await expect(useLoadUsageExport(args)()).resolves.toEqual({ rows, users: inlineUsers });

    expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
    expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
  });
});

type PersonalPrefetchArgs = Parameters<typeof personalUsageQueryInputs>[0];

const personalDateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

function personalFilters(): UsageFilters {
  return {
    ...EMPTY_FILTERS,
    features: ['feature-a'],
    excludedFeatures: ['feature-b'],
    models: ['kilo/model'],
    excludedModels: ['kilo/legacy-model'],
    inferenceProviders: ['provider-a'],
    excludedInferenceProviders: ['provider-b'],
  };
}

function personalPrefetchArgs(overrides: Partial<PersonalPrefetchArgs> = {}): PersonalPrefetchArgs {
  return {
    dateRange: personalDateRange,
    granularity: 'day',
    costSource: 'cost',
    filters: personalFilters(),
    chartMetric: 'requests',
    groupBy: 'model',
    personalScope: 'personal-only',
    ...overrides,
  };
}

function personalHookArgs(overrides: Partial<UsageQueryCommonArgs> = {}): UsageQueryCommonArgs {
  return {
    organizationId: null,
    organizationIds: null,
    dateRange: personalDateRange,
    granularity: 'day',
    costSource: 'cost',
    filters: personalFilters(),
    personalScope: 'personal-only',
    viewAs: 'self',
    allowPartialHistory: true,
    accountFilter: 'all',
    ...overrides,
  };
}

function lastUseQueryOptions(): { queryKey: readonly unknown[] } {
  return mockUseQuery.mock.calls.at(-1)?.[0] as { queryKey: readonly unknown[] };
}

describe('usage hook query parity with SSR prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['personal-only', 'include-orgs'] as const)(
    'matches the SSR dashboard prefetch input and hydrated query key for %s',
    personalScope => {
      const prefetchArgs = personalPrefetchArgs({ personalScope });
      const inputs = personalUsageQueryInputs(prefetchArgs);
      const queryClient = new QueryClient();
      const seededData = { summary: { requestCount: 7 } };
      const prefetchOptions = mockGetDashboardQueryOptions(inputs.dashboard);
      queryClient.setQueryData(prefetchOptions.queryKey, seededData);

      for (const limits of [
        undefined,
        {
          featureLimit: USAGE_BREAKDOWN_LIMITS.feature,
          modelLimit: USAGE_BREAKDOWN_LIMITS.model,
          projectLimit: USAGE_BREAKDOWN_LIMITS.project,
          userLimit: USAGE_BREAKDOWN_LIMITS.user,
        },
      ]) {
        mockGetDashboardQueryOptions.mockClear();
        mockUseQuery.mockClear();

        useUsageDashboard({
          ...personalHookArgs({ personalScope }),
          includeUserBreakdown: false,
          ...(limits ?? {}),
        });

        expect(mockGetDashboardQueryOptions).toHaveBeenCalledTimes(1);
        expect(mockGetDashboardQueryOptions).toHaveBeenCalledWith(
          inputs.dashboard,
          USAGE_QUERY_TRPC_OPTIONS
        );
        expect(mockGetDashboardQueryOptions.mock.calls[0]?.[0]).toStrictEqual(inputs.dashboard);
        expect(lastUseQueryOptions().queryKey).toEqual(prefetchOptions.queryKey);
        expect(queryClient.getQueryData(lastUseQueryOptions().queryKey)).toBe(seededData);
      }
    }
  );

  it.each(['none', 'model'] as const)(
    'matches the SSR timeseries and table prefetch inputs and query keys for groupBy %s',
    groupBy => {
      const prefetchArgs = personalPrefetchArgs({ groupBy });
      const inputs = personalUsageQueryInputs(prefetchArgs);
      const queryClient = new QueryClient();
      const seededTimeseries = { timeseries: [{ date: '2026-01-02', requests: 3 }] };
      const seededTable = { rows: [{ dimensions: { model: 'kilo/model' } }] };
      const timeseriesPrefetchOptions = mockGetTimeseriesQueryOptions(inputs.timeseries);
      const tablePrefetchOptions = mockGetTableQueryOptions(inputs.table);
      queryClient.setQueryData(timeseriesPrefetchOptions.queryKey, seededTimeseries);
      queryClient.setQueryData(tablePrefetchOptions.queryKey, seededTable);

      mockGetTimeseriesQueryOptions.mockClear();
      mockUseQuery.mockClear();
      useUsageTimeseries({
        ...personalHookArgs(),
        metric: prefetchArgs.chartMetric,
        splitBy: groupBy === 'none' ? undefined : groupBy,
      });

      expect(mockGetTimeseriesQueryOptions).toHaveBeenCalledTimes(1);
      expect(mockGetTimeseriesQueryOptions).toHaveBeenCalledWith(
        inputs.timeseries,
        USAGE_QUERY_TRPC_OPTIONS
      );
      expect(mockGetTimeseriesQueryOptions.mock.calls[0]?.[0]).toStrictEqual(inputs.timeseries);
      expect(lastUseQueryOptions().queryKey).toEqual(timeseriesPrefetchOptions.queryKey);
      expect(queryClient.getQueryData(lastUseQueryOptions().queryKey)).toBe(seededTimeseries);

      mockGetTableQueryOptions.mockClear();
      mockUseQuery.mockClear();
      useUsageTable({
        ...personalHookArgs(),
        groupBy: groupBy === 'none' ? [] : [groupBy],
        limit: USAGE_BREAKDOWN_LIMITS.table,
      });

      expect(mockGetTableQueryOptions).toHaveBeenCalledTimes(1);
      expect(mockGetTableQueryOptions).toHaveBeenCalledWith(inputs.table, USAGE_QUERY_TRPC_OPTIONS);
      expect(mockGetTableQueryOptions.mock.calls[0]?.[0]).toStrictEqual(inputs.table);
      expect(lastUseQueryOptions().queryKey).toEqual(tablePrefetchOptions.queryKey);
      expect(queryClient.getQueryData(lastUseQueryOptions().queryKey)).toBe(seededTable);
    }
  );
});

describe('shouldRetryUsageQuery', () => {
  it('retries transient server, timeout, rate-limit, and network failures twice', () => {
    for (const error of [
      { data: { code: 'INTERNAL_SERVER_ERROR' } },
      { data: { code: 'TIMEOUT' } },
      { data: { code: 'TOO_MANY_REQUESTS' } },
      { data: { httpStatus: 408 } },
      { data: { httpStatus: 503 } },
      { shape: { data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } } },
      new TypeError('Failed to fetch'),
    ]) {
      expect(shouldRetryUsageQuery(0, error)).toBe(true);
      expect(shouldRetryUsageQuery(1, error)).toBe(true);
      expect(shouldRetryUsageQuery(2, error)).toBe(false);
    }
  });

  it('classifies HTTP-only tRPC errors by response status', () => {
    for (const status of [408, 429, 500, 502, 503]) {
      const error = { meta: { response: { status } } };
      expect(shouldRetryUsageQuery(0, error)).toBe(true);
      expect(shouldRetryUsageQuery(1, error)).toBe(true);
      expect(shouldRetryUsageQuery(2, error)).toBe(false);
    }

    for (const status of [400, 401, 403, 404]) {
      expect(shouldRetryUsageQuery(0, { meta: { response: { status } } })).toBe(false);
    }
    expect(
      shouldRetryUsageQuery(0, { shape: { data: { code: 'UNKNOWN', httpStatus: 400 } } })
    ).toBe(false);
  });

  it('fails fast on auth, client, not-found, and step-up errors', () => {
    for (const error of [
      { data: { code: 'UNAUTHORIZED' } },
      { data: { code: 'FORBIDDEN' } },
      { data: { code: 'BAD_REQUEST' } },
      { data: { code: 'NOT_FOUND' } },
      { data: { code: 'METHOD_NOT_SUPPORTED' } },
      { data: { code: 'PAYLOAD_TOO_LARGE' } },
      { data: { code: 'PRECONDITION_FAILED' } },
      { data: { code: 'INTERNAL_SERVER_ERROR', stepUp: { code: 'MFA_REQUIRED' } } },
      { data: { code: 'PARSE_ERROR' } },
    ]) {
      expect(shouldRetryUsageQuery(0, error)).toBe(false);
    }
  });

  it('fails fast on canonical codes even with a transient status or nested shape', () => {
    for (const error of [
      { data: { code: 'PAYLOAD_TOO_LARGE', httpStatus: 503 } },
      { shape: { data: { code: 'METHOD_NOT_SUPPORTED' } } },
      { shape: { data: { code: 'UNAUTHORIZED' } } },
    ]) {
      expect(shouldRetryUsageQuery(0, error)).toBe(false);
    }
  });
});
