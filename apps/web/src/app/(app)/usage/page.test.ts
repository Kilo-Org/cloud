import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import { personalUsageQueryInputs } from '@/components/usage-analytics/usage-query-inputs';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const FIXED_NOW = new Date('2026-12-18T12:34:56.789Z');

const SUMMARY_DATA = { costMicrodollars: 0, requestCount: 0 };
const TIMESERIES_DATA = { timeseries: [], effectiveGranularity: 'hour' };
const TABLE_DATA = { rows: [], effectiveGranularity: 'hour' };
function breakdownData(dimension: string) {
  return { breakdown: [], totalValue: 0, effectiveGranularity: dimension };
}
const DASHBOARD_DATA = {
  summary: SUMMARY_DATA,
  timeseries: TIMESERIES_DATA,
  featureBreakdown: breakdownData('feature'),
  modelBreakdown: breakdownData('model'),
  projectBreakdown: breakdownData('project'),
  benchmarkCharges: {
    status: 'empty',
    totalCostMicrodollars: 0,
    totalRequestCount: 0,
    pools: [],
    hasMorePools: false,
  },
  table: TABLE_DATA,
  users: [],
};

const AUTH = { user: { id: 'user-1' } };

const mockGetUserFromAuthOrRedirect =
  jest.fn<(loggedOutRedirectUrl?: string) => Promise<Record<string, unknown>>>();
const mockGetServerComponentUserOrRedirect = jest.fn<
  (loggedOutRedirectUrl?: string) => Promise<{
    auth: Record<string, unknown>;
    user: Record<string, unknown>;
  }>
>();
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockGetRequestUserOrganizationsForSidebar = jest.fn<(userId: string) => Promise<unknown[]>>();
const mockGetDashboard = jest.fn(async (_input: unknown) => DASHBOARD_DATA);
const mockGetTimeseries = jest.fn(async (_input: unknown) => TIMESERIES_DATA);
const mockGetTable = jest.fn(async (_input: unknown) => TABLE_DATA);
const mockDashboardQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['usageAnalytics', 'getDashboard', input],
  queryFn: () => mockGetDashboard(input),
}));
const mockTimeseriesQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['usageAnalytics', 'getTimeseries', input],
  queryFn: () => mockGetTimeseries(input),
}));
const mockTableQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['usageAnalytics', 'getTable', input],
  queryFn: () => mockGetTable(input),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  usageAnalytics: {
    getDashboard: { queryOptions: mockDashboardQueryOptions },
    getTimeseries: { queryOptions: mockTimeseriesQueryOptions },
    getTable: { queryOptions: mockTableQueryOptions },
  },
}));
const mockUsageAnalyticsDashboard = jest.fn((_props: unknown) => null);
const mockHeaders = jest.fn<() => Promise<Headers>>();

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@/lib/organizations/server-component-organizations', () => ({
  getRequestUserOrganizationsForSidebar: mockGetRequestUserOrganizationsForSidebar,
}));
jest.mock('@/components/usage-analytics/UsageAnalyticsDashboard', () => ({
  UsageAnalyticsDashboard: mockUsageAnalyticsDashboard,
}));
jest.mock('@/components/chatgpt/ChatGptUsageLink', () => ({ ChatGptUsageLink: () => null }));

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedState(node: React.ReactNode): { queries?: unknown[] } {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return boundary.props.state as { queries?: unknown[] };
}

function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function loadPage() {
  return (await import('./page')).default;
}

async function loadPageElement(searchParams: Record<string, string | string[]> = {}) {
  const UsagePage = await loadPage();
  return await UsagePage({ searchParams: Promise.resolve(searchParams) });
}

function expectedInputs(state: Partial<Parameters<typeof personalUsageQueryInputs>[0]> = {}) {
  return personalUsageQueryInputs({
    dateRange: periodToDateRange('7d', FIXED_NOW),
    granularity: 'hour',
    costSource: 'cost',
    filters: {
      features: [],
      excludedFeatures: [],
      models: [],
      excludedModels: [],
      modes: [],
      excludedModes: [],
      userIds: [],
      excludedUserIds: [],
      inferenceProviders: [],
      excludedInferenceProviders: [],
      projects: [],
      excludedProjects: [],
    },
    chartMetric: 'cost',
    groupBy: 'none',
    personalScope: 'personal-only',
    ...state,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: FIXED_NOW });
  mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
  mockGetServerComponentUserOrRedirect.mockResolvedValue({
    auth: AUTH,
    user: { id: 'user-1' },
  });
  mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  mockGetRequestUserOrganizationsForSidebar.mockResolvedValue([
    { organizationId: 'org-1', organizationName: 'Acme', role: 'owner' },
  ]);
  mockGetDashboard.mockResolvedValue(DASHBOARD_DATA);
  mockGetTimeseries.mockResolvedValue(TIMESERIES_DATA);
  mockGetTable.mockResolvedValue(TABLE_DATA);
  mockHeaders.mockResolvedValue(new Headers());
  mockCreateTRPCOptionsProxy.mockImplementation((_args: unknown) => ({
    usageAnalytics: {
      getDashboard: { queryOptions: mockDashboardQueryOptions },
      getTimeseries: { queryOptions: mockTimeseriesQueryOptions },
      getTable: { queryOptions: mockTableQueryOptions },
    },
  }));
});

afterEach(() => {
  jest.useRealTimers();
});

describe('UsagePage overview prefetch', () => {
  it('hydrates the single consolidated overview query so the settled states paint first', async () => {
    const page = await loadPageElement();
    const inputs = expectedInputs();

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith();
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    expect(mockDashboardQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockDashboardQueryOptions).toHaveBeenCalledWith(inputs.dashboard);
    expect(mockTimeseriesQueryOptions).not.toHaveBeenCalled();
    expect(mockTableQueryOptions).not.toHaveBeenCalled();
    expect(mockGetTimeseries).not.toHaveBeenCalled();
    expect(mockGetTable).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toHaveLength(1);
    expect(hydratedQueryData(page, ['usageAnalytics', 'getDashboard', inputs.dashboard])).toEqual(
      DASHBOARD_DATA
    );
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it('runs the consolidated overview query in one shared read scope and clears it after prefetch', async () => {
    const scopes: ReturnType<typeof currentUsageReadScope>[] = [];
    let cachedLookups = 0;
    const recordScope = () => {
      const scope = currentUsageReadScope();
      scopes.push(scope);
      if (scope) {
        void scope.get(`lookup:${cachedLookups++}`, () => 'value');
        expect(scope.size).toBeGreaterThan(0);
      }
    };
    mockGetDashboard.mockImplementation(async () => {
      recordScope();
      return DASHBOARD_DATA;
    });

    const page = await loadPageElement();

    expect(hydratedState(page).queries).toHaveLength(1);
    expect(scopes).toHaveLength(1);
    const scope = scopes[0];
    expect(scope).toBeDefined();
    expect(scope!.size).toBe(0);
    expect(currentUsageReadScope()).toBeUndefined();
  });

  it('matches the deep-linked filters, grouping, and scope that the client resolves', async () => {
    const inputs = expectedInputs({
      dateRange: periodToDateRange('30d', FIXED_NOW),
      granularity: 'day',
      costSource: 'market',
      chartMetric: 'requests',
      groupBy: 'model',
      personalScope: 'include-orgs',
      filters: {
        features: ['feature-a', 'feature-b'],
        excludedFeatures: [],
        models: [],
        excludedModels: [],
        modes: ['code'],
        excludedModes: [],
        userIds: [],
        excludedUserIds: [],
        inferenceProviders: [],
        excludedInferenceProviders: [],
        projects: [],
        excludedProjects: [],
      },
    });

    const page = await loadPageElement({
      period: '30d',
      granularity: 'day',
      costSource: 'market',
      metric: 'requests',
      group: 'model',
      personalView: 'all-usage',
      'filter.include.feature': 'feature-a,feature-b',
      'filter.include.mode': 'code',
    });

    expect(mockGetRequestUserOrganizationsForSidebar).toHaveBeenCalledWith('user-1');
    expect(mockDashboardQueryOptions).toHaveBeenCalledWith(inputs.dashboard);
    expect(mockTimeseriesQueryOptions).not.toHaveBeenCalled();
    expect(mockTableQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['usageAnalytics', 'getDashboard', inputs.dashboard])).toEqual(
      DASHBOARD_DATA
    );
  });

  it('clamps all-usage prefetch to personal-only when the caller has no organizations', async () => {
    mockGetRequestUserOrganizationsForSidebar.mockResolvedValue([]);
    const inputs = expectedInputs({ personalScope: 'personal-only' });

    const page = await loadPageElement({ personalView: 'all-usage' });

    expect(mockGetRequestUserOrganizationsForSidebar).toHaveBeenCalledWith('user-1');
    expect(mockDashboardQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockDashboardQueryOptions).toHaveBeenCalledWith(inputs.dashboard);
    expect(hydratedQueryData(page, ['usageAnalytics', 'getDashboard', inputs.dashboard])).toEqual(
      DASHBOARD_DATA
    );
  });

  it('does not read organization memberships for other personal scopes', async () => {
    await loadPageElement();
    await loadPageElement({ personalView: '00000000-0000-4000-8000-000000000001' });

    expect(mockGetRequestUserOrganizationsForSidebar).not.toHaveBeenCalled();
  });

  it('skips the prefetch after a failed organization membership lookup without hydrating', async () => {
    const failure = new Error('organizations unavailable');
    mockGetRequestUserOrganizationsForSidebar.mockRejectedValue(failure);

    const page = await loadPageElement({ personalView: 'all-usage' });

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toEqual([]);
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it('skips the prefetch when the organization membership lookup is slow', async () => {
    let resolveOrganizations: (organizations: unknown[]) => void = () => {};
    mockGetRequestUserOrganizationsForSidebar.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveOrganizations = resolve;
        })
    );
    const pagePromise = loadPageElement({ personalView: 'all-usage' });

    await jest.advanceTimersByTimeAsync(0);
    expect(mockGetRequestUserOrganizationsForSidebar).toHaveBeenCalledWith('user-1');

    await jest.advanceTimersByTimeAsync(1500);
    const page = await pagePromise;
    resolveOrganizations([]);
    await jest.advanceTimersByTimeAsync(0);

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toEqual([]);
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each<{ name: string; searchParams: Record<string, string>; expected: boolean }>([
    { name: 'overview view', searchParams: {}, expected: true },
    {
      name: 'unknown view falls back to overview',
      searchParams: { view: 'ai-usage' },
      expected: true,
    },
    { name: 'compute view', searchParams: { view: 'compute' }, expected: false },
    { name: 'spend-alerts view', searchParams: { view: 'spend-alerts' }, expected: false },
    { name: 'all-usage scope', searchParams: { personalView: 'all-usage' }, expected: true },
    {
      name: 'org-specific personal scope',
      searchParams: { personalView: '00000000-0000-4000-8000-000000000001' },
      expected: false,
    },
  ])('prefetch gating: $name -> $expected', async ({ searchParams, expected }) => {
    const page = await loadPageElement(searchParams);

    if (expected) {
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
      expect(hydratedState(page).queries).toHaveLength(1);
    } else {
      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(hydratedState(page).queries).toEqual([]);
    }
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it('reports the prefetch context failure and renders the client dashboard', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const page = await loadPageElement();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(hydratedState(page).queries).toEqual([]);
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const page = await loadPageElement();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedState(page).queries).toEqual([]);
    }
  );

  it('reports a failed consolidated prefetch without hydrating partial data', async () => {
    const failure = new Error('dashboard unavailable');
    mockGetDashboard.mockRejectedValue(failure);
    const page = await loadPageElement();

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedState(page).queries).toHaveLength(0);
    const inputs = expectedInputs();
    expect(
      hydratedQueryData(page, ['usageAnalytics', 'getDashboard', inputs.dashboard])
    ).toBeUndefined();
  });

  it.each([
    {
      name: 'TRPC TIMEOUT',
      error: () =>
        new TRPCError({ code: 'TIMEOUT', message: 'Usage data temporarily unavailable' }),
    },
    {
      name: 'CancelledError',
      error: () => Object.assign(new Error('cancelled'), { name: 'CancelledError' }),
    },
    {
      name: 'AbortError',
      error: () => Object.assign(new Error('aborted'), { name: 'AbortError' }),
    },
  ])(
    'does not report an expected $name prefetch abort while within the deadline',
    async ({ error }) => {
      mockGetDashboard.mockRejectedValue(error());
      const page = await loadPageElement();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedState(page).queries).toHaveLength(0);
    }
  );

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
    mockCreateTRPCContext.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveContext = resolve;
        })
    );
    const pagePromise = loadPageElement();

    await jest.advanceTimersByTimeAsync(0);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1500);
    const page = await pagePromise;
    resolveContext({ user: { id: 'user-1' } });
    await jest.advanceTimersByTimeAsync(0);

    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toEqual([]);
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('passes the prefetch deadline to the shared read scope', async () => {
    const remainingBudgets: Array<number | undefined> = [];
    mockGetDashboard.mockImplementation(async () => {
      remainingBudgets.push(currentUsageReadScope()?.remainingTimeoutMs());
      return DASHBOARD_DATA;
    });

    await loadPageElement();

    expect(remainingBudgets).toEqual([1500]);
  });

  it('does not report a prefetch failure that arrives after the timeout', async () => {
    let rejectContext: (reason: Error) => void = () => {};
    mockCreateTRPCContext.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectContext = reject;
        })
    );
    const pagePromise = loadPageElement();

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1500);
    const page = await pagePromise;
    rejectContext(new Error('late context failure'));
    await jest.advanceTimersByTimeAsync(0);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toEqual([]);
  });

  it('cancels the in-flight prefetch on timeout without hydrating late results', async () => {
    let rejectDashboard: (reason: Error) => void = () => {};
    mockGetDashboard.mockImplementation(
      () =>
        new Promise<typeof DASHBOARD_DATA>((_resolve, reject) => {
          rejectDashboard = reject;
        })
    );
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');

    try {
      const pagePromise = loadPageElement();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(hydratedState(page).queries).toHaveLength(0);
      expect(mockCaptureException).not.toHaveBeenCalled();

      rejectDashboard(new Error('late failure after timeout'));
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it('does not cancel queries when the prefetch settles before the timeout', async () => {
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');

    try {
      await loadPageElement();

      expect(cancelSpy).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it('skips the prefetch on RSC navigations that re-render the page', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));
    const page = await loadPageElement({ period: '30d', personalView: 'all-usage' });

    expect(mockGetRequestUserOrganizationsForSidebar).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(hydratedState(page).queries).toEqual([]);
    expect(
      collectElements(page).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });
});
