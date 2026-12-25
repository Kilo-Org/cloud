/* eslint-disable max-lines -- the shared route mocks and the two route cases live in one mounted suite */
// Foreground freshness and hidden-tab gating on the real usage routes: while
// the Compute Charges tab is visible, changing the range, resuming the app or
// regaining focus must not touch the cached (and disabled) usage analytics
// queries.

import { createElement } from 'react';
import { type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OrganizationUsageRoute from '@/app/(app)/(tabs)/(3_profile)/organization/usage';
import UsageRoute from '@/app/(app)/usage';
import { i18n } from '@/i18n';
import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type NavigationStub = { isFocused: () => boolean; getParent: () => undefined };

const state = vi.hoisted(() => {
  const appStateListeners = new Set<(nextState: string) => void>();
  const navigation: { current: NavigationStub } = {
    current: { isFocused: () => true, getParent: () => undefined },
  };
  return {
    appStateListeners,
    navigation,
    focusEffect: { effect: undefined as (() => void) | undefined },
    org: undefined as string | undefined,
    requests: {
      summary: 0,
      timeseries: 0,
      breakdown: 0,
      coverage: 0,
      charges: 0,
    },
    inputs: {
      summary: [] as Record<string, unknown>[],
      charges: [] as Record<string, unknown>[],
    },
  };
});

vi.mock('react-native', () => ({
  View: 'View',
  AppState: {
    addEventListener: (_type: string, listener: (nextState: string) => void) => {
      state.appStateListeners.add(listener);
      return {
        remove: () => {
          state.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ org: state.org }),
  usePathname: () => '/usage',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn(), back: vi.fn() }),
  useNavigation: () => state.navigation.current,
  useFocusEffect: (effect: () => void) => {
    state.focusEffect.effect = effect;
  },
}));

vi.mock('@/lib/trpc', () => {
  const answer = {
    summary: () => ({
      costMicrodollars: 1_000_000,
      requestCount: 2,
      totalTokens: 100,
      inputTokens: 80,
      outputTokens: 20,
      costPerRequest: 500_000,
    }),
    timeseries: () => ({ timeseries: [] }),
    breakdown: () => ({ breakdown: [] }),
    coverage: () => ({ startDate: null, endDate: null, historyIncomplete: false }),
    charges: () => ({ rows: [], hasMore: false, truncated: false, payer: { type: 'user' } }),
  };

  function analyticsProcedure(
    name: 'summary' | 'timeseries' | 'breakdown' | 'coverage',
    path: string
  ) {
    return {
      queryOptions: (input?: Record<string, unknown>) => ({
        queryKey: [['usageAnalytics', path], input],
        queryFn: () => {
          state.requests[name] += 1;
          if (name === 'summary') {
            state.inputs.summary.push(input ?? {});
          }
          return Promise.resolve(answer[name]());
        },
      }),
    };
  }

  return {
    useTRPC: () => ({
      usageAnalytics: {
        getSummary: analyticsProcedure('summary', 'getSummary'),
        getTimeseries: analyticsProcedure('timeseries', 'getTimeseries'),
        getBreakdown: analyticsProcedure('breakdown', 'getBreakdown'),
        getCoverage: analyticsProcedure('coverage', 'getCoverage'),
      },
      computeBilling: {
        charges: {
          queryOptions: (input: Record<string, unknown>) => ({
            queryKey: [['computeBilling', 'charges'], input],
            queryFn: () => {
              state.requests.charges += 1;
              state.inputs.charges.push(input);
              return Promise.resolve(answer.charges());
            },
          }),
        },
      },
    }),
  };
});

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) => role === 'owner' || role === 'billing_manager',
  useOrgBoundary: (override?: string) => ({
    organizationId: override ?? 'org-1',
    contextOrganizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1' },
    orgs: [{ organizationId: 'org-1', role: 'owner' }],
    isLoading: false,
    isResolving: false,
  }),
}));
vi.mock('@/lib/hooks/use-org-deep-link-selection', () => ({
  useOrgDeepLinkSelection: () => undefined,
}));
vi.mock('@/lib/hooks/use-leave-stale-organization-scope', () => ({
  useLeaveStaleOrganizationScope: () => false,
}));
vi.mock('@/lib/hooks/use-repair-organization-route-stack', () => ({
  useRepairOrganizationRouteStack: () => undefined,
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: () => null,
}));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  Cpu: 'Cpu',
  LineChart: 'LineChart',
  Rows3: 'Rows3',
  X: 'X',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/usage/usage-bar-chart', () => ({ UsageBarChart: 'UsageBarChart' }));
vi.mock('@/components/usage/usage-breakdown-list', () => ({
  UsageBreakdownList: 'UsageBreakdownList',
}));
vi.mock('@/components/usage/usage-filters-bar', () => ({ UsageFiltersBar: 'UsageFiltersBar' }));
vi.mock('@/components/usage/usage-filter-sheet', () => ({ UsageFilterSheet: 'UsageFilterSheet' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => value,
  formatDurationIncludingZero: (value: number) => `${value}s`,
  formatNumber: String,
  formatPrefixedMoney: (value: number) => `$${value}`,
}));
vi.mock('@/components/usage/usage-format', () => ({
  formatComputeAmount: (value: number) => `$${value}`,
  formatComputeHourlyRate: (value: number) => `rate:${value}`,
  formatUsageCost: (value: number) => `$${value}`,
  formatUsageCostPrecise: (value: number) => `$${value}`,
  humanizeDimension: (value: string) => value,
}));

const mounted: ReactTestRenderer[] = [];

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

function analyticsQueries(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .getAll()
    .filter(query => {
      const root: unknown = query.queryKey[0];
      return Array.isArray(root) && root[0] === 'usageAnalytics';
    });
}

function expectCachedAnalyticsIntact(queryClient: QueryClient) {
  const queries = analyticsQueries(queryClient);
  expect(queries.filter(query => query.state.data !== undefined)).toHaveLength(5);
  expect(queries.every(query => !query.state.isInvalidated)).toBe(true);
}

function foregroundResume(): void {
  act(() => {
    for (const listener of state.appStateListeners) {
      listener('background');
    }
  });
  act(() => {
    for (const listener of state.appStateListeners) {
      listener('active');
    }
  });
}

function findSegmentedControl(renderer: ReactTestRenderer, accessibilityLabel: string) {
  return renderer.root.find(
    node =>
      Object.is(node.type, 'SegmentedControl') &&
      node.props.accessibilityLabel === accessibilityLabel
  );
}

const routes: { name: string; component: typeof UsageRoute | typeof OrganizationUsageRoute }[] = [
  { name: 'personal usage route', component: UsageRoute },
  { name: 'organization usage route', component: OrganizationUsageRoute },
];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-12T15:30:00.000Z'));
  state.appStateListeners.clear();
  state.navigation.current = { isFocused: () => true, getParent: () => undefined };
  state.focusEffect.effect = undefined;
  state.org = undefined;
  state.requests = { summary: 0, timeseries: 0, breakdown: 0, coverage: 0, charges: 0 };
  state.inputs = { summary: [], charges: [] };
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
  state.appStateListeners.clear();
  state.focusEffect.effect = undefined;
  vi.useRealTimers();
});

describe.each(routes)('$name hidden analytics queries', ({ component }) => {
  it('stay quiet on range change, resume, and focus regain while Compute Charges is shown', async () => {
    const ui = await renderWithProviders(createElement(component));
    mounted.push(ui.renderer);
    await settle();

    expect(state.requests).toEqual({
      summary: 1,
      timeseries: 1,
      breakdown: 2,
      coverage: 1,
      charges: 0,
    });
    const initialWindowStart = state.inputs.summary[0]?.startDate;

    // The mount focus is the first focus and refreshes nothing.
    act(() => {
      state.focusEffect.effect?.();
    });
    await settle();

    const viewTabs = findSegmentedControl(ui.renderer, i18n.t('usage.viewPicker'));
    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('compute');
    });
    await settle();

    expect(state.requests.charges).toBe(1);
    expect(state.requests.summary).toBe(1);
    expect(state.requests.timeseries).toBe(1);
    expect(state.requests.breakdown).toBe(2);
    expect(getRouteRecoveryScope(state.navigation.current)).toEqual([
      [['computeBilling', 'charges']],
    ]);

    // A range change while the compute tab is shown refreshes only charges.
    const rangeTabs = findSegmentedControl(ui.renderer, i18n.t('usage.rangePicker'));
    act(() => {
      (rangeTabs.props.onChange as (value: string) => void)('7d');
    });
    await settle();
    expect(state.requests.charges).toBe(2);
    expect(state.requests.summary).toBe(1);
    expect(state.requests.timeseries).toBe(1);
    expect(state.requests.breakdown).toBe(2);

    // Foreground resume refreshes only compute charges and leaves the cached
    // analytics queries un-invalidated.
    foregroundResume();
    await settle();
    expect(state.requests.charges).toBe(3);
    expect(state.requests.summary).toBe(1);
    expect(state.requests.timeseries).toBe(1);
    expect(state.requests.breakdown).toBe(2);
    expectCachedAnalyticsIntact(ui.queryClient);

    // Focus regain likewise refreshes only compute charges.
    act(() => {
      state.focusEffect.effect?.();
    });
    await settle();
    expect(state.requests.charges).toBe(4);
    expect(state.requests.summary).toBe(1);
    expect(state.requests.timeseries).toBe(1);
    expect(state.requests.breakdown).toBe(2);
    expectCachedAnalyticsIntact(ui.queryClient);

    // Switching back re-enables analytics for the updated range and updates
    // the route recovery scope to the visible tab's payloads.
    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('usage');
    });
    await settle();

    expect(state.requests.summary).toBe(2);
    expect(state.requests.timeseries).toBe(2);
    expect(state.requests.breakdown).toBe(4);
    expect(state.inputs.summary.at(-1)?.startDate).not.toBe(initialWindowStart);
    expect(state.requests.charges).toBe(4);
    expect(getRouteRecoveryScope(state.navigation.current)).toEqual([
      [['usageAnalytics', 'getSummary']],
      [['usageAnalytics', 'getTimeseries']],
      [['usageAnalytics', 'getBreakdown']],
    ]);
  });
});
