import React, { Suspense } from 'react';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  collectElements,
  hydratedQueryData,
  type TestElement,
} from '@/tests/helpers/react-tree.helper';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import {
  EMPTY_FILTERS,
  USAGE_BREAKDOWN_LIMITS,
  commonFilters,
} from '@/components/usage-analytics/usage-query-inputs';

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const FIXED_NOW = new Date('2026-12-18T12:34:56.789Z');

const COVERAGE_DATA = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-12-01T00:00:00.000Z',
  historyIncomplete: false,
};
const SCOPE_DATA = { children: [] };
const DASHBOARD_DATA = { summary: { costMicrodollars: 0 } };
const TIMESERIES_DATA = { timeseries: [] };
const TABLE_DATA = { rows: [] };

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockUsageAnalyticsDashboard = jest.fn((_props: unknown) => null);

function makeQueryOptions(name: string, data: unknown) {
  return jest.fn((input: unknown) => ({
    queryKey: ['usageAnalytics', name, input],
    queryFn: () => Promise.resolve(data),
  }));
}

const mockCoverageOptions = makeQueryOptions('getCoverage', COVERAGE_DATA);
const mockScopeOrganizationsOptions = makeQueryOptions('getScopeOrganizations', SCOPE_DATA);
const mockDashboardOptions = makeQueryOptions('getDashboard', DASHBOARD_DATA);
const mockTimeseriesOptions = makeQueryOptions('getTimeseries', TIMESERIES_DATA);
const mockTableOptions = makeQueryOptions('getTable', TABLE_DATA);

const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  usageAnalytics: {
    getCoverage: { queryOptions: mockCoverageOptions },
    getScopeOrganizations: { queryOptions: mockScopeOrganizationsOptions },
    getDashboard: { queryOptions: mockDashboardOptions },
    getTimeseries: { queryOptions: mockTimeseriesOptions },
    getTable: { queryOptions: mockTableOptions },
  },
}));

type LayoutRenderArgs = {
  organization: {
    id: string;
    name: string;
    plan: string;
    settings: Record<string, unknown>;
  };
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  supportRead?: string;
  fullBleed?: boolean;
  render: (args: LayoutRenderArgs) => React.ReactNode;
};

let mockLayoutAuth: {
  organization: LayoutRenderArgs['organization'];
  role: string;
  isSupport: boolean;
};
let capturedLayoutProps: LayoutProps | undefined;

const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) => {
  capturedLayoutProps = props;
  return props.render({
    organization: mockLayoutAuth.organization,
    role: mockLayoutAuth.role,
    isGlobalAdmin: false,
    isSupport: mockLayoutAuth.isSupport,
  });
});

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/components/usage-analytics/UsageAnalyticsDashboard', () => ({
  UsageAnalyticsDashboard: mockUsageAnalyticsDashboard,
}));

type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

async function renderPage() {
  const { default: OrganizationUsageStatsPage } = await import('./page');
  const params = Promise.resolve({ id: ORG_ID });
  const pageOutput = await OrganizationUsageStatsPage({ params });
  const layout = collectElements(pageOutput).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const layoutProps = layout.props as unknown as LayoutProps;
  const rendered = mockOrganizationByPageLayout(layoutProps);
  const suspense = collectElements(rendered).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  expect(suspense.props.fallback).toBeNull();
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing usage content');
  }
  const content = await (child.type as unknown as AsyncContent)(child.props);
  const dashboard = collectElements(content).find(
    element => element.type === mockUsageAnalyticsDashboard
  );
  return { pageOutput, params, layoutProps, content, dashboard };
}

function expectedCommon(overrides: { viewAs: 'self' | 'org-wide'; period: '7d' | '30d' }) {
  const granularity = overrides.period === '30d' ? 'day' : 'hour';
  return commonFilters({
    organizationId: ORG_ID,
    organizationIds: null,
    dateRange: periodToDateRange(overrides.period),
    granularity,
    costSource: 'cost',
    filters: EMPTY_FILTERS,
    personalScope: 'include-orgs',
    viewAs: overrides.viewAs,
    accountFilter: 'all',
    allowPartialHistory: true,
  });
}

function makeOptionsMockMockImplementation() {
  mockCoverageOptions.mockImplementation((input: unknown) => ({
    queryKey: ['usageAnalytics', 'getCoverage', input],
    queryFn: () => Promise.resolve(COVERAGE_DATA),
  }));
  mockScopeOrganizationsOptions.mockImplementation((input: unknown) => ({
    queryKey: ['usageAnalytics', 'getScopeOrganizations', input],
    queryFn: () => Promise.resolve(SCOPE_DATA),
  }));
  mockDashboardOptions.mockImplementation((input: unknown) => ({
    queryKey: ['usageAnalytics', 'getDashboard', input],
    queryFn: () => Promise.resolve(DASHBOARD_DATA),
  }));
  mockTimeseriesOptions.mockImplementation((input: unknown) => ({
    queryKey: ['usageAnalytics', 'getTimeseries', input],
    queryFn: () => Promise.resolve(TIMESERIES_DATA),
  }));
  mockTableOptions.mockImplementation((input: unknown) => ({
    queryKey: ['usageAnalytics', 'getTable', input],
    queryFn: () => Promise.resolve(TABLE_DATA),
  }));
}

describe('OrganizationUsageStatsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: FIXED_NOW });
    capturedLayoutProps = undefined;
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    makeOptionsMockMockImplementation();
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Acme',
        plan: 'pro',
        settings: { is_sales_demo: false },
      },
      role: 'member',
      isSupport: false,
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('preserves layout wiring and streams bounded default prefetches for a member', async () => {
    const { layoutProps, params, content, dashboard } = await renderPage();

    expect(capturedLayoutProps).toBe(layoutProps);
    expect(layoutProps.params).toBe(params);
    expect(layoutProps.supportRead).toBe('/organizations/[id]/usage-details');
    expect(layoutProps.fullBleed).toBe(true);

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    const common = expectedCommon({ viewAs: 'self', period: '7d' });
    expect(mockCoverageOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockScopeOrganizationsOptions).not.toHaveBeenCalled();
    const dashboardInput = {
      ...common,
      includeUserBreakdown: false,
      featureLimit: USAGE_BREAKDOWN_LIMITS.feature,
      modelLimit: USAGE_BREAKDOWN_LIMITS.model,
      projectLimit: USAGE_BREAKDOWN_LIMITS.project,
      userLimit: USAGE_BREAKDOWN_LIMITS.user,
    };
    const timeseriesInput = { ...common, metric: 'cost', splitBy: undefined };
    const tableInput = { ...common, groupBy: [], limit: USAGE_BREAKDOWN_LIMITS.table };
    expect(mockDashboardOptions).toHaveBeenCalledWith(dashboardInput);
    expect(mockTimeseriesOptions).toHaveBeenCalledWith(timeseriesInput);
    expect(mockTableOptions).toHaveBeenCalledWith(tableInput);

    expect(
      hydratedQueryData(content, ['usageAnalytics', 'getCoverage', { organizationId: ORG_ID }])
    ).toEqual(COVERAGE_DATA);
    expect(hydratedQueryData(content, ['usageAnalytics', 'getDashboard', dashboardInput])).toEqual(
      DASHBOARD_DATA
    );
    expect(
      hydratedQueryData(content, ['usageAnalytics', 'getTimeseries', timeseriesInput])
    ).toEqual(TIMESERIES_DATA);
    expect(hydratedQueryData(content, ['usageAnalytics', 'getTable', tableInput])).toEqual(
      TABLE_DATA
    );

    expect(dashboard?.props).toEqual({
      context: 'organization',
      organizationId: ORG_ID,
      organizationName: 'Acme',
      callerRole: 'member',
      isSupport: false,
      organizationPlan: 'pro',
      isSalesDemo: false,
      title: 'Usage — Acme',
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('prefetches organization-wide defaults and the scope list for admins', async () => {
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Admin Org',
        plan: 'pro',
        settings: { is_sales_demo: false },
      },
      role: 'owner',
      isSupport: false,
    };

    const { content } = await renderPage();

    const common = expectedCommon({ viewAs: 'org-wide', period: '7d' });
    expect(mockScopeOrganizationsOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockDashboardOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        ...common,
        includeUserBreakdown: true,
      })
    );
    expect(mockTimeseriesOptions).toHaveBeenCalledWith(
      expect.objectContaining({ ...common, metric: 'cost' })
    );
    expect(mockTableOptions).toHaveBeenCalledWith(
      expect.objectContaining({ ...common, groupBy: [], limit: USAGE_BREAKDOWN_LIMITS.table })
    );
    expect(
      hydratedQueryData(content, [
        'usageAnalytics',
        'getScopeOrganizations',
        { organizationId: ORG_ID },
      ])
    ).toEqual(SCOPE_DATA);
  });

  it('uses org-wide 30-day defaults for support grants without requesting the scope list', async () => {
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Support Org',
        plan: 'enterprise',
        settings: { is_sales_demo: false },
      },
      role: 'member',
      isSupport: true,
    };

    const { dashboard } = await renderPage();

    const common = expectedCommon({ viewAs: 'org-wide', period: '30d' });
    expect(mockScopeOrganizationsOptions).not.toHaveBeenCalled();
    expect(mockDashboardOptions).toHaveBeenCalledWith(
      expect.objectContaining({ ...common, includeUserBreakdown: true })
    );
    expect(mockTimeseriesOptions).toHaveBeenCalledWith(
      expect.objectContaining({ ...common, metric: 'cost' })
    );
    expect(dashboard?.props).toMatchObject({
      organizationId: ORG_ID,
      isSupport: true,
      callerRole: 'member',
    });
  });

  it('uses sales-demo defaults and derives isSalesDemo strictly from true', async () => {
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Demo Org',
        plan: 'enterprise',
        settings: { is_sales_demo: 'true' },
      },
      role: 'owner',
      isSupport: false,
    };

    const { dashboard } = await renderPage();
    expect(dashboard?.props).toMatchObject({ isSalesDemo: false });
    // Enterprise overview does not run the detailed usage report queries.
    expect(mockDashboardOptions).not.toHaveBeenCalled();
    expect(mockCoverageOptions).toHaveBeenCalledTimes(1);
    expect(mockScopeOrganizationsOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });

    jest.clearAllMocks();
    makeOptionsMockMockImplementation();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockLayoutAuth.organization = {
      ...mockLayoutAuth.organization,
      settings: { is_sales_demo: true },
    };

    const { dashboard: demoDashboard } = await renderPage();
    expect(demoDashboard?.props).toMatchObject({ isSalesDemo: true });
    const common = expectedCommon({ viewAs: 'org-wide', period: '30d' });
    expect(mockDashboardOptions).toHaveBeenCalledWith(
      expect.objectContaining({ ...common, includeUserBreakdown: true })
    );
  });

  it('reports unexpected failures and keeps successfully prefetched queries hydrated', async () => {
    const failure = new Error('dashboard unavailable');
    mockDashboardOptions.mockReturnValueOnce({
      queryKey: ['usageAnalytics', 'getDashboard', null],
      queryFn: () => Promise.reject(failure),
    });

    const { content } = await renderPage();

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(
      hydratedQueryData(content, ['usageAnalytics', 'getCoverage', { organizationId: ORG_ID }])
    ).toEqual(COVERAGE_DATA);
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));

      const { content } = await renderPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['usageAnalytics', 'getCoverage', { organizationId: ORG_ID }])
      ).toBeUndefined();
    }
  );

  it('suppresses AbortError cancellations from reporting', async () => {
    mockCoverageOptions.mockReturnValueOnce({
      queryKey: ['usageAnalytics', 'getCoverage', { organizationId: ORG_ID }],
      queryFn: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    });

    await renderPage();

    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
    mockCreateTRPCContext.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveContext = resolve;
        })
    );
    const pending = renderPage();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1500);
    const { content } = await pending;
    resolveContext({ user: { id: 'user-1' } });
    await jest.advanceTimersByTimeAsync(0);

    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(
      collectElements(content as React.ReactNode).some(
        (element: TestElement) => element.type === mockUsageAnalyticsDashboard
      )
    ).toBe(true);
    expect(
      hydratedQueryData(content, ['usageAnalytics', 'getCoverage', { organizationId: ORG_ID }])
    ).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });
});
