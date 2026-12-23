import React, { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const ORG_ID = '00000000-0000-4000-8000-000000000008';

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockGetAIAdoptionTimeseries = jest.fn(async (_input: unknown) => ({}));
const mockAIAdoptionQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['organizations', 'usageDetails', 'getAIAdoptionTimeseries', input],
  queryFn: () => mockGetAIAdoptionTimeseries(input),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    usageDetails: {
      getAIAdoptionTimeseries: {
        queryOptions: mockAIAdoptionQueryOptions,
      },
    },
  },
}));
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockCaptureException = jest.fn();
const mockUsageAnalyticsDashboard = jest.fn((_props: unknown) => null);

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
type PageElementProps = { children?: React.ReactNode } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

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

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/headers', () => ({ headers: mockHeaders }));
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

async function renderPage() {
  const { default: OrganizationUsageStatsPage } = await import('./page');
  const params = Promise.resolve({ id: ORG_ID });
  const pageOutput = await OrganizationUsageStatsPage({ params });
  const layout = collectElements(pageOutput).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const layoutProps = layout.props as unknown as LayoutProps;
  return {
    pageOutput,
    params,
    layoutProps,
    output: mockOrganizationByPageLayout(layoutProps),
  };
}

describe('OrganizationUsageStatsPage', () => {
  let setTimeoutSpy: { mockRestore(): void };

  beforeEach(() => {
    jest.clearAllMocks();
    capturedLayoutProps = undefined;
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockHeaders.mockResolvedValue(new Headers());
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Acme',
        plan: 'enterprise',
        settings: { is_sales_demo: false },
      },
      role: 'owner',
      isSupport: false,
    };
    setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
  });

  function expectNoServerPrefetchWork() {
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
    expect(mockGetAIAdoptionTimeseries).not.toHaveBeenCalled();
    expect(mockHeaders).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  }

  it('passes layout wiring and wraps the dashboard directly in Suspense without server prefetch', async () => {
    const { output, layoutProps, params } = await renderPage();

    expect(capturedLayoutProps).toBe(layoutProps);
    expect(layoutProps.params).toBe(params);
    expect(layoutProps.supportRead).toBe('/organizations/[id]/usage-details');
    expect(layoutProps.fullBleed).toBe(true);

    expect(React.isValidElement(output)).toBe(true);
    const root = output as PageElement;
    expect(root.type).toBe(Suspense);

    const elements = collectElements(root);
    const dashboards = elements.filter(element => element.type === mockUsageAnalyticsDashboard);
    expect(dashboards).toHaveLength(1);
    expect(dashboards[0]?.props).toEqual({
      context: 'organization',
      organizationId: ORG_ID,
      organizationName: 'Acme',
      callerRole: 'owner',
      isSupport: false,
      organizationPlan: 'enterprise',
      isSalesDemo: false,
      title: 'Usage — Acme',
    });
    expect(elements).toHaveLength(2);
    expectNoServerPrefetchWork();
  });

  it('forwards the exact dashboard props for a support grant without prefetch', async () => {
    mockLayoutAuth = {
      organization: {
        id: ORG_ID,
        name: 'Support Org',
        plan: 'pro',
        settings: { is_sales_demo: false },
      },
      role: 'member',
      isSupport: true,
    };

    const { output } = await renderPage();
    const dashboard = collectElements(output as React.ReactNode).find(
      element => element.type === mockUsageAnalyticsDashboard
    );

    expect(dashboard?.props).toEqual({
      context: 'organization',
      organizationId: ORG_ID,
      organizationName: 'Support Org',
      callerRole: 'member',
      isSupport: true,
      organizationPlan: 'pro',
      isSalesDemo: false,
      title: 'Usage — Support Org',
    });
    expectNoServerPrefetchWork();
  });

  it('derives isSalesDemo only from settings.is_sales_demo === true without prefetch', async () => {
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

    const { output } = await renderPage();
    const dashboard = collectElements(output as React.ReactNode).find(
      element => element.type === mockUsageAnalyticsDashboard
    );

    expect(dashboard?.props).toMatchObject({
      organizationId: ORG_ID,
      isSalesDemo: false,
      title: 'Usage — Demo Org',
    });
    expectNoServerPrefetchWork();

    mockLayoutAuth.organization = {
      ...mockLayoutAuth.organization,
      settings: { is_sales_demo: true },
    };
    const { output: demoOutput } = await renderPage();
    const demoDashboard = collectElements(demoOutput as React.ReactNode).find(
      element => element.type === mockUsageAnalyticsDashboard
    );
    expect(demoDashboard?.props).toMatchObject({
      organizationName: 'Demo Org',
      isSalesDemo: true,
    });
    expectNoServerPrefetchWork();
  });
});
