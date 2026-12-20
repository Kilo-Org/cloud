import React, { Suspense } from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { periodToDateRange } from '@/components/usage-analytics/date-range';
import {
  VALID_PERIODS,
  VALID_USAGE_VIEWS,
  type PeriodOption,
  type UsageView,
} from '@/components/usage-analytics/types';
import { roundAIAdoptionDateRange } from '@/lib/organizations/ai-adoption-date-range';

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const CHILD_ORG_ID = '00000000-0000-4000-8000-000000000009';
const FIXED_NOW = new Date('2026-12-18T12:34:56.789Z');

const AI_ADOPTION_DATA = {
  timeseries: [
    {
      datetime: '2026-12-18T00:00:00.000Z',
      frequency: 7,
      depth: 6,
      coverage: 6,
    },
  ],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: false,
  unavailable: false,
};

const mockGetAIAdoptionTimeseries = jest.fn(async (_input: unknown) => AI_ADOPTION_DATA);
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
const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockUsageAnalyticsDashboard = jest.fn((_props: unknown) => null);
const mockHeaders = jest.fn<() => Promise<Headers>>();

type LayoutRenderArgs = {
  organization: Record<string, unknown>;
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
};
type LayoutProps = {
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
let mockLayoutAuth: { organization: Record<string, unknown>; role: string; isSupport: boolean };
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) =>
  props.render({
    organization: mockLayoutAuth.organization,
    role: mockLayoutAuth.role,
    isGlobalAdmin: false,
    isSupport: mockLayoutAuth.isSupport,
  })
);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type PageElementProps = {
  children?: React.ReactNode;
  state?: unknown;
} & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;
type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedState(node: React.ReactNode): { queries?: unknown[] } {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return boundary.props.state as { queries?: unknown[] };
}

function hydratedQueryData(node: React.ReactNode, key: unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

function getContentElement(
  pageElement: React.ReactNode
): React.ReactElement<Record<string, unknown>> {
  const layout = collectElements(pageElement).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const rendered = mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);
  const suspense = collectElements(rendered).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing usage details content');
  }
  return child;
}

async function resolveContent(pageElement: React.ReactNode): Promise<React.ReactNode> {
  const child = getContentElement(pageElement);
  return await (child.type as unknown as AsyncContent)(child.props);
}

async function loadPage() {
  return (await import('./page')).default;
}

async function loadPageElement(searchParams: Record<string, string | string[]> = {}) {
  const Page = await loadPage();
  return await Page({
    params: Promise.resolve({ id: ORG_ID }),
    searchParams: Promise.resolve(searchParams),
  });
}

function adoptionInput(period: PeriodOption) {
  const range = roundAIAdoptionDateRange(periodToDateRange(period, FIXED_NOW));
  return {
    organizationId: ORG_ID,
    startDate: range.startDate,
    endDate: range.endDate,
  };
}

const EXPECTED_PREFETCH_BY_VIEW: Record<UsageView, boolean> = {
  overview: true,
  'feature-adoption': false,
  'ai-usage': true,
  compute: false,
  'spend-alerts': false,
};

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

describe('OrganizationUsageStatsPage AI adoption prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: FIXED_NOW });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetAIAdoptionTimeseries.mockResolvedValue(AI_ADOPTION_DATA);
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
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('skips the prefetch on RSC navigations that re-render the page', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));
    const content = await resolveContent(await loadPageElement({ view: 'ai-usage' }));

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
    expect(hydratedState(content).queries).toEqual([]);
  });

  it('hydrates the AI adoption timeseries on a ?view=ai-usage deep-link reload', async () => {
    const page = await loadPageElement({ view: 'ai-usage' });
    const content = await resolveContent(page);
    const expectedInput = adoptionInput('7d');

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockAIAdoptionQueryOptions).toHaveBeenCalledWith(expectedInput);
    expect(mockGetAIAdoptionTimeseries).toHaveBeenCalledTimes(1);
    expect(
      hydratedQueryData(content, [
        'organizations',
        'usageDetails',
        'getAIAdoptionTimeseries',
        expectedInput,
      ])
    ).toEqual(AI_ADOPTION_DATA);
    const dashboard = collectElements(content).find(
      element => element.type === mockUsageAnalyticsDashboard
    );
    expect(dashboard?.props).toMatchObject({
      context: 'organization',
      organizationId: ORG_ID,
      organizationName: 'Acme',
      callerRole: 'owner',
      isSupport: false,
      organizationPlan: 'enterprise',
      isSalesDemo: false,
    });
  });

  it.each<{ name: string; searchParams: Record<string, string>; expected: boolean }>([
    { name: 'compute view', searchParams: { view: 'compute' }, expected: false },
    { name: 'spend-alerts view', searchParams: { view: 'spend-alerts' }, expected: false },
    {
      name: 'feature-adoption view',
      searchParams: { view: 'feature-adoption' },
      expected: false,
    },
    { name: 'ai-usage view', searchParams: { view: 'ai-usage' }, expected: true },
    { name: 'overview view', searchParams: { view: 'overview' }, expected: true },
    { name: 'absent view (enterprise overview)', searchParams: {}, expected: true },
    {
      name: 'self scope',
      searchParams: { view: 'ai-usage', scope: 'self' },
      expected: true,
    },
    {
      name: 'page organization scope',
      searchParams: { view: 'ai-usage', scope: ORG_ID },
      expected: true,
    },
    {
      name: 'all-orgs scope',
      searchParams: { view: 'ai-usage', scope: 'all-orgs' },
      expected: false,
    },
    {
      name: 'child organization scope',
      searchParams: { view: 'ai-usage', scope: CHILD_ORG_ID },
      expected: false,
    },
  ])('prefetch gating: $name -> $expected', async ({ searchParams, expected }) => {
    const content = await resolveContent(await loadPageElement(searchParams));

    if (expected) {
      expect(mockAIAdoptionQueryOptions).toHaveBeenCalledTimes(1);
      expect(hydratedState(content).queries).toHaveLength(1);
    } else {
      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
      expect(hydratedState(content).queries).toEqual([]);
    }
  });

  it.each(VALID_PERIODS)(
    'prefetches the requested %s period with bounds matching the shared allowlist',
    async period => {
      const content = await resolveContent(await loadPageElement({ view: 'ai-usage', period }));
      const expectedInput = adoptionInput(period);

      expect(mockAIAdoptionQueryOptions).toHaveBeenCalledWith(expectedInput);
      expect(
        hydratedQueryData(content, [
          'organizations',
          'usageDetails',
          'getAIAdoptionTimeseries',
          expectedInput,
        ])
      ).toEqual(AI_ADOPTION_DATA);
    }
  );

  it.each(VALID_USAGE_VIEWS.map(view => ({ view, expected: EXPECTED_PREFETCH_BY_VIEW[view] })))(
    'keeps prefetch gating in sync with the shared usage views: $view -> $expected',
    async ({ view, expected }) => {
      expect(expected).toBeDefined();
      const content = await resolveContent(await loadPageElement({ view }));

      if (expected) {
        expect(mockAIAdoptionQueryOptions).toHaveBeenCalledTimes(1);
        expect(hydratedState(content).queries).toHaveLength(1);
      } else {
        expect(mockCreateTRPCContext).not.toHaveBeenCalled();
        expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
        expect(hydratedState(content).queries).toEqual([]);
      }
    }
  );

  it('resolves ?view=ai-usage to overview for non-enterprise organizations', async () => {
    mockLayoutAuth.organization = {
      id: ORG_ID,
      name: 'Acme',
      plan: 'pro',
      settings: { is_sales_demo: false },
    };
    const content = await resolveContent(await loadPageElement({ view: 'ai-usage' }));

    expect(mockAIAdoptionQueryOptions).toHaveBeenCalledWith(adoptionInput('7d'));
    expect(hydratedState(content).queries).toHaveLength(1);
  });

  it('prefetches for a non-enterprise organization whose view request falls back to overview', async () => {
    mockLayoutAuth.organization = {
      id: ORG_ID,
      name: 'Acme',
      plan: 'pro',
      settings: { is_sales_demo: false },
    };
    const content = await resolveContent(await loadPageElement({ view: 'feature-adoption' }));

    expect(mockAIAdoptionQueryOptions).toHaveBeenCalledWith(adoptionInput('7d'));
    expect(hydratedState(content).queries).toHaveLength(1);
  });

  it('does not prefetch for a sales-demo organization', async () => {
    mockLayoutAuth.organization = {
      id: ORG_ID,
      name: 'Demo',
      plan: 'enterprise',
      settings: { is_sales_demo: true },
    };
    const content = await resolveContent(
      await loadPageElement({ view: 'ai-usage', scope: ORG_ID })
    );

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
    expect(hydratedState(content).queries).toEqual([]);
  });

  it('prefetches for a support grant regardless of bookmarked scope', async () => {
    mockLayoutAuth.isSupport = true;
    const content = await resolveContent(
      await loadPageElement({ view: 'compute', scope: CHILD_ORG_ID })
    );

    expect(mockAIAdoptionQueryOptions).toHaveBeenCalledWith(adoptionInput('30d'));
    expect(hydratedState(content).queries).toHaveLength(1);
  });

  it('keeps the page renderable and reports when the prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const content = await resolveContent(await loadPageElement({ view: 'ai-usage' }));

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockAIAdoptionQueryOptions).not.toHaveBeenCalled();
    expect(hydratedState(content).queries).toEqual([]);
    expect(
      collectElements(content).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it('keeps the page renderable and reports when the AI adoption query fails', async () => {
    mockGetAIAdoptionTimeseries.mockRejectedValue(new Error('adoption unavailable'));
    const content = await resolveContent(await loadPageElement({ view: 'ai-usage' }));

    expect(mockAIAdoptionQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(hydratedState(content).queries).toEqual([]);
    expect(
      collectElements(content).some(element => element.type === mockUsageAnalyticsDashboard)
    ).toBe(true);
  });

  it('returns a partial hydration when the prefetch stalls past the deadline', async () => {
    let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
    mockCreateTRPCContext.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveContext = resolve;
        })
    );
    const child = getContentElement(await loadPageElement({ view: 'ai-usage' }));

    jest.useFakeTimers({ now: FIXED_NOW });
    try {
      const contentPromise = (child.type as unknown as AsyncContent)(child.props);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedState(content).queries).toEqual([]);
      expect(
        collectElements(content).some(element => element.type === mockUsageAnalyticsDashboard)
      ).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
