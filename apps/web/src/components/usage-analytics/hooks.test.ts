import { createRequire } from 'node:module';
import { QueryClient } from '@tanstack/react-query';
import {
  commonFilters,
  EMPTY_FILTERS,
  personalUsageQueryInputs,
  USAGE_BREAKDOWN_LIMITS,
  USAGE_TABLE_EXPORT_ROWS,
  withUsageViewerKey,
  type UsageFilters,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';
import type * as HooksModule from './hooks';
import { installLinkedom } from '@/tests/setup/installLinkedom';

const mockViewerState: {
  status: string;
  id?: string;
  kiloUserId?: string;
} = { status: 'authenticated', id: 'viewer-1', kiloUserId: 'viewer-1' };
const mockUtsState = {
  status: 'authenticated',
  checkSettled: true,
  seedRetired: true,
  viewerRetained: true,
  identityReset: 0,
  viewerSession: 'session-a',
};
const mockQueryClient = {
  query: jest.fn(),
  getQueryData: jest.fn(),
  getQueryCache: jest.fn((): { subscribe: (listener: () => void) => () => void } => ({
    subscribe: jest.fn(() => () => undefined),
  })),
  cancelQueries: jest.fn(),
  removeQueries: jest.fn(),
};
const mockUseQuery = jest.fn();
const mockGetDashboardQueryFn = jest.fn();
const mockGetDashboardQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['getDashboard', input],
  queryFn: mockGetDashboardQueryFn,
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
    useState: (initial: unknown) => [
      typeof initial === 'function' ? (initial as () => unknown)() : initial,
      jest.fn(),
    ],
    useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewerState,
  useUtsBrowserStatus: () => mockUtsState,
}));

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
        queryKey: ['getTable', expectedRowsInput, 'viewer-1'],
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
          'viewer-1',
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

function lastUseQueryOptions(): {
  queryKey: readonly unknown[];
  enabled?: boolean;
  queryFn: (context?: unknown) => Promise<Record<string, unknown>>;
  retry: boolean;
  staleTime: number | ((query: { state: { data: unknown } }) => number);
} {
  return mockUseQuery.mock.calls.at(-1)?.[0] as {
    queryKey: readonly unknown[];
    enabled?: boolean;
    queryFn: (context?: unknown) => Promise<Record<string, unknown>>;
    retry: boolean;
    staleTime: number | ((query: { state: { data: unknown } }) => number);
  };
}

describe('usage hook query parity with SSR prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['personal-only', 'include-orgs'] as const)(
    'matches the SSR consolidated dashboard input and hydrated query key for %s',
    personalScope => {
      const prefetchArgs = personalPrefetchArgs({ personalScope });
      const inputs = personalUsageQueryInputs(prefetchArgs);
      const queryClient = new QueryClient();
      const seededData = { summary: { requestCount: 7 } };
      const prefetchOptions = mockGetDashboardQueryOptions(inputs.dashboard);
      const scopedPrefetchKey = withUsageViewerKey(prefetchOptions.queryKey, 'viewer-1');
      queryClient.setQueryData(scopedPrefetchKey, seededData);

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
          metric: prefetchArgs.chartMetric,
          splitBy: prefetchArgs.groupBy === 'none' ? undefined : prefetchArgs.groupBy,
          tableGroupBy: prefetchArgs.groupBy === 'none' ? [] : [prefetchArgs.groupBy],
          tableLimit: USAGE_BREAKDOWN_LIMITS.table,
          ...(limits ?? {}),
        });

        expect(mockGetDashboardQueryOptions).toHaveBeenCalledTimes(1);
        expect(mockGetDashboardQueryOptions).toHaveBeenCalledWith(
          inputs.dashboard,
          USAGE_QUERY_TRPC_OPTIONS
        );
        expect(mockGetDashboardQueryOptions.mock.calls[0]?.[0]).toStrictEqual(inputs.dashboard);
        expect(lastUseQueryOptions().queryKey).toEqual(scopedPrefetchKey);
        expect(queryClient.getQueryData(lastUseQueryOptions().queryKey)).toBe(seededData);
      }
    }
  );

  it.each(['none', 'model'] as const)(
    'requests timeseries, table, metric, and grouping through one dashboard query for groupBy %s',
    groupBy => {
      const prefetchArgs = personalPrefetchArgs({ groupBy });
      const inputs = personalUsageQueryInputs(prefetchArgs);
      const queryClient = new QueryClient();
      const seededData = { summary: { requestCount: 7 } };
      const prefetchOptions = mockGetDashboardQueryOptions(inputs.dashboard);
      const scopedPrefetchKey = withUsageViewerKey(prefetchOptions.queryKey, 'viewer-1');
      queryClient.setQueryData(scopedPrefetchKey, seededData);

      mockGetDashboardQueryOptions.mockClear();
      mockUseQuery.mockClear();
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: prefetchArgs.chartMetric,
        splitBy: groupBy === 'none' ? undefined : groupBy,
        tableGroupBy: groupBy === 'none' ? [] : [groupBy],
      });

      expect(mockGetDashboardQueryOptions).toHaveBeenCalledTimes(1);
      expect(mockGetDashboardQueryOptions).toHaveBeenCalledWith(
        inputs.dashboard,
        USAGE_QUERY_TRPC_OPTIONS
      );
      expect(mockGetDashboardQueryOptions.mock.calls[0]?.[0]).toStrictEqual(inputs.dashboard);
      expect(mockGetTimeseriesQueryOptions).not.toHaveBeenCalled();
      expect(mockGetTableQueryOptions).not.toHaveBeenCalled();
      expect(lastUseQueryOptions().queryKey).toEqual(scopedPrefetchKey);
      expect(queryClient.getQueryData(lastUseQueryOptions().queryKey)).toBe(seededData);
    }
  );
});

describe('usage viewer scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryClient.query.mockReset();
  });

  afterEach(() => {
    mockViewerState.status = 'authenticated';
    mockViewerState.id = 'viewer-1';
    mockViewerState.kiloUserId = 'viewer-1';
  });

  it('refuses an export when no active viewer session is available', async () => {
    mockViewerState.status = 'unauthenticated';
    mockViewerState.id = undefined;
    mockViewerState.kiloUserId = undefined;
    const args = exportArgs();

    await expect(useLoadUsageExport(args)()).rejects.toThrow(
      'Usage export requires an active viewer session'
    );
    expect(mockQueryClient.query).not.toHaveBeenCalled();
  });

  it('disables dashboard fetching and appends a signed-out scope when signed out', () => {
    mockViewerState.status = 'unauthenticated';
    mockViewerState.id = undefined;
    mockViewerState.kiloUserId = undefined;
    mockUseQuery.mockClear();
    mockGetDashboardQueryOptions.mockClear();

    useUsageDashboard({
      ...personalHookArgs(),
      includeUserBreakdown: false,
      metric: 'cost',
    });

    const options = lastUseQueryOptions();
    expect(options.enabled).toBe(false);
    expect(options.queryKey).toEqual(['getDashboard', expect.any(Object), 'signed-out']);
  });
});

describe('usage viewer scope lifecycle', () => {
  let dom: ReturnType<typeof installLinkedom>;

  function resetMockState() {
    mockViewerState.status = 'authenticated';
    mockViewerState.id = 'viewer-1';
    mockViewerState.kiloUserId = 'viewer-1';
    mockUtsState.status = 'authenticated';
    mockUtsState.checkSettled = true;
    mockUtsState.seedRetired = true;
    mockUtsState.viewerRetained = true;
    mockUtsState.identityReset = 0;
    mockUtsState.viewerSession = 'session-a';
    mockQueryClient.query.mockReset();
    mockQueryClient.getQueryData.mockReset();
    mockQueryClient.getQueryCache.mockReset();
    mockQueryClient.getQueryCache.mockImplementation(() => ({
      subscribe: jest.fn(() => () => undefined),
    }));
    mockQueryClient.cancelQueries.mockReset();
    mockQueryClient.removeQueries.mockReset();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    resetMockState();
    dom = installLinkedom();
  });

  afterEach(() => {
    resetMockState();
    dom.cleanup();
  });

  async function loadRealHooks() {
    dom.document.oninput = null;
    Object.defineProperty(dom.window, 'location', {
      value: { href: 'https://example.test/', protocol: 'https:' },
      configurable: true,
      writable: true,
    });
    jest.resetModules();
    jest.doMock('react', () => jest.requireActual('react'));
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const hooks = await import('./hooks');
    return { React, createRoot, hooks };
  }

  function dispatchPeerSignOut() {
    const storage = new dom.window.Event('storage');
    Object.assign(storage, {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      storageArea: null,
    });
    dom.window.dispatchEvent(storage);
  }

  it('only exposes the seeded user while the seed is visible', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    let latest: ReturnType<typeof hooks.useUsageViewerScope> | undefined;
    function Probe() {
      latest = hooks.useUsageViewerScope();
      return null;
    }
    const root = createRoot(dom.container);
    try {
      mockViewerState.status = 'loading';
      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      mockUtsState.status = 'loading';
      mockUtsState.checkSettled = false;
      mockUtsState.seedRetired = false;
      mockQueryClient.getQueryData.mockReturnValue({ id: 'seed-user' });
      await React.act(async () => {
        root.render(React.createElement(Probe));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: 'seed-user',
        viewerIdentityKey: null,
        active: true,
        peerSignedOut: false,
      });

      mockUtsState.seedRetired = true;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: null,
        viewerIdentityKey: null,
        active: false,
        peerSignedOut: false,
      });

      mockUtsState.seedRetired = false;
      mockUtsState.checkSettled = true;
      mockViewerState.status = 'authenticated';
      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      mockUtsState.viewerRetained = false;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 2 }));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: null,
        viewerIdentityKey: null,
        active: false,
        peerSignedOut: false,
      });
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('updates the seeded viewer when the SSR user entry arrives after mount', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    let latest: ReturnType<typeof hooks.useUsageViewerScope> | undefined;
    function Probe() {
      latest = hooks.useUsageViewerScope();
      return null;
    }
    let onCacheChange: (() => void) | undefined;
    mockQueryClient.getQueryCache.mockReturnValue({
      subscribe: (listener: () => void) => {
        onCacheChange = listener;
        return () => undefined;
      },
    });
    mockViewerState.status = 'loading';
    mockViewerState.id = undefined;
    mockViewerState.kiloUserId = undefined;
    mockUtsState.status = 'loading';
    mockUtsState.checkSettled = false;
    mockUtsState.seedRetired = false;
    mockQueryClient.getQueryData.mockReturnValue(undefined);
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: null,
        viewerIdentityKey: null,
        active: false,
        peerSignedOut: false,
      });

      mockQueryClient.getQueryData.mockReturnValue({ id: 'seed-user' });
      await React.act(async () => {
        onCacheChange?.();
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: 'seed-user',
        viewerIdentityKey: null,
        active: true,
        peerSignedOut: false,
      });
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('shares one storage listener and clears a peer sign-out on direct session replacement', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    let latest: ReturnType<typeof hooks.useUsageViewerScope> | undefined;
    function TwoProbes({ tick = 0 }: { tick?: number }) {
      latest = hooks.useUsageViewerScope();
      hooks.useUsageViewerScope();
      return React.createElement('span', { 'data-tick': tick });
    }
    const addListener = jest.spyOn(dom.window, 'addEventListener');
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(TwoProbes));
        await Promise.resolve();
      });
      const storageListeners = addListener.mock.calls.filter(([type]) => type === 'storage');
      expect(storageListeners).toHaveLength(1);
      expect(latest).toEqual({
        viewerId: 'viewer-1',
        viewerIdentityKey: 'viewer-1:session-a:0',
        active: true,
        peerSignedOut: false,
      });

      await React.act(async () => {
        dispatchPeerSignOut();
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: null,
        viewerIdentityKey: 'viewer-1:session-a:0',
        active: false,
        peerSignedOut: true,
      });
      expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
        queryKey: [['usageAnalytics']],
      });
      expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: [['organizations', 'subOrganizations', 'usage']],
      });

      mockUtsState.viewerSession = 'session-b';
      await React.act(async () => {
        root.render(React.createElement(TwoProbes, { tick: 1 }));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: 'viewer-1',
        viewerIdentityKey: 'viewer-1:session-b:0',
        active: true,
        peerSignedOut: false,
      });
    } finally {
      addListener.mockRestore();
      React.act(() => root.unmount());
    }
  });

  it('resumes when a peer sign-out is followed by an identity-reset revalidation', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    let latest: ReturnType<typeof hooks.useUsageViewerScope> | undefined;
    function Probe() {
      latest = hooks.useUsageViewerScope();
      return null;
    }
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: 'viewer-1',
        viewerIdentityKey: 'viewer-1:session-a:0',
        active: true,
        peerSignedOut: false,
      });

      await React.act(async () => {
        dispatchPeerSignOut();
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: null,
        viewerIdentityKey: 'viewer-1:session-a:0',
        active: false,
        peerSignedOut: true,
      });

      mockUtsState.identityReset = 1;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      expect(latest).toEqual({
        viewerId: 'viewer-1',
        viewerIdentityKey: 'viewer-1:session-a:1',
        active: true,
        peerSignedOut: false,
      });
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('finishes an export when the seeded identity is verified by the live session', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    const pendingRows = Promise.withResolvers<{
      rows: Array<{ dimensions: { user?: string } }>;
      users: Array<{ id: string }>;
    }>();
    mockQueryClient.query.mockImplementationOnce(() => pendingRows.promise);
    mockViewerState.status = 'loading';
    mockViewerState.id = undefined;
    mockViewerState.kiloUserId = undefined;
    mockUtsState.status = 'loading';
    mockUtsState.checkSettled = false;
    mockUtsState.seedRetired = false;
    mockQueryClient.getQueryData.mockReturnValue({ id: 'seed-user' });
    let latestExport: (() => Promise<unknown>) | undefined;
    function Probe() {
      latestExport = hooks.useLoadUsageExport(exportArgs());
      return null;
    }
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      const exportPromise = latestExport!();

      mockViewerState.status = 'authenticated';
      mockViewerState.id = 'seed-user';
      mockViewerState.kiloUserId = 'seed-user';
      mockUtsState.status = 'authenticated';
      mockUtsState.checkSettled = true;
      mockUtsState.seedRetired = true;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 2 }));
        await Promise.resolve();
      });
      await React.act(async () => {
        pendingRows.resolve({ rows: [], users: [] });
        await Promise.resolve();
      });

      await expect(exportPromise).resolves.toEqual({ rows: [], users: [] });
      expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('refuses an export continuation after the viewer signs out mid-flight', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    const pendingRows = Promise.withResolvers<{
      rows: Array<{ dimensions: { user?: string } }>;
      users: Array<{ id: string }>;
    }>();
    mockQueryClient.query
      .mockImplementationOnce(() => pendingRows.promise)
      .mockResolvedValue({
        users: [],
      });
    let latestExport: (() => Promise<unknown>) | undefined;
    function Probe() {
      latestExport = hooks.useLoadUsageExport(exportArgs());
      return null;
    }
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      const exportPromise = latestExport!();
      const rejection = expect(exportPromise).rejects.toThrow(
        'Usage export requires an active viewer session'
      );

      mockViewerState.status = 'unauthenticated';
      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 2 }));
        await Promise.resolve();
      });
      await React.act(async () => {
        pendingRows.resolve({ rows: [{ dimensions: { user: 'u-1' } }], users: [] });
        await Promise.resolve();
      });

      await rejection;
      expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
      expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('refuses an export continuation after the viewer session or identity reset changes mid-flight', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    for (const change of [
      () => {
        mockUtsState.viewerSession = 'session-b';
      },
      () => {
        mockUtsState.identityReset = 1;
      },
    ]) {
      mockUtsState.viewerSession = 'session-a';
      mockUtsState.identityReset = 0;
      const pendingRows = Promise.withResolvers<{
        rows: Array<{ dimensions: { user?: string } }>;
        users: Array<{ id: string }>;
      }>();
      mockQueryClient.query.mockReset();
      mockQueryClient.query.mockImplementationOnce(() => pendingRows.promise);
      let latestExport: (() => Promise<unknown>) | undefined;
      function Probe() {
        latestExport = hooks.useLoadUsageExport(exportArgs());
        return null;
      }
      const root = createRoot(dom.container);
      try {
        await React.act(async () => {
          root.render(React.createElement(Probe, { tick: 1 }));
          await Promise.resolve();
        });
        const exportPromise = latestExport!();
        const rejection = expect(exportPromise).rejects.toThrow(
          'Usage export requires an active viewer session'
        );

        await React.act(async () => {
          change();
          root.render(React.createElement(Probe, { tick: 2 }));
          await Promise.resolve();
        });
        await React.act(async () => {
          pendingRows.resolve({ rows: [{ dimensions: { user: 'u-1' } }], users: [] });
          await Promise.resolve();
        });

        await rejection;
        expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
        expect(mockResolveOrgUsersQueryOptions).not.toHaveBeenCalled();
      } finally {
        React.act(() => root.unmount());
      }
    }
  });

  it('refuses an export continuation after the viewer signs out while resolving users', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    const pendingUsers = Promise.withResolvers<{ users: Array<{ id: string }> }>();
    mockQueryClient.query
      .mockResolvedValueOnce({ rows: [{ dimensions: { user: 'u-1' } }], users: [] })
      .mockImplementationOnce(() => pendingUsers.promise);
    let latestExport: (() => Promise<unknown>) | undefined;
    function Probe() {
      latestExport = hooks.useLoadUsageExport(exportArgs());
      return null;
    }
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      const exportPromise = latestExport!();
      const rejection = expect(exportPromise).rejects.toThrow(
        'Usage export requires an active viewer session'
      );
      await React.act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockQueryClient.query).toHaveBeenCalledTimes(2);

      mockViewerState.status = 'unauthenticated';
      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 2 }));
        await Promise.resolve();
      });
      await React.act(async () => {
        pendingUsers.resolve({ users: [{ id: 'u-1' }] });
        await Promise.resolve();
      });

      await rejection;
    } finally {
      React.act(() => root.unmount());
    }
  });

  it('refuses an export that resolves in the same microtask turn as a peer sign-out notice', async () => {
    const { React, createRoot, hooks } = await loadRealHooks();
    const pendingRows = Promise.withResolvers<{
      rows: Array<{ dimensions: { user?: string } }>;
      users: Array<{ id: string }>;
    }>();
    mockQueryClient.query.mockImplementationOnce(() => pendingRows.promise);
    let latestExport: (() => Promise<unknown>) | undefined;
    function Probe() {
      latestExport = hooks.useLoadUsageExport(exportArgs());
      return null;
    }
    const root = createRoot(dom.container);
    try {
      await React.act(async () => {
        root.render(React.createElement(Probe, { tick: 1 }));
        await Promise.resolve();
      });
      const exportPromise = latestExport!();
      const rejection = expect(exportPromise).rejects.toThrow(
        'Usage export requires an active viewer session'
      );

      dispatchPeerSignOut();
      pendingRows.resolve({ rows: [{ dimensions: { user: 'u-1' } }], users: [] });
      await rejection;
      await React.act(async () => {
        await Promise.resolve();
      });
      expect(mockQueryClient.query).toHaveBeenCalledTimes(1);
    } finally {
      React.act(() => root.unmount());
    }
  });
});

describe('useUsageDashboard widget error retries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetDashboardQueryFn.mockReset();
  });

  const retryableWidgetError = {
    timeseries: { code: 'INTERNAL_SERVER_ERROR', message: 'Usage data temporarily unavailable' },
  };

  it('retries retryable widget errors twice with bounded backoff and returns recovered data', async () => {
    jest.useFakeTimers();
    try {
      const recovered = { summary: { requestCount: 7 } };
      mockGetDashboardQueryFn
        .mockResolvedValueOnce({ errors: retryableWidgetError })
        .mockResolvedValueOnce({
          errors: {
            table: { code: 'TIMEOUT', message: 'Usage data temporarily unavailable' },
          },
        })
        .mockResolvedValueOnce(recovered);
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const result = lastUseQueryOptions().queryFn({});
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(999);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(2000);
      await expect(result).resolves.toBe(recovered);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares the retry budget with retry transport failures and preserves partial data', async () => {
    jest.useFakeTimers();
    try {
      const partial = { summary: { requestCount: 7 }, errors: retryableWidgetError };
      mockGetDashboardQueryFn
        .mockResolvedValueOnce(partial)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const result = lastUseQueryOptions().queryFn({});
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1000);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(2000);
      await expect(result).resolves.toBe(partial);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rethrows a non-retryable error from a widget retry instead of returning stale partial data', async () => {
    jest.useFakeTimers();
    try {
      const partial = { summary: { requestCount: 7 }, errors: retryableWidgetError };
      const unauthorized = { data: { code: 'UNAUTHORIZED' } };
      mockGetDashboardQueryFn.mockResolvedValueOnce(partial).mockRejectedValueOnce(unauthorized);
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const result = lastUseQueryOptions().queryFn({});
      const rejection = expect(result).rejects.toBe(unauthorized);
      await jest.advanceTimersByTimeAsync(1000);
      await rejection;
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares one retry budget across initial transport failures and widget retries', async () => {
    jest.useFakeTimers();
    try {
      const partial = { summary: { requestCount: 7 }, errors: retryableWidgetError };
      mockGetDashboardQueryFn
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(partial);
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const options = lastUseQueryOptions();
      expect(options.retry).toBe(false);
      const result = options.queryFn({});
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1000);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(2000);
      await expect(result).resolves.toBe(partial);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(3);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects the last transport error when initial retries exhaust without partial data', async () => {
    jest.useFakeTimers();
    try {
      const networkError = new TypeError('Failed to fetch');
      mockGetDashboardQueryFn
        .mockRejectedValueOnce(networkError)
        .mockRejectedValueOnce(networkError)
        .mockRejectedValueOnce(networkError);
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const result = lastUseQueryOptions().queryFn({});
      const rejection = expect(result).rejects.toBe(networkError);
      await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(2000);
      await rejection;
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails fast on a non-retryable initial transport error', async () => {
    const unauthorized = { data: { code: 'UNAUTHORIZED' } };
    mockGetDashboardQueryFn.mockRejectedValue(unauthorized);
    useUsageDashboard({
      ...personalHookArgs(),
      includeUserBreakdown: false,
      metric: 'cost',
    });

    await expect(lastUseQueryOptions().queryFn({})).rejects.toBe(unauthorized);
    expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
  });

  it('returns the final partial dashboard after exhausting retries and marks it stale', async () => {
    jest.useFakeTimers();
    try {
      const partial = { summary: { requestCount: 7 }, errors: retryableWidgetError };
      mockGetDashboardQueryFn.mockResolvedValue(partial);
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const options = lastUseQueryOptions();
      const result = options.queryFn({});
      await jest.advanceTimersByTimeAsync(1000);
      await jest.advanceTimersByTimeAsync(2000);
      await expect(result).resolves.toBe(partial);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(3);
      expect(typeof options.staleTime).toBe('function');
      if (typeof options.staleTime !== 'function') throw new Error('staleTime function missing');
      expect(options.staleTime({ state: { data: partial } })).toBe(0);
      expect(options.staleTime({ state: { data: { summary: { requestCount: 7 } } } })).toBe(
        USAGE_STALE_TIME_MS
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not retry non-retryable widget errors', async () => {
    const partial = {
      errors: { summary: { code: 'UNAUTHORIZED', message: 'Unauthorized' } },
    };
    mockGetDashboardQueryFn.mockResolvedValue(partial);
    useUsageDashboard({
      ...personalHookArgs(),
      includeUserBreakdown: false,
      metric: 'cost',
    });

    await expect(lastUseQueryOptions().queryFn({})).resolves.toBe(partial);
    expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending widget retry timer when the query signal aborts', async () => {
    jest.useFakeTimers();
    try {
      mockGetDashboardQueryFn.mockResolvedValue({ errors: retryableWidgetError });
      useUsageDashboard({
        ...personalHookArgs(),
        includeUserBreakdown: false,
        metric: 'cost',
      });

      const controller = new AbortController();
      const result = lastUseQueryOptions().queryFn({ signal: controller.signal });
      await jest.advanceTimersByTimeAsync(500);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);

      controller.abort();
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });

      await jest.advanceTimersByTimeAsync(5000);
      expect(jest.getTimerCount()).toBe(0);
      expect(mockGetDashboardQueryFn).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not fetch when the query signal is already aborted', async () => {
    useUsageDashboard({
      ...personalHookArgs(),
      includeUserBreakdown: false,
      metric: 'cost',
    });

    const controller = new AbortController();
    controller.abort();

    await expect(
      lastUseQueryOptions().queryFn({ signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockGetDashboardQueryFn).not.toHaveBeenCalled();
  });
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
