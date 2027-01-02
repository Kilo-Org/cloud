import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { UsageTableColumn, UsageTableRow } from '@/components/usage/UsageTableBase';
import type { Dimension } from './types';
import type * as DashboardModule from './UsageAnalyticsDashboard';
import { MAX_USER_LABEL_LOOKUP_IDS } from '@/routers/usage-analytics-schemas';

type DynamicOptions = { ssr?: boolean; loading?: React.ComponentType };
type ContentComponent = React.ComponentType<Record<string, unknown>>;

const mockDynamicOptions: DynamicOptions[] = [];
const mockDynamicInvocations: number[] = [];
const mockResolvedPanels: (string | null)[] = [];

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
const mockRefetchTimeseries = jest.fn();
const mockRefetchTable = jest.fn();
const mockUseUsageDashboard = jest.fn();
const mockUseUsageTimeseries = jest.fn();
const mockUseUsageTable = jest.fn();
let mockDashboardUsers: { id: string; name: string | null; email: string | null }[] = [];
let mockTimeseriesData:
  | {
      timeseries: { datetime: string; value: number; label?: string }[];
      effectiveGranularity: 'day';
      users?: { id: string; name: string | null; email: string | null }[];
    }
  | undefined;
let mockDashboardQueryFailed = false;
const mockScopeQueryOptions = jest.fn();
const mockResolveOrgUsers = jest.fn();
const mockLoadUsageExport = jest.fn();
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockIsKiloAdmin = false;
let mockDashboardFilters: MockFilters = mockEmptyFilters;
let mockDashboardGroupBy: Dimension | 'none' = 'none';
let mockDashboardUsageView:
  | 'ai-usage'
  | 'overview'
  | 'feature-adoption'
  | 'compute'
  | 'spend-alerts' = 'ai-usage';
let mockDashboardOrgScope = 'org-1';
let mockBenchmarkCharges: { status: string } | undefined;
const mockSetDashboardState = jest.fn();
let mockScopeQueryResult: { data?: unknown; isLoading?: boolean } = {};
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
      users?: { id: string; name: string | null; email: string | null }[];
    }
  | undefined;
let mockLastTableProps:
  | {
      columns: UsageTableColumn[];
      data: UsageTableRow[];
      description?: React.ReactNode;
      headerActions?: React.ReactNode;
      footer?: React.ReactNode;
    }
  | undefined;
let mockLastSeriesLabelFor: ((value: string) => string) | undefined;
let mockLastUsersLabelFor: ((value: string) => string) | undefined;
let mockLastToolbarLabelForDimensionValue:
  | ((dimension: Dimension, value: string) => string)
  | undefined;
let mockSheetContentProps:
  | {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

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
const mockSummaryListeners = new Set<() => void>();

function mockSetSummaryState(next: typeof mockSummaryState) {
  mockSummaryState = { ...mockSummaryState, ...next };
  for (const listener of mockSummaryListeners) listener();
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

function mockErrorCode(error: unknown): string {
  const data = (error as { data?: { code?: unknown } } | undefined)?.data;
  return typeof data?.code === 'string' ? data.code : 'INTERNAL_SERVER_ERROR';
}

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
      listSidebar: {
        queryOptions: () => ({ queryKey: ['organizations.listSidebar'] }),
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
  useQuery: () => mockScopeQueryResult,
}));

jest.mock('./hooks', () => {
  const actual = jest.requireActual('./hooks');
  const react = jest.requireActual('react');
  return {
    ...actual,
    useUsageCoverage: () => ({ data: undefined }),
    useResolveOrgUsers: (
      organizationIds: string[],
      userIds: string[] | undefined,
      options?: { enabled?: boolean }
    ) => {
      const result = mockResolveOrgUsers(organizationIds, userIds, options);
      return result ?? { data: undefined };
    },
    useUsageDashboard: (args: Parameters<typeof actual.useUsageDashboard>[0]) => {
      mockUseUsageDashboard(args);
      const state = react.useSyncExternalStore(
        (listener: () => void) => {
          mockSummaryListeners.add(listener);
          return () => mockSummaryListeners.delete(listener);
        },
        () => mockSummaryState,
        () => mockSummaryState
      );
      const widgetErrorKeys: [keyof typeof mockErrors, string][] = [
        ['summary', 'summary'],
        ['timeseries', 'timeseries'],
        ['feature', 'featureBreakdown'],
        ['model', 'modelBreakdown'],
        ['project', 'projectBreakdown'],
        ['user', 'userBreakdown'],
        ['benchmark', 'benchmarkCharges'],
        ['table', 'table'],
      ];
      const widgetErrors: Record<string, { code: string; message: string }> = {};
      for (const [mockKey, widgetKey] of widgetErrorKeys) {
        if (mockErrors[mockKey]) {
          widgetErrors[widgetKey] = {
            code: mockErrorCode(mockQueryErrors[mockKey]),
            message: 'Usage data temporarily unavailable',
          };
        }
      }
      const dashboardFailed = mockDashboardQueryFailed || state.isError === true;
      return {
        data: dashboardFailed
          ? undefined
          : {
              summary: state.data,
              timeseries: mockTimeseriesData,
              featureBreakdown: undefined,
              modelBreakdown: undefined,
              projectBreakdown: undefined,
              userBreakdown: mockUserBreakdown,
              benchmarkCharges: mockBenchmarkCharges,
              table: mockTableData,
              users: mockDashboardUsers,
              ...(Object.keys(widgetErrors).length > 0 ? { errors: widgetErrors } : {}),
            },
        isLoading: state.isLoading ?? false,
        isError: dashboardFailed,
        error: dashboardFailed ? mockQueryErrors.summary : undefined,
        refetch: mockRefetchDashboard,
      };
    },
    useUsageTimeseries: (args: Parameters<typeof actual.useUsageTimeseries>[0]) => {
      mockUseUsageTimeseries(args);
      return {
        data: mockTimeseriesData,
        isLoading: false,
        isError: mockErrors.timeseries,
        error: mockQueryErrors.timeseries,
        refetch: mockRefetchTimeseries,
      };
    },
    useUsageTable: (args: Parameters<typeof actual.useUsageTable>[0]) => {
      mockUseUsageTable(args);
      return {
        data: mockErrors.table ? undefined : mockTableData,
        isLoading: false,
        isError: mockErrors.table,
        error: mockQueryErrors.table,
        refetch: mockRefetchTable,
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
        orgScope: mockDashboardOrgScope,
        usageView: mockDashboardUsageView,
      },
      setState: mockSetDashboardState,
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

jest.mock('next/dynamic', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: (loader: () => Promise<unknown>, options: DynamicOptions) => {
      const index = mockDynamicOptions.length;
      mockDynamicOptions.push(options);
      mockDynamicInvocations[index] = 0;
      mockResolvedPanels[index] = null;
      return function MockDynamic(props: Record<string, unknown>) {
        const [Component, setComponent] = react.useState<ContentComponent | null>(null);
        react.useEffect(() => {
          mockDynamicInvocations[index] = (mockDynamicInvocations[index] ?? 0) + 1;
          let cancelled = false;
          void Promise.resolve()
            .then(() => loader())
            .then(result => {
              if (cancelled) return;
              const resolved =
                typeof result === 'function'
                  ? (result as ContentComponent)
                  : (result as { default?: ContentComponent }).default;
              mockResolvedPanels[index] =
                resolved && typeof resolved === 'function'
                  ? ((resolved as { name?: string }).name ?? null)
                  : null;
              setComponent(() => resolved ?? null);
            });
          return () => {
            cancelled = true;
          };
        }, []);
        if (!Component) {
          const Loading = options.loading;
          return Loading ? react.createElement(Loading) : null;
        }
        return react.createElement(Component, props);
      };
    },
  };
});

jest.mock('./AIAdoptionScoreCard', () => {
  const react = jest.requireActual('react');
  return {
    AIAdoptionScoreCard: function AIAdoptionScoreCard() {
      return react.createElement('div', { 'data-ai-adoption-score': 'true' });
    },
  };
});
jest.mock('./ActiveKiloclawsTable', () => {
  const react = jest.requireActual('react');
  return {
    ActiveKiloclawsTable: function ActiveKiloclawsTable() {
      return react.createElement('div', { 'data-active-kiloclaws': 'true' });
    },
  };
});
jest.mock('./BenchmarkChargesCard', () => ({
  BenchmarkChargesCard: function BenchmarkChargesCard() {
    mockPanelRenders.benchmark += 1;
    return null;
  },
}));
jest.mock('./BreakdownBarChart', () => ({
  BreakdownBarChart: ({
    title,
    labelFor,
  }: {
    title: string;
    labelFor?: (value: string) => string;
  }) => {
    if (title === 'Models') mockPanelRenders.models += 1;
    else if (title === 'Projects') mockPanelRenders.projects += 1;
    else if (title === 'Users') {
      mockPanelRenders.users += 1;
      mockLastUsersLabelFor = labelFor;
    }
    return null;
  },
}));
jest.mock('./BreakdownPieChart', () => ({
  BreakdownPieChart: () => {
    mockPanelRenders.features += 1;
    return null;
  },
}));
jest.mock('./ComputeUsageSection', () => ({
  ComputeUsageSection: function ComputeUsageSection() {
    return null;
  },
}));
jest.mock('./FeatureAdoptionView', () => ({
  FeatureAdoptionView: function FeatureAdoptionView() {
    return null;
  },
}));
jest.mock('./PrimaryChart', () => ({
  PrimaryChart: ({ seriesLabelFor }: { seriesLabelFor?: (value: string) => string }) => {
    mockLastSeriesLabelFor = seriesLabelFor;
    mockPanelRenders.timeseries += 1;
    return null;
  },
}));
jest.mock('./RecommendationsView', () => ({
  RecommendationsView: function RecommendationsView() {
    return null;
  },
}));
jest.mock('./SummarySection', () => ({
  SummarySection: ({ isError, onRetry }: { isError?: boolean; onRetry?: () => void }) => {
    mockPanelRenders.summary += 1;
    const react = jest.requireActual('react');
    if (!isError) return null;
    return onRetry
      ? react.createElement('button', { onClick: onRetry, 'data-summary-error': 'true' }, 'Retry')
      : react.createElement('div', { 'data-summary-error': 'true' }, 'Summary unavailable');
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
    UsageAnalyticsToolbar: ({
      labelForDimensionValue,
    }: {
      labelForDimensionValue?: (dimension: Dimension, value: string) => string;
    }) => {
      mockLastToolbarLabelForDimensionValue = labelForDimensionValue;
      mockPanelRenders.toolbar += 1;
      return react.createElement('div', { 'data-usage-toolbar': 'true' });
    },
    UsageAnalyticsMobileFilterBar: ({
      activeFilters,
      onOpenFilters,
      filtersButtonRef,
    }: {
      activeFilters?: unknown[];
      onOpenFilters?: () => void;
      filtersButtonRef?: React.RefObject<HTMLButtonElement | null>;
    }) =>
      react.createElement(
        'button',
        {
          ref: filtersButtonRef,
          onClick: onOpenFilters,
          'data-usage-mobile-filters': 'true',
          'data-active-filter-count': String(activeFilters?.length ?? 0),
        },
        'Filters'
      ),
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
    SheetContent: (props: {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockSheetContentProps = props;
      return react.createElement('div', null, props.children);
    },
    SheetHeader: PassThrough,
    SheetTitle: PassThrough,
  };
});
jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('@/components/usage/UsageTableBase', () => ({
  UsageTableBase: (props: {
    columns: UsageTableColumn[];
    data: UsageTableRow[];
    description?: React.ReactNode;
    headerActions?: React.ReactNode;
    footer?: React.ReactNode;
  }) => {
    mockLastTableProps = props;
    mockPanelRenders.table += 1;
    return React.createElement('div', { 'data-usage-table-footer': 'true' }, props.footer ?? null);
  },
}));
jest.mock('@/components/usage/UsageWarning', () => ({ UsageWarning: () => null }));
jest.mock('@/components/spend-alerts/SpendAlertsPanel', () => ({
  SpendAlertsPanel: function SpendAlertsPanel() {
    return null;
  },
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
  mockDashboardQueryFailed = false;
  mockDashboardUsers = [];
  mockTimeseriesData = undefined;
  for (const fn of [
    mockRefetchDashboard,
    mockRefetchTimeseries,
    mockRefetchTable,
    mockUseUsageDashboard,
    mockUseUsageTimeseries,
    mockUseUsageTable,
    mockLoadUsageExport,
    mockScopeQueryOptions,
    mockResolveOrgUsers,
  ]) {
    fn.mockReset();
  }
  mockResolveOrgUsers.mockReturnValue({ data: undefined, isPending: true });
  mockSetDashboardState.mockReset();
  mockScopeQueryResult = {};
  mockDashboardFilters = { ...mockEmptyFilters };
  mockDashboardGroupBy = 'none';
  mockDashboardUsageView = 'ai-usage';
  mockDashboardOrgScope = 'org-1';
  mockBenchmarkCharges = undefined;
  mockUserBreakdown = undefined;
  mockTableData = undefined;
  mockLastTableProps = undefined;
  mockLastSeriesLabelFor = undefined;
  mockLastUsersLabelFor = undefined;
  mockLastToolbarLabelForDimensionValue = undefined;
  mockSheetContentProps = undefined;
  mockSummaryState = {};
  for (const key of Object.keys(mockPanelRenders) as (keyof typeof mockPanelRenders)[]) {
    mockPanelRenders[key] = 0;
  }
  for (let index = 0; index < mockDynamicInvocations.length; index++) {
    mockDynamicInvocations[index] = 0;
    mockResolvedPanels[index] = null;
  }
});

async function mountDashboard(
  props: Parameters<typeof DashboardModule.UsageAnalyticsDashboard>[0]
): Promise<{
  unmount: () => void;
  container: HTMLElement;
  rerender: (
    nextProps: Parameters<typeof DashboardModule.UsageAnalyticsDashboard>[0]
  ) => Promise<void>;
}> {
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
  await act(async () => {
    root.render(renderDashboard(props));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return {
    container: element,
    rerender: async nextProps => {
      await act(async () => {
        root.render(renderDashboard(nextProps));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    },
    unmount: () => {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function loadedPanels(): string[] {
  return mockResolvedPanels
    .map((name, index) =>
      (mockDynamicInvocations[index] ?? 0) > 0 ? (name ?? 'unresolved') : null
    )
    .filter((name): name is string => name !== null)
    .sort();
}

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

  it('restores focus to the connected mobile Filters button when the filters sheet closes', async () => {
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      const button = mounted.container.querySelector<HTMLButtonElement>(
        'button[data-usage-mobile-filters="true"]'
      );
      expect(button).not.toBeNull();
      expect(typeof mockSheetContentProps?.onCloseAutoFocus).toBe('function');

      const focusSpy = jest.fn();
      Object.defineProperty(button!, 'focus', { value: focusSpy, configurable: true });
      const preventDefault = jest.fn();
      act(() => {
        mockSheetContentProps!.onCloseAutoFocus!({ preventDefault });
      });
      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).toHaveBeenCalled();

      focusSpy.mockClear();
      preventDefault.mockClear();
      button!.remove();
      act(() => {
        mockSheetContentProps!.onCloseAutoFocus!({ preventDefault });
      });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it('omits Try again when the blocking failure is non-retryable', () => {
    failEveryQuery({ data: { code: 'UNAUTHORIZED' } });

    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { document: Document };
    };
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    const alert = document.querySelector('[role="alert"]');

    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Usage data is unavailable');
    expect(alert?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(alert?.querySelector('button')).toBeNull();
  });

  it('announces the retryable failure in an alert region with a native Try again control', async () => {
    failEveryQuery();

    const mounted = await mountDashboard(ORG_PROPS);
    try {
      const alert = mounted.container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain('Usage data is unavailable');
      expect(alert?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
      const retry = alert?.querySelector('button');
      expect(retry).not.toBeNull();
      expect(retry?.textContent).toBe('Try again');
    } finally {
      mounted.unmount();
    }
  });

  it('loads summary, breakdowns, timeseries, and table through one dashboard query', () => {
    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(mockUseUsageDashboard).toHaveBeenCalledTimes(1);
    const dashboardArgs = mockUseUsageDashboard.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(dashboardArgs).toEqual(
      expect.objectContaining({
        organizationId: 'org-1',
        viewAs: 'org-wide',
        includeUserBreakdown: true,
        metric: 'cost',
        splitBy: undefined,
        tableGroupBy: [],
        tableLimit: 101,
        enabled: true,
      })
    );
    expect(mockUseUsageTimeseries).not.toHaveBeenCalled();
    expect(mockUseUsageTable).not.toHaveBeenCalled();
  });

  it('passes the selected metric and grouping into the dashboard query', () => {
    mockDashboardGroupBy = 'model';

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(mockUseUsageDashboard).toHaveBeenCalledTimes(1);
    expect(mockUseUsageDashboard.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        metric: 'cost',
        splitBy: 'model',
        tableGroupBy: ['model'],
        tableLimit: 101,
      })
    );
    expect(mockUseUsageTimeseries).not.toHaveBeenCalled();
    expect(mockUseUsageTable).not.toHaveBeenCalled();
  });

  it('keeps the panels that loaded when one widget fails', () => {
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

  it('does not offer retry for a non-retryable failed widget while other panels load', () => {
    mockErrors.summary = true;
    mockQueryErrors.summary = { data: { code: 'UNAUTHORIZED' } };

    const html = renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(html).not.toContain('Usage data is unavailable');
    expect(html).toContain('data-summary-error="true"');
    expect(html).not.toContain('>Retry<');
    expect(mockPanelRenders.features).toBe(1);
    expect(mockPanelRenders.models).toBe(1);
    expect(mockPanelRenders.projects).toBe(1);
    expect(mockPanelRenders.timeseries).toBe(1);
    expect(mockPanelRenders.table).toBe(1);
  });

  it.each<{
    usageView: 'overview' | 'ai-usage';
    isSupport: boolean;
    shown: boolean;
    panels: string[];
  }>([
    {
      usageView: 'overview',
      isSupport: false,
      shown: true,
      panels: ['AIAdoptionScoreCard', 'FeatureAdoptionView'],
    },
    {
      usageView: 'ai-usage',
      isSupport: false,
      shown: false,
      panels: ['ActiveKiloclawsTable'],
    },
    {
      usageView: 'ai-usage',
      isSupport: true,
      shown: true,
      panels: ['AIAdoptionScoreCard'],
    },
  ])(
    'shows the enterprise adoption score on $usageView (support: $isSupport): $shown',
    async ({ usageView, isSupport, shown, panels }) => {
      mockDashboardUsageView = usageView;

      const mounted = await mountDashboard({
        ...ORG_PROPS,
        organizationPlan: 'enterprise',
        isSupport,
      });
      try {
        expect(mounted.container.querySelector('[data-ai-adoption-score="true"]') !== null).toBe(
          shown
        );
        expect(loadedPanels()).toEqual([...panels].sort());
      } finally {
        mounted.unmount();
      }
    }
  );

  it('keeps independent org panels visible when the usage report fails', async () => {
    failEveryQuery();

    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(mounted.container.textContent).toContain('Usage data is unavailable');
      expect(mounted.container.querySelector('[role="alert"]')).not.toBeNull();
      expect(mounted.container.querySelector('[data-ai-adoption-score="true"]')).not.toBeNull();
      expect(mounted.container.querySelector('[data-active-kiloclaws="true"]')).not.toBeNull();
      expect(loadedPanels()).toEqual(['AIAdoptionScoreCard', 'ActiveKiloclawsTable'].sort());
      expect(mounted.container.querySelector('[data-usage-toolbar="true"]')).not.toBeNull();
      expect(mounted.container.querySelector('[data-usage-mobile-filters="true"]')).not.toBeNull();
      expect(mounted.container.textContent).toContain('Try again');
      expect(mockScopeQueryOptions).toHaveBeenCalledWith(
        { organizationId: 'org-1' },
        { trpc: { context: { skipBatch: true } } }
      );
    } finally {
      mounted.unmount();
    }
  });

  it('does not preload org user labels on the default org-wide view', () => {
    mockDashboardUsers = [{ id: 'user-inline', name: 'Inline', email: 'inline@example.test' }];
    mockUserBreakdown = { breakdown: [{ key: 'user-inline', value: 1 }] };

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    expect(
      mockResolveOrgUsers.mock.calls.filter(([, , options]) => options?.enabled === true)
    ).toEqual([]);
    expect(mockLastUsersLabelFor?.('user-inline')).toBe('inline@example.test');
  });

  it.each([
    { label: 'non-user groupBy', groupBy: 'feature' as const },
    { label: 'compute view', groupBy: 'none' as const, usageView: 'compute' as const },
    {
      label: 'spend-alerts view',
      groupBy: 'none' as const,
      usageView: 'spend-alerts' as const,
    },
    {
      label: 'enterprise overview',
      groupBy: 'none' as const,
      usageView: 'overview' as const,
      plan: 'enterprise' as const,
    },
    {
      label: 'enterprise feature-adoption',
      groupBy: 'none' as const,
      usageView: 'feature-adoption' as const,
      plan: 'enterprise' as const,
    },
  ])('keeps the unfiltered preload disabled on $label', ({ groupBy, usageView, plan }) => {
    mockDashboardGroupBy = groupBy;
    if (usageView) mockDashboardUsageView = usageView;

    renderToStaticMarkup(
      renderDashboard(plan ? { ...ORG_PROPS, organizationPlan: plan } : ORG_PROPS)
    );

    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);
  });

  it.each([
    { label: 'personal context', props: { context: 'personal' as const }, orgScope: 'org-1' },
    { label: 'self-scoped org view', props: ORG_PROPS, orgScope: 'self' },
  ])(
    'keeps the unfiltered preload disabled on $label even with stale user state',
    ({ props, orgScope }) => {
      mockDashboardOrgScope = orgScope;
      mockDashboardGroupBy = 'user';
      mockDashboardFilters = { ...mockEmptyFilters, userIds: ['user-1'] };

      renderToStaticMarkup(renderDashboard(props));

      const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
        ([, userIds, options]) => userIds === undefined && options?.enabled === true
      );
      expect(unfilteredEnabled).toEqual([]);
    }
  );

  it('resolves user-grouped table labels with a targeted lookup without preloading all members', () => {
    mockDashboardGroupBy = 'user';
    mockTableData = {
      rows: [
        {
          datetime: '2026-12-01T00:00:00.000Z',
          dimensions: { user: 'user-row' },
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
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds?.includes('user-row')
          ? {
              data: { users: [{ id: 'user-row', name: 'Row User', email: 'row@example.test' }] },
              isPending: false,
              isSuccess: true,
            }
          : { data: undefined, isPending: true }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);
    const targetedEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) =>
        userIds !== undefined && userIds.includes('user-row') && options?.enabled === true
    );
    expect(targetedEnabled).toHaveLength(1);

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const row = mockLastTableProps?.data[0];
    if (!userColumn || !row) throw new Error('User table column missing');
    expect(userColumn.render?.('user-row', row)).toBe('row@example.test');
  });

  it('resolves active user filter labels with a targeted lookup', () => {
    mockDashboardFilters = { ...mockEmptyFilters, userIds: ['user-1'] };
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds === undefined
          ? { data: undefined, isPending: true }
          : userIds.includes('user-1')
            ? {
                data: { users: [{ id: 'user-1', name: 'Alice', email: 'alice@example.test' }] },
                isPending: false,
                isSuccess: true,
              }
            : { data: undefined, isPending: false }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);
    const targetedEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) =>
        userIds !== undefined && userIds.includes('user-1') && options?.enabled === true
    );
    expect(targetedEnabled).toHaveLength(1);
    expect(mockLastToolbarLabelForDimensionValue?.('user', 'user-1')).toBe('alice@example.test');
  });

  it('resolves missing userBreakdown ids immediately when the preload is disabled', () => {
    mockUserBreakdown = { breakdown: [{ key: 'user-missing', value: 1 }] };
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds === undefined
          ? { data: undefined, isPending: true }
          : userIds.includes('user-missing')
            ? {
                data: {
                  users: [{ id: 'user-missing', name: 'Missing', email: 'missing@example.test' }],
                },
                isPending: false,
                isSuccess: true,
              }
            : { data: undefined, isPending: false }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);
    const targetedEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) =>
        userIds !== undefined && options?.enabled === true && userIds.length > 0
    );
    expect(targetedEnabled).toHaveLength(1);
    expect(targetedEnabled[0]?.[1]).toContain('user-missing');
  });

  it.each([
    { usageView: 'compute', organizationPlan: 'teams' },
    { usageView: 'spend-alerts', organizationPlan: 'teams' },
    { usageView: 'overview', organizationPlan: 'enterprise' },
    { usageView: 'feature-adoption', organizationPlan: 'enterprise' },
  ] as const)(
    'does not preload user labels on the $usageView view',
    ({ usageView, organizationPlan }) => {
      mockDashboardUsageView = usageView;
      mockDashboardFilters = { ...mockEmptyFilters, userIds: ['user-1'] };
      mockTableData = {
        rows: [
          {
            datetime: '2026-12-01T00:00:00.000Z',
            dimensions: { user: 'user-2' },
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

      renderToStaticMarkup(renderDashboard({ ...ORG_PROPS, organizationPlan }));

      expect(
        mockResolveOrgUsers.mock.calls.some(
          ([, userIds, options]) => userIds === undefined && options?.enabled !== false
        )
      ).toBe(false);
      expect(
        mockResolveOrgUsers.mock.calls.every(([, , options]) => options?.enabled === false)
      ).toBe(true);
    }
  );

  it('caps the active filter user-label lookup at the lookup limit', () => {
    const filterUserIds = Array.from(
      { length: MAX_USER_LABEL_LOOKUP_IDS + 2 },
      (_, index) => `user-filter-${index}`
    );
    mockDashboardFilters = { ...mockEmptyFilters, userIds: filterUserIds };
    mockResolveOrgUsers.mockImplementation(() => ({ data: undefined, isPending: true }));

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls).toHaveLength(1);
    expect(enabledTargetedCalls[0]?.[0]).toEqual(['org-1']);
    expect(enabledTargetedCalls[0]?.[1]).toEqual(filterUserIds.slice(0, MAX_USER_LABEL_LOOKUP_IDS));
  });

  it('renders inline dashboard user labels without enabling a fallback lookup', () => {
    mockDashboardGroupBy = 'user';
    mockDashboardUsers = [{ id: 'user-1', name: 'Alice', email: 'alice@example.test' }];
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
    mockResolveOrgUsers.mockImplementation(() => ({ data: undefined, isPending: false }));

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls).toEqual([]);
    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const row = mockLastTableProps?.data[0];
    if (!userColumn || !row) throw new Error('User table column missing');
    expect(userColumn.render?.('user-1', row)).toBe('alice@example.test');
  });

  it('treats inline dashboard user labels as known without a fallback lookup', () => {
    mockDashboardGroupBy = 'user';
    mockDashboardUsers = [{ id: 'user-inline', name: 'Inline', email: 'inline@example.test' }];
    mockUserBreakdown = { breakdown: [{ key: 'user-inline', value: 1 }] };
    mockTableData = {
      rows: [
        {
          datetime: '2026-12-01T00:00:00.000Z',
          dimensions: { user: 'user-inline' },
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
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds === undefined
          ? { data: { users: [] }, isPending: false, isSuccess: true }
          : { data: { users: [] }, isPending: false, isSuccess: true }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const targetedLookupCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds]) => userIds !== undefined && userIds.length > 0
    );
    expect(targetedLookupCalls).toEqual([]);

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const row = mockLastTableProps?.data[0];
    if (!userColumn || !row) throw new Error('User table column missing');
    expect(userColumn.render?.('user-inline', row)).toBe('inline@example.test');
    expect(mockLastSeriesLabelFor?.('user-inline')).toBe('inline@example.test');
  });

  it('uses inline dashboard user labels for timeseries and table without a targeted fallback lookup', () => {
    mockDashboardGroupBy = 'user';
    mockDashboardUsers = [
      { id: 'user-ts-inline', name: 'Ts Inline', email: 'ts-inline@example.test' },
      { id: 'user-table-inline', name: 'Table Inline', email: 'table-inline@example.test' },
    ];
    mockTimeseriesData = {
      effectiveGranularity: 'day',
      timeseries: [{ datetime: '2026-12-01T00:00:00.000Z', value: 1, label: 'user-ts-inline' }],
    };
    mockTableData = {
      rows: [
        {
          datetime: '2026-12-01T00:00:00.000Z',
          dimensions: { user: 'user-table-inline' },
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
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds === undefined
          ? { data: { users: [] }, isPending: false, isSuccess: true }
          : { data: { users: [] }, isPending: false, isSuccess: true }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls).toEqual([]);

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const row = mockLastTableProps?.data[0];
    if (!userColumn || !row) throw new Error('User table column missing');
    expect(userColumn.render?.('user-table-inline', row)).toBe('table-inline@example.test');
    expect(mockLastSeriesLabelFor?.('user-ts-inline')).toBe('ts-inline@example.test');
  });

  it('merges filter, inline dashboard, and fallback user labels with precedence', () => {
    mockDashboardGroupBy = 'user';
    mockDashboardFilters = { ...mockEmptyFilters, userIds: ['user-base-only'] };
    mockDashboardUsers = [
      { id: 'user-shared', name: 'Dashboard Shared', email: 'dashboard-shared@example.test' },
      {
        id: 'user-fallback-overridden',
        name: 'Dashboard Old',
        email: 'dashboard-old@example.test',
      },
    ];
    mockTableData = {
      rows: ['user-shared', 'user-fallback-overridden', 'user-base-only', 'user-missing'].map(
        (userId, index) => ({
          datetime: `2026-12-0${index + 1}T00:00:00.000Z`,
          dimensions: { user: userId },
          costMicrodollars: 1,
          requestCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          errorCount: 0,
        })
      ),
    };
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) => {
        if (userIds?.includes('user-base-only')) {
          return {
            data: {
              users: [{ id: 'user-base-only', name: 'Base Only', email: 'base-only@example.test' }],
            },
            isPending: false,
            isSuccess: true,
          };
        }
        if (userIds?.includes('user-missing')) {
          return {
            data: {
              users: [{ id: 'user-missing', name: 'Missing Name', email: 'missing@example.test' }],
            },
            isPending: false,
            isSuccess: true,
          };
        }
        return { data: { users: [] }, isPending: false, isSuccess: true };
      }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const unfilteredEnabled = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds === undefined && options?.enabled === true
    );
    expect(unfilteredEnabled).toEqual([]);
    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls.map(call => call[1])).toEqual([
      ['user-base-only'],
      ['user-missing'],
    ]);

    const userColumn = mockLastTableProps?.columns.find(column => column.key === 'dim_user');
    const [sharedRow, overrideRow, baseOnlyRow, missingRow] = mockLastTableProps?.data ?? [];
    if (!userColumn || !sharedRow || !overrideRow || !baseOnlyRow || !missingRow) {
      throw new Error('User table column missing');
    }
    expect(userColumn.render?.('user-shared', sharedRow)).toBe('dashboard-shared@example.test');
    expect(userColumn.render?.('user-fallback-overridden', overrideRow)).toBe(
      'dashboard-old@example.test'
    );
    expect(userColumn.render?.('user-base-only', baseOnlyRow)).toBe('base-only@example.test');
    expect(userColumn.render?.('user-missing', missingRow)).toBe('missing@example.test');
    expect(mockLastSeriesLabelFor?.('user-shared')).toBe('dashboard-shared@example.test');
    expect(mockLastSeriesLabelFor?.('user-fallback-overridden')).toBe('dashboard-old@example.test');
  });

  it('resolves user-split timeseries labels through the targeted fallback lookup', () => {
    mockDashboardGroupBy = 'user';
    mockTimeseriesData = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-12-01T00:00:00.000Z', value: 1, label: 'user-ts' },
        { datetime: '2026-12-01T00:00:00.000Z', value: 2, label: '' },
      ],
    };
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) => {
        if (userIds === undefined) {
          return { data: { users: [] }, isPending: false, isSuccess: true };
        }
        if (userIds.includes('user-ts')) {
          return {
            data: { users: [{ id: 'user-ts', name: 'Ts User', email: 'ts@example.test' }] },
            isPending: false,
            isSuccess: true,
          };
        }
        return { data: { users: [] }, isPending: false, isSuccess: true };
      }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls).toHaveLength(1);
    expect(enabledTargetedCalls[0]?.[1]).toEqual(['user-ts']);
    expect(mockLastSeriesLabelFor?.('user-ts')).toBe('ts@example.test');
  });

  it('does not request targeted user lookups for timeseries labels in non-user groups', () => {
    mockDashboardGroupBy = 'feature';
    mockTimeseriesData = {
      effectiveGranularity: 'day',
      timeseries: [{ datetime: '2026-12-01T00:00:00.000Z', value: 1, label: 'feature-ts' }],
    };
    mockResolveOrgUsers.mockImplementation(
      (_organizationIds: string[], userIds: string[] | undefined) =>
        userIds === undefined
          ? { data: { users: [] }, isPending: false, isSuccess: true }
          : { data: { users: [] }, isPending: false, isSuccess: true }
    );

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) => userIds !== undefined && options?.enabled === true
    );
    expect(enabledTargetedCalls).toEqual([]);
    expect(mockLastSeriesLabelFor?.('feature-ts')).toBe('Feature Ts');
  });

  it('caps the fallback user-label lookup after excluding inline dashboard users', () => {
    const preloadedUserId = 'user-inline';
    const missingUserIds = Array.from(
      { length: MAX_USER_LABEL_LOOKUP_IDS + 2 },
      (_, index) => `user-missing-${index}`
    );
    const expectedLookupIds = missingUserIds.slice(0, MAX_USER_LABEL_LOOKUP_IDS);
    mockDashboardGroupBy = 'user';
    mockDashboardUsers = [
      {
        id: preloadedUserId,
        name: 'Inline User',
        email: 'inline@example.test',
      },
    ];
    mockUserBreakdown = {
      breakdown: [preloadedUserId, ...missingUserIds].map(key => ({ key, value: 1 })),
    };
    mockResolveOrgUsers.mockImplementation(() => ({ data: undefined, isPending: false }));

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const enabledTargetedCalls = mockResolveOrgUsers.mock.calls.filter(
      ([, userIds, options]) =>
        userIds !== undefined && options?.enabled === true && userIds.length > 0
    );
    expect(enabledTargetedCalls).toHaveLength(1);
    expect(enabledTargetedCalls[0]?.[0]).toEqual(['org-1']);
    expect(enabledTargetedCalls[0]?.[1]).toEqual(expectedLookupIds);
  });

  it('formats inference provider display labels for table rows, chart series, and filters', () => {
    mockDashboardGroupBy = 'inferenceProvider';
    mockTableData = {
      rows: [
        {
          datetime: '2026-12-01T00:00:00.000Z',
          dimensions: { inferenceProvider: 'bedrock' },
          costMicrodollars: 1,
          requestCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          errorCount: 0,
        },
        {
          datetime: '2026-12-02T00:00:00.000Z',
          dimensions: { inferenceProvider: 'acme-labs' },
          costMicrodollars: 1,
          requestCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          errorCount: 0,
        },
        {
          datetime: '2026-12-03T00:00:00.000Z',
          dimensions: { inferenceProvider: '' },
          costMicrodollars: 1,
          requestCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          errorCount: 0,
        },
        {
          datetime: '2026-12-04T00:00:00.000Z',
          dimensions: {},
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

    renderToStaticMarkup(renderDashboard(ORG_PROPS));

    const providerColumn = mockLastTableProps?.columns.find(
      column => column.key === 'dim_inferenceProvider'
    );
    const [bedrockRow, fallbackRow, emptyRow, missingRow] = mockLastTableProps?.data ?? [];
    if (!providerColumn || !bedrockRow || !fallbackRow || !emptyRow || !missingRow) {
      throw new Error('Inference provider table coverage missing');
    }

    expect(providerColumn.label).toBe('Provider');
    expect(providerColumn.render?.('bedrock', bedrockRow)).toBe('Amazon Bedrock');
    expect(providerColumn.sortAccessor?.(bedrockRow)).toBe('Amazon Bedrock');
    expect(providerColumn.render?.('acme-labs', fallbackRow)).toBe('Acme Labs');
    expect(providerColumn.sortAccessor?.(fallbackRow)).toBe('Acme Labs');
    expect(providerColumn.render?.('', emptyRow)).toBe('—');
    expect(providerColumn.sortAccessor?.(emptyRow)).toBe('');
    expect(providerColumn.render?.('', missingRow)).toBe('—');
    expect(providerColumn.sortAccessor?.(missingRow)).toBe('');

    expect(mockLastSeriesLabelFor?.('bedrock')).toBe('Amazon Bedrock');
    expect(mockLastSeriesLabelFor?.('acme-labs')).toBe('Acme Labs');
    expect(mockLastToolbarLabelForDimensionValue?.('inferenceProvider', 'bedrock')).toBe(
      'Amazon Bedrock'
    );
    expect(mockLastToolbarLabelForDimensionValue?.('inferenceProvider', 'acme-labs')).toBe(
      'Acme Labs'
    );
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
      expect(mockPanelRenders.toolbar).toBe(before.toolbar);
    } finally {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  it('refetches the consolidated dashboard query when it is retried', async () => {
    mockErrors.summary = true;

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
        button => button.getAttribute('data-summary-error') === 'true'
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

describe('UsageAnalyticsDashboard org scope reconciliation', () => {
  it('reconciles a clamped org scope back to URL-backed state', async () => {
    mockDashboardOrgScope = 'stale-org';
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(mockSetDashboardState).toHaveBeenCalledWith({ orgScope: 'self' });
    } finally {
      mounted.unmount();
    }
  });

  it('reconciles a support-overridden org scope back to the page organization', async () => {
    mockDashboardOrgScope = 'stale-org';
    const mounted = await mountDashboard({
      ...ORG_PROPS,
      callerRole: 'member',
      isSupport: true,
    });
    try {
      expect(mockSetDashboardState).toHaveBeenCalledWith({ orgScope: 'org-1' });
    } finally {
      mounted.unmount();
    }
  });

  it('does not reconcile org scope while the scope list is loading', async () => {
    mockScopeQueryResult = { isLoading: true };
    mockDashboardOrgScope = 'stale-org';
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(mockSetDashboardState).not.toHaveBeenCalledWith({ orgScope: expect.anything() });
    } finally {
      mounted.unmount();
    }
  });

  it('does not reconcile org scope in personal context', async () => {
    mockDashboardOrgScope = 'stale-org';
    const mounted = await mountDashboard({ context: 'personal' });
    try {
      expect(mockSetDashboardState).not.toHaveBeenCalledWith({ orgScope: expect.anything() });
    } finally {
      mounted.unmount();
    }
  });
});

function usageRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    datetime: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    dimensions: { model: `model-${index}` },
    costMicrodollars: index + 1,
    requestCount: index + 1,
    inputTokens: index + 1,
    outputTokens: index + 1,
    cacheWriteTokens: 0,
    cacheHitTokens: index,
    errorCount: 0,
  }));
}

function findButtonWithLabel(
  node: React.ReactNode,
  label: string
): React.ReactElement<{ onClick?: () => void }> | undefined {
  if (!React.isValidElement(node)) return undefined;
  const props = node.props as { children?: React.ReactNode; onClick?: () => void };
  if (props.onClick && Array.isArray(props.children) && props.children.includes(label)) {
    return node as React.ReactElement<{ onClick?: () => void }>;
  }
  const children = React.Children.toArray(props.children);
  for (const child of children) {
    const found = findButtonWithLabel(child, label);
    if (found) return found;
  }
  return undefined;
}

describe('UsageAnalyticsDashboard table row limits and CSV export', () => {
  it('renders at most 100 rows initially, expands to 500 on demand, and resets when filters change', async () => {
    mockTableData = { rows: usageRows(501) };
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(mockUseUsageDashboard.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ tableLimit: 101 })
      );
      expect(mockUseUsageTable).not.toHaveBeenCalled();
      expect(mockLastTableProps?.data).toHaveLength(100);
      expect(mockLastTableProps?.description).toContain('Showing the latest 100 rows');
      const expandButton = Array.from(mounted.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Show up to 500 rows')
      );
      if (!expandButton) throw new Error('Expand button missing');

      act(() => {
        expandButton.dispatchEvent(
          new mounted.container.ownerDocument.defaultView!.Event('click', { bubbles: true })
        );
      });

      expect(mockUseUsageDashboard.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ tableLimit: 501 })
      );
      expect(mockUseUsageTable).not.toHaveBeenCalled();
      expect(mockLastTableProps?.data).toHaveLength(500);
      expect(mockLastTableProps?.description).toContain('Showing the latest 500 rows');
      expect(
        Array.from(mounted.container.querySelectorAll('button')).some(button =>
          button.textContent?.includes('Show up to 500 rows')
        )
      ).toBe(false);

      mockDashboardFilters = { ...mockEmptyFilters, models: ['other/model'] };
      await mounted.rerender(ORG_PROPS);

      expect(mockUseUsageDashboard.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ tableLimit: 101 })
      );
      expect(mockUseUsageTable).not.toHaveBeenCalled();
      expect(mockLastTableProps?.data).toHaveLength(100);
      expect(
        Array.from(mounted.container.querySelectorAll('button')).some(button =>
          button.textContent?.includes('Show up to 500 rows')
        )
      ).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it('loads the full export when the initial table is truncated', async () => {
    mockTableData = { rows: usageRows(101) };
    mockLoadUsageExport.mockResolvedValue({ rows: [], users: [] });
    renderToStaticMarkup(renderDashboard(ORG_PROPS));
    const exportButton = findButtonWithLabel(mockLastTableProps?.headerActions, 'Download CSV');
    if (!exportButton) throw new Error('Download CSV button missing');

    await act(async () => {
      exportButton.props.onClick?.();
      await Promise.resolve();
    });

    expect(mockLoadUsageExport).toHaveBeenCalledTimes(1);
  });

  it('loads the full export when the expanded table is still truncated at 500 rows', async () => {
    mockTableData = { rows: usageRows(501) };
    mockLoadUsageExport.mockResolvedValue({ rows: [], users: [] });
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      const expandButton = Array.from(mounted.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Show up to 500 rows')
      );
      if (!expandButton) throw new Error('Expand button missing');
      act(() => {
        expandButton.dispatchEvent(
          new mounted.container.ownerDocument.defaultView!.Event('click', { bubbles: true })
        );
      });
      expect(mockLastTableProps?.data).toHaveLength(500);
      const exportButton = findButtonWithLabel(mockLastTableProps?.headerActions, 'Download CSV');
      if (!exportButton) throw new Error('Download CSV button missing');

      await act(async () => {
        exportButton.props.onClick?.();
        await Promise.resolve();
      });

      expect(mockLoadUsageExport).toHaveBeenCalledTimes(1);
    } finally {
      mounted.unmount();
    }
  });
});

describe('UsageAnalyticsDashboard deferred panel loading', () => {
  it('registers every conditional panel as a server-rendered dynamic import with a loading fallback', () => {
    expect(mockDynamicOptions).toHaveLength(7);
    for (const options of mockDynamicOptions) {
      expect(options.ssr).toBeUndefined();
      expect(typeof options.loading).toBe('function');
    }
  });

  it('loads no deferred panels on the personal overview', async () => {
    const mounted = await mountDashboard({ context: 'personal' });
    try {
      expect(loadedPanels()).toEqual([]);
    } finally {
      mounted.unmount();
    }
  });

  it('loads only the adoption score for a non-enterprise organization member', async () => {
    const mounted = await mountDashboard({ ...ORG_PROPS, callerRole: 'member' });
    try {
      expect(loadedPanels()).toEqual(['AIAdoptionScoreCard']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads the adoption score and active kiloclaws for a non-enterprise organization owner', async () => {
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual(['AIAdoptionScoreCard', 'ActiveKiloclawsTable']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads feature adoption and the adoption score on the enterprise overview', async () => {
    mockDashboardUsageView = 'overview';
    const mounted = await mountDashboard({ ...ORG_PROPS, organizationPlan: 'enterprise' });
    try {
      expect(loadedPanels()).toEqual(['AIAdoptionScoreCard', 'FeatureAdoptionView']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads feature adoption and recommendations on the enterprise feature adoption view', async () => {
    mockDashboardUsageView = 'feature-adoption';
    const mounted = await mountDashboard({ ...ORG_PROPS, organizationPlan: 'enterprise' });
    try {
      expect(loadedPanels()).toEqual(['FeatureAdoptionView', 'RecommendationsView']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads only compute usage on the compute view', async () => {
    mockDashboardUsageView = 'compute';
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual(['ComputeUsageSection']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads only spend alerts on the spend alerts view', async () => {
    mockDashboardUsageView = 'spend-alerts';
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual(['SpendAlertsPanel']);
    } finally {
      mounted.unmount();
    }
  });

  it('does not load benchmark charges when they are absent', async () => {
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual(['AIAdoptionScoreCard', 'ActiveKiloclawsTable']);
    } finally {
      mounted.unmount();
    }
  });

  it('loads benchmark charges when they are available', async () => {
    mockBenchmarkCharges = { status: 'ok' };
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual([
        'AIAdoptionScoreCard',
        'ActiveKiloclawsTable',
        'BenchmarkChargesCard',
      ]);
    } finally {
      mounted.unmount();
    }
  });

  it('loads benchmark charges when loading them fails', async () => {
    mockErrors.benchmark = true;
    const mounted = await mountDashboard(ORG_PROPS);
    try {
      expect(loadedPanels()).toEqual([
        'AIAdoptionScoreCard',
        'ActiveKiloclawsTable',
        'BenchmarkChargesCard',
      ]);
    } finally {
      mounted.unmount();
    }
  });
});
