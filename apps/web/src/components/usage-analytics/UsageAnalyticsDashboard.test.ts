import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { UsageTableColumn, UsageTableRow } from '@/components/usage/UsageTableBase';
import type * as DashboardModule from './UsageAnalyticsDashboard';

const mockEmptyFilters = {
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
};

type MockFilters = { [K in keyof typeof mockEmptyFilters]: string[] };

const mockRefetchDashboard = jest.fn();
const mockSetState = jest.fn();
const mockScopeQueryOptions = jest.fn();
const mockUseUsageDashboard = jest.fn();
const mockLoadUsageExport = jest.fn();
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockIsKiloAdmin = false;
let mockDashboardFilters: MockFilters = mockEmptyFilters;
let mockDashboardGroupBy: 'none' | 'user' = 'none';
let mockDashboardUsageView:
  | 'ai-usage'
  | 'overview'
  | 'feature-adoption'
  | 'compute'
  | 'spend-alerts' = 'ai-usage';
let mockUserBreakdown: { breakdown: { key: string; value: number }[] } | undefined;
let mockTableData:
  | {
      rows: {
        datetime: string;
        dimensions: Record<string, string>;
        costMicrodollars: number;
        requestCount: number;
        inputTokens: number;
        outputTokens: number;
        cacheWriteTokens: number;
        cacheHitTokens: number;
        errorCount: number;
      }[];
    }
  | undefined;
let mockLastTableProps: { columns: UsageTableColumn[]; data: UsageTableRow[] } | undefined;

const mockPanelRenders = {
  summary: 0,
  features: 0,
  models: 0,
  projects: 0,
  users: 0,
  benchmark: 0,
  timeseries: 0,
  table: 0,
  toolbar: 0,
};

let mockSummaryState: { data?: unknown; isLoading?: boolean; isError?: boolean } = {};
let mockDashboardUsers: { id: string; name: string | null; email: string | null }[] = [];
const mockSummaryListeners = new Set<() => void>();

function mockSetSummaryState(next: typeof mockSummaryState) {
  mockSummaryState = { ...mockSummaryState, ...next };
  for (const listener of mockSummaryListeners) listener();
}

function mockWidgetError(key: keyof typeof mockErrors) {
  const error = mockQueryErrors[key] as { data?: { code?: string } } | undefined;
  return {
    data: null,
    error: {
      code: error?.data?.code ?? 'INTERNAL_SERVER_ERROR',
      message: 'usage query failed',
      retryable: error?.data?.code !== 'UNAUTHORIZED',
    },
  };
}

const mockErrors = {
  summary: false,
  timeseries: false,
  feature: false,
  model: false,
  project: false,
  user: false,
  benchmark: false,
  table: false,
};

const mockQueryErrors: Record<keyof typeof mockErrors, unknown> = {
  summary: undefined,
  timeseries: undefined,
  feature: undefined,
  model: undefined,
  project: undefined,
  user: undefined,
  benchmark: undefined,
  table: undefined,
};

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams('view=ai-usage'),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    status: 'authenticated',
    identityPending: false,
    isAdmin: mockIsKiloAdmin,
  }),
}));

jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: mockAssumedRole }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      list: {
        queryOptions: () => ({ queryKey: ['organizations.list'] }),
      },
    },
    usageAnalytics: {
      getScopeOrganizations: {
        queryOptions: (input: unknown, options: unknown) => {
          mockScopeQueryOptions(input, options);
          return { queryKey: ['scopeOrganizations', input] };
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
}));

jest.mock('./hooks', () => {
  const actual = jest.requireActual('./hooks');
  const react = jest.requireActual('react');
  const widget = (key: keyof typeof mockErrors, data: unknown) =>
    mockErrors[key] ? mockWidgetError(key) : { data: data ?? null, error: null };
  return {
    ...actual,
    useUsageCoverage: () => ({ data: undefined }),
    useUsageDashboard: (args: { includeUserBreakdown?: boolean; enabled?: boolean }) => {
      mockUseUsageDashboard(args);
      const state = react.useSyncExternalStore(
        (listener: () => void) => {
          mockSummaryListeners.add(listener);
          return () => mockSummaryListeners.delete(listener);
        },
        () => mockSummaryState,
        () => mockSummaryState
      );
      return {
        data: {
          summary: widget('summary', state.data),
          timeseries: widget('timeseries', undefined),
          featureBreakdown: widget('feature', undefined),
          modelBreakdown: widget('model', undefined),
          projectBreakdown: widget('project', undefined),
          userBreakdown: widget('user', mockUserBreakdown),
          benchmarkCharges: widget('benchmark', undefined),
          table: widget('table', mockTableData),
          users: mockDashboardUsers,
        },
        isLoading: false,
        isError: state.isError === true,
        error: undefined,
        refetch: mockRefetchDashboard,
      };
    },
    useLoadUsageExport: () => mockLoadUsageExport,
  };
});

jest.mock('./useUsageDashboardState', () => {
  const actual = jest.requireActual('./useUsageDashboardState');
  return {
    ...actual,
    useUsageDashboardState: () => ({
      state: {
        period: '30d',
        granularity: 'day',
        costSource: 'market',
        chartMetric: 'cost',
        filters: mockDashboardFilters,
        accountFilter: 'all',
        groupBy: mockDashboardGroupBy,
        personalView: 'personal-only',
        orgScope: 'org-1',
        usageView: mockDashboardUsageView,
      },
      setState: mockSetState,
    }),
  };
});

jest.mock('./UsageViewNavigation', () => {
  const usageView = jest.requireActual('./usage-view');
  const react = jest.requireActual('react');
  return {
    ...usageView,
    UsageViewNavigation: ({ children }: { children: React.ReactNode }) =>
      react.createElement('div', null, children),
  };
});

jest.mock('./AIAdoptionScoreCard', () => {
  const react = jest.requireActual('react');
  return {
    AIAdoptionScoreCard: () => react.createElement('div', { 'data-ai-adoption-score': 'true' }),
  };
});
jest.mock('./ActiveKiloclawsTable', () => {
  const react = jest.requireActual('react');
  return {
    ActiveKiloclawsTable: () => react.createElement('div', { 'data-active-kiloclaws': 'true' }),
  };
});
jest.mock('./BenchmarkChargesCard', () => ({
  BenchmarkChargesCard: () => {
    mockPanelRenders.benchmark += 1;
    return null;
  },
}));
jest.mock('./BreakdownBarChart', () => ({
  BreakdownBarChart: ({ title }: { title: string }) => {
    if (title === 'Models') mockPanelRenders.models += 1;
    else if (title === 'Projects') mockPanelRenders.projects += 1;
    else if (title === 'Users') mockPanelRenders.users += 1;
    return null;
  },
}));
jest.mock('./BreakdownPieChart', () => ({
  BreakdownPieChart: () => {
    mockPanelRenders.features += 1;
    return null;
  },
}));
jest.mock('./ComputeUsageSection', () => ({ ComputeUsageSection: () => null }));
jest.mock('./FeatureAdoptionView', () => ({ FeatureAdoptionView: () => null }));
jest.mock('./PrimaryChart', () => ({
  PrimaryChart: () => {
    mockPanelRenders.timeseries += 1;
    return null;
  },
}));
jest.mock('./RecommendationsView', () => ({ RecommendationsView: () => null }));
jest.mock('./SummarySection', () => ({
  SummarySection: ({ isError, onRetry }: { isError?: boolean; onRetry?: () => void }) => {
    mockPanelRenders.summary += 1;
    const react = jest.requireActual('react');
    return isError
      ? react.createElement('button', { onClick: onRetry, 'data-summary-error': 'true' }, 'Retry')
      : null;
  },
}));
jest.mock('./UsageAnalyticsSidebar', () => ({
  UsageAnalyticsSidebar: () => null,
  PERSONAL_VIEW_ALL_USAGE: 'all',
  PERSONAL_VIEW_PERSONAL_ONLY: 'personal-only',
  resolvePersonalView: () => 'personal-only',
}));
jest.mock('./UsageAnalyticsToolbar', () => {
  const react = jest.requireActual('react');
  return {
    UsageAnalyticsToolbar: () => {
      mockPanelRenders.toolbar += 1;
      return react.createElement('div', { 'data-usage-toolbar': 'true' });
    },
    UsageAnalyticsMobileFilterBar: ({ activeFilters }: { activeFilters?: unknown[] }) =>
      react.createElement('div', {
        'data-usage-mobile-filters': 'true',
        'data-active-filter-count': String(activeFilters?.length ?? 0),
      }),
  };
});
jest.mock('./UsageDataPendingState', () => ({ UsageDataPendingState: () => null }));
jest.mock('./UsageHistoryNotice', () => ({ UsageHistoryNotice: () => null }));
jest.mock('./UsageScopeIndicator', () => ({ UsageScopeIndicator: () => null }));

jest.mock('@/components/ui/sheet', () => {
  const react = jest.requireActual('react');
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    react.createElement('div', null, children);
  return {
    Sheet: PassThrough,
    SheetContent: PassThrough,
    SheetHeader: PassThrough,
    SheetTitle: PassThrough,
  };
});
jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('@/components/usage/UsageTableBase', () => ({
  UsageTableBase: (props: { columns: UsageTableColumn[]; data: UsageTableRow[] }) => {
    mockLastTableProps = props;
    mockPanelRenders.table += 1;
    return null;
  },
}));
jest.mock('@/components/usage/UsageWarning', () => ({ UsageWarning: () => null }));
jest.mock('@/components/spend-alerts/SpendAlertsPanel', () => ({
  SpendAlertsPanel: () => null,
}));

// @swc/jest does not hoist `jest.mock` above static imports, so the component is
// imported after the mocks are registered.
let dashboard!: typeof DashboardModule;
let renderDashboard!: (
  props: Parameters<typeof DashboardModule.UsageAnalyticsDashboard>[0]
) => ReturnType<typeof createElement>;

beforeAll(async () => {
  dashboard = await import('./UsageAnalyticsDashboard');
  renderDashboard = props => createElement(dashboard.UsageAnalyticsDashboard, props);
});

(globalThis as { React?: typeof React }).React = React;

const ORG_PROPS = {
  context: 'organization' as const,
  organizationId: 'org-1',
  organizationName: 'Acme',
  callerRole: 'owner' as const,
  organizationPlan: 'teams' as const,
};

function failEveryQuery(error?: unknown) {
  for (const key of Object.keys(mockErrors) as (keyof typeof mockErrors)[]) {
    mockErrors[key] = true;
    mockQueryErrors[key] = error;
  }
}

beforeEach(() => {
  mockAssumedRole = null;
  mockIsKiloAdmin = false;
  for (const key of Object.keys(mockErrors) as (keyof typeof mockErrors)[]) {
    mockErrors[key] = false;
  }
  for (const key of Object.keys(mockQueryErrors) as (keyof typeof mockQueryErrors)[]) {
    mockQueryErrors[key] = undefined;
  }
  for (const fn of [
    mockRefetchDashboard,
    mockScopeQueryOptions,
    mockUseUsageDashboard,
    mockLoadUsageExport,
  ]) {
    fn.mockReset();
  }
  mockDashboardUsers = [];
  mockDashboardFilters = { ...mockEmptyFilters };
  mockDashboardGroupBy = 'none';
  mockDashboardUsageView = 'ai-usage';
  mockUserBreakdown = undefined;
  mockTableData = undefined;
  mockLastTableProps = undefined;
  mockSummaryState = {};
  for (const key of Object.keys(mockPanelRenders) as (keyof typeof mockPanelRenders)[]) {
    mockPanelRenders[key] = 0;
  }
});

describe('UsageAnalyticsDashboard error state', () => {
  it('applies a non-admin role-testing override to organization usage gates', () => {
    mockAssumedRole = 'member';

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(mockScopeQueryOptions).toHaveBeenCalled();
    expect(mockScopeQueryOptions.mock.calls[0]?.[0]).not.toEqual({ organizationId: 'org-1' });
  });

  it('resolves a KILO ADMIN role-testing override to owner for usage gates', () => {
    mockAssumedRole = 'KILO ADMIN';

    renderToStaticMarkup(renderDashboard({ ...ORG_PROPS, callerRole: 'member' }));

    expect(mockScopeQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      { trpc: { context: { skipBatch: true } } }
    );
  });

  it('renders the desktop toolbar and mobile filter bar instead of a sidebar rail', () => {
    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(html).toContain('data-usage-toolbar="true"');
    expect(html).toContain('data-usage-mobile-filters="true"');
    expect(html).not.toContain('hidden w-80 shrink-0 border-r');
    expect(html).not.toContain('h-[calc(100dvh-3.5rem)]');
  });

  it('omits Try again when the blocking failure is non-retryable', () => {
    failEveryQuery({ data: { code: 'UNAUTHORIZED' } });

    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(html).toContain('Usage data is unavailable');
    expect(html).not.toContain('Try again');
  });

  it('keeps the panels that loaded when one query fails', () => {
    mockErrors.feature = true;
    mockErrors.summary = true;

    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(html).not.toContain('Usage data is unavailable');
    expect(html).toContain('data-summary-error="true"');
    expect(mockPanelRenders.features).toBe(1);
    expect(mockPanelRenders.models).toBe(1);
    expect(mockPanelRenders.timeseries).toBe(1);
    expect(mockPanelRenders.table).toBe(1);
  });

  it.each([
    { usageView: 'overview', isSupport: false, shown: true },
    { usageView: 'ai-usage', isSupport: false, shown: false },
    { usageView: 'ai-usage', isSupport: true, shown: true },
  ] as const)(
    'shows the enterprise adoption score on $usageView (support: $isSupport): $shown',
    ({ usageView, isSupport, shown }) => {
      mockDashboardUsageView = usageView;

      const html = renderToStaticMarkup(
        renderDashboard({ ...ORG_PROPS, organizationPlan: 'enterprise', isSupport })
      );

      expect(html.includes('data-ai-adoption-score="true"')).toBe(shown);
    }
  );

  it('keeps independent org panels visible when the usage report fails', () => {
    failEveryQuery();

    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(html).toContain('Usage data is unavailable');
    expect(html).toContain('data-ai-adoption-score="true"');
    expect(html).toContain('data-active-kiloclaws="true"');
    expect(html).toContain('data-usage-toolbar="true"');
    expect(html).toContain('data-usage-mobile-filters="true"');
    expect(html).toContain('Try again');
    expect(mockScopeQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      { trpc: { context: { skipBatch: true } } }
    );
  });

  it('uses the dashboard query with user breakdown for detailed org views', () => {
    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(mockUseUsageDashboard).toHaveBeenCalled();
    const args = mockUseUsageDashboard.mock.calls.at(-1)?.[0];
    expect(args).toMatchObject({ enabled: true, includeUserBreakdown: true });
  });

  it.each([
    { usageView: 'compute', organizationPlan: 'teams' },
    { usageView: 'spend-alerts', organizationPlan: 'teams' },
    { usageView: 'overview', organizationPlan: 'enterprise' },
    { usageView: 'feature-adoption', organizationPlan: 'enterprise' },
  ] as const)(
    'disables the consolidated dashboard query on the $usageView view',
    ({ usageView, organizationPlan }) => {
      mockDashboardUsageView = usageView;

      renderToStaticMarkup(renderDashboard({ ...ORG_PROPS, organizationPlan }));

      expect(mockUseUsageDashboard.mock.calls.length).toBeGreaterThan(0);
      expect(
        mockUseUsageDashboard.mock.calls.every(
          ([args]: [{ enabled?: boolean }]) => args.enabled === false
        )
      ).toBe(true);
    }
  );

  it('renders user labels resolved inline by the dashboard response', () => {
    mockDashboardGroupBy = 'user';
    mockTableData = {
      rows: [
        {
          datetime: '2026-12-01T00:00:00.000Z',
          dimensions: { user: 'user-1' },
          costMicrodollars: 1,
          requestCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          errorCount: 0,
        },
      ],
    };
    mockUserBreakdown = { breakdown: [{ key: 'user-1', value: 1 }] };
    mockDashboardUsers = [{ id: 'user-1', name: 'Alice', email: 'alice@example.test' }];

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const row = mockLastTableProps?.data[0];
    if (!userColumn || !row) throw new Error('User table column missing');
    expect(userColumn.render?.('user-1', row)).toBe('alice@example.test');
  });

  it('does not re-render unaffected panels when one usage query settles', async () => {
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(element);
    try {
      act(() => {
        root.render(renderDashboard(ORG_PROPS));
      });
      const before = { ...mockPanelRenders };
      expect(before.summary).toBeGreaterThan(0);

      act(() => {
        mockSetSummaryState({ data: { requestCount: 1, costMicrodollars: 0 } });
      });

      expect(mockPanelRenders.summary).toBe(before.summary + 1);
      expect(mockPanelRenders.features).toBe(before.features);
      expect(mockPanelRenders.models).toBe(before.models);
      expect(mockPanelRenders.projects).toBe(before.projects);
      expect(mockPanelRenders.users).toBe(before.users);
      expect(mockPanelRenders.timeseries).toBe(before.timeseries);
      expect(mockPanelRenders.table).toBe(before.table);
    } finally {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  it('refetches the consolidated dashboard query when a failed panel is retried', async () => {
    mockErrors.summary = true;
    mockErrors.timeseries = true;

    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(element);
    try {
      act(() => {
        root.render(renderDashboard(ORG_PROPS));
      });
      const retryButton = Array.from(document.querySelectorAll('button')).find(
        button => button.textContent === 'Retry'
      );
      if (!retryButton) throw new Error('Retry button missing');
      act(() => {
        retryButton.dispatchEvent(new window.Event('click', { bubbles: true }));
      });

      expect(mockRefetchDashboard).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
});
