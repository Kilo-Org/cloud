/* eslint-disable max-lines -- the window, trend-query and filter contracts share one mounted hook suite */
import { createElement } from 'react';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { selectUsageErrorView } from '@/components/usage/usage-error-view';
import {
  addUsageFilter,
  clearUsageFilters,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import { type UsageTrendSeries } from '@/components/usage/usage-trend';
import {
  useUsageAnalytics,
  useUsageFilterSuggestions,
  useUsageTable,
} from '@/lib/hooks/use-usage-analytics';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
} from '@/lib/hooks/usage-window';
import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

type BreakdownInput = { dimension?: string } & Record<string, unknown>;
type BreakdownRow = { key: string; label?: string; value?: number; percentage?: number };
type WidgetFailure = { code: string; message: string };

type CoverageAnswer = {
  startDate: string | null;
  endDate: string | null;
  historyIncomplete: boolean;
};
type ProbeScope = Parameters<typeof useUsageAnalytics>[0];

function noCoverage(): CoverageAnswer {
  return { startDate: null, endDate: null, historyIncomplete: false };
}

const state = vi.hoisted(() => {
  const appStateListeners = new Set<(nextState: string) => void>();
  return {
    appStateListeners,
    requests: { dashboard: 0, timeseries: 0, models: 0, features: 0, table: 0 },
    coverage: {
      mode: 'answer' as 'answer' | 'fail',
      value: noCoverage(),
      inputs: [] as unknown[],
    },
    inputs: {
      dashboard: [] as Record<string, unknown>[],
      timeseries: [] as Record<string, unknown>[],
      models: [] as BreakdownInput[],
      features: [] as BreakdownInput[],
      table: [] as Record<string, unknown>[],
    },
    timeseriesAnswer: {
      effectiveGranularity: 'day',
      timeseries: [] as { datetime: string; value: number; label?: string }[],
    },
    timeseriesFailure: undefined as Error | undefined,
    dashboardErrors: undefined as Record<string, WidgetFailure> | undefined,
    dashboardFailure: undefined as Error | undefined,
    tableRows: [] as unknown[],
    breakdownRows: [] as BreakdownRow[],
  };
});

vi.mock('react-native', () => ({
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

vi.mock('@/lib/trpc', () => {
  const emptyBreakdown = { breakdown: [], totalValue: 0, effectiveGranularity: 'day' };
  const dashboardAnswer = () => ({
    summary: {
      costMicrodollars: 0,
      requestCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      costPerRequest: 0,
    },
    modelBreakdown: {
      breakdown: state.breakdownRows,
      totalValue: 0,
      effectiveGranularity: 'day',
    },
    featureBreakdown: {
      breakdown: state.breakdownRows,
      totalValue: 0,
      effectiveGranularity: 'day',
    },
    projectBreakdown: emptyBreakdown,
    benchmarkCharges: {
      status: 'empty',
      totalCostMicrodollars: 0,
      totalRequestCount: 0,
      pools: [],
      hasMorePools: false,
    },
    users: [],
    ...(state.dashboardErrors === undefined ? {} : { errors: state.dashboardErrors }),
  });

  return {
    useTRPC: () => ({
      usageAnalytics: {
        getDashboard: {
          queryOptions: (input: Record<string, unknown>) => ({
            queryKey: ['usageAnalytics', 'getDashboard', input],
            retry: false,
            queryFn: () => {
              state.requests.dashboard += 1;
              state.inputs.dashboard.push(input);
              if (state.dashboardFailure !== undefined) {
                return Promise.reject(state.dashboardFailure);
              }
              return Promise.resolve(dashboardAnswer());
            },
          }),
        },
        getTimeseries: {
          queryOptions: (input: Record<string, unknown>) => ({
            queryKey: ['usageAnalytics', 'getTimeseries', input],
            retry: false,
            queryFn: () => {
              state.requests.timeseries += 1;
              state.inputs.timeseries.push(input);
              if (state.timeseriesFailure !== undefined) {
                return Promise.reject(state.timeseriesFailure);
              }
              return Promise.resolve(state.timeseriesAnswer);
            },
          }),
        },
        getCoverage: {
          queryOptions: (input?: Record<string, unknown>) => ({
            queryKey: ['usageAnalytics', 'getCoverage', input],
            queryFn: () => {
              state.coverage.inputs.push(input);
              return state.coverage.mode === 'fail'
                ? Promise.reject(new Error('coverage unavailable'))
                : Promise.resolve(state.coverage.value);
            },
          }),
        },
        getTable: {
          queryOptions: (input: Record<string, unknown>) => ({
            queryKey: ['usageAnalytics', 'getTable', input],
            queryFn: () => {
              state.requests.table += 1;
              state.inputs.table.push(input);
              return Promise.resolve({
                rows: state.tableRows,
                effectiveGranularity: 'day',
              });
            },
          }),
        },
        getBreakdown: {
          queryOptions: (input: BreakdownInput) => {
            const name = input.dimension === 'feature' ? 'features' : 'models';
            return {
              queryKey: ['usageAnalytics', 'getBreakdown', input],
              queryFn: () => {
                state.requests[name] += 1;
                state.inputs[name].push(input);
                return Promise.resolve({ breakdown: state.breakdownRows });
              },
            };
          },
        },
      },
    }),
  };
});

type ProbeState = {
  summary: unknown;
  summaryError: unknown;
  seriesError: unknown;
  breakdownError: unknown;
  models: unknown;
  features: unknown;
  isFetching: boolean;
  trend: UsageTrendSeries;
  days: string[];
  historyPartial: boolean;
  coverageStart: string | null;
};

const probeScope = vi.hoisted((): { current: ProbeScope } => ({
  current: { kind: 'personal' },
}));

type ProbeProps = {
  holder: { current: ProbeState | undefined };
  scope?: ProbeScope;
  range?: UsageRange;
  metric?: Parameters<typeof useUsageAnalytics>[2];
  filters?: UsageFilters;
  enabled?: boolean;
  granularity?: UsageGranularity;
  costSource?: UsageCostSource;
  splitBy?: Parameters<typeof useUsageAnalytics>[7];
};

function Probe({
  holder,
  scope = probeScope.current,
  range = '7d',
  metric = 'cost',
  filters,
  enabled = true,
  granularity,
  costSource,
  splitBy,
}: ProbeProps) {
  const usage = useUsageAnalytics(
    scope,
    range,
    metric,
    filters,
    enabled,
    granularity,
    costSource,
    splitBy
  );
  holder.current = {
    summary: usage.summary,
    summaryError: usage.summaryError,
    seriesError: usage.seriesError,
    breakdownError: usage.breakdownError,
    models: usage.models,
    features: usage.features,
    isFetching: usage.isFetching,
    trend: usage.trend,
    days: usage.trend.chartData.map(point => point.datetime),
    historyPartial: usage.historyPartial,
    coverageStart: usage.coverageStart,
  };
  return null;
}

function TableProbe({
  scope,
  range,
  groupBy,
  filters,
  holder,
}: {
  scope: ProbeScope;
  range: UsageRange;
  groupBy: 'none' | 'model' | ['feature' | 'model'];
  filters?: UsageFilters;
  holder: { current: unknown };
}) {
  holder.current = useUsageTable(scope, range, groupBy, filters);
  return null;
}

function SuggestionProbe({
  dimension,
  enabled,
  holder,
}: {
  dimension: 'feature' | 'model';
  enabled: boolean;
  holder?: { current: ReturnType<typeof useUsageFilterSuggestions> | undefined };
}) {
  const result = useUsageFilterSuggestions(probeScope.current, '7d', dimension, enabled);
  if (holder) {
    holder.current = result;
  }
  return null;
}

const mountedRenderers: { unmount: () => void }[] = [];

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function mountProbe(props: Omit<ProbeProps, 'holder'> = {}) {
  const holder: { current: ProbeState | undefined } = { current: undefined };
  const { renderer, queryClient, unmount } = await renderWithProviders(
    createElement(Probe, { ...props, holder })
  );
  mountedRenderers.push({ unmount });
  await settle();
  return { holder, renderer, queryClient, unmount };
}

function resume(): void {
  const deliver = (nextState: string) => {
    act(() => {
      for (const listener of state.appStateListeners) {
        listener(nextState);
      }
    });
  };
  deliver('background');
  deliver('active');
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-12T15:30:00.000Z'));
  state.requests = { dashboard: 0, timeseries: 0, models: 0, features: 0, table: 0 };
  onlineManager.setOnline(true);
  state.coverage.mode = 'answer';
  state.coverage.value = noCoverage();
  state.coverage.inputs = [];
  probeScope.current = { kind: 'personal' };
  state.inputs.dashboard = [];
  state.inputs.timeseries = [];
  state.inputs.models = [];
  state.inputs.features = [];
  state.inputs.table = [];
  state.timeseriesAnswer = { effectiveGranularity: 'day', timeseries: [] };
  state.timeseriesFailure = undefined;
  state.dashboardErrors = undefined;
  state.dashboardFailure = undefined;
  state.tableRows = [];
  state.breakdownRows = [];
});

afterEach(() => {
  for (const mounted of mountedRenderers.splice(0)) {
    mounted.unmount();
  }
  vi.useRealTimers();
});

describe('useUsageAnalytics queries', () => {
  it('keeps the dashboard free of metric and splitBy and reads trends separately', async () => {
    await mountProbe({ range: '30d', metric: 'requests' });

    expect(state.requests.dashboard).toBe(1);
    expect(state.requests.timeseries).toBe(1);
    expect(state.inputs.dashboard[0]).toMatchObject({
      granularity: 'day',
      costSource: 'cost',
      modelLimit: 10,
      featureLimit: 20,
      includeProjectBreakdown: false,
      includeBenchmarkCharges: false,
    });
    expect(state.inputs.dashboard[0]?.metric).toBeUndefined();
    expect(state.inputs.dashboard[0]?.splitBy).toBeUndefined();
    expect(state.inputs.timeseries[0]).toMatchObject({
      granularity: 'day',
      costSource: 'cost',
      metric: 'requests',
    });
    expect(state.inputs.timeseries[0]?.splitBy).toBeUndefined();
  });

  it('forwards granularity, cost basis and grouping to both trend and dashboard reads', async () => {
    await mountProbe({
      range: '1y',
      metric: 'errorRate',
      granularity: 'week',
      costSource: 'market',
      splitBy: 'feature',
    });

    expect(state.inputs.dashboard[0]).toMatchObject({
      granularity: 'week',
      costSource: 'market',
      startDate: '2025-11-12T15:00:00.000Z',
      endDate: '2026-11-12T16:00:00.000Z',
    });
    expect(state.inputs.timeseries[0]).toMatchObject({
      granularity: 'week',
      costSource: 'market',
      metric: 'errorRate',
      splitBy: 'feature',
    });
  });

  it('does not refetch the dashboard when only the chart metric or grouping changes', async () => {
    const { renderer, queryClient } = await mountProbe({ range: '30d', metric: 'cost' });
    expect(state.requests.dashboard).toBe(1);
    expect(state.requests.timeseries).toBe(1);

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, {
            holder: { current: undefined },
            range: '30d',
            metric: 'tokens',
            splitBy: 'model',
          })
        )
      );
    });
    await settle();

    expect(state.requests.dashboard).toBe(1);
    expect(state.requests.timeseries).toBe(2);
    expect(state.inputs.timeseries.at(-1)).toMatchObject({
      metric: 'tokens',
      splitBy: 'model',
    });
  });

  it('uses the period default granularity when none is supplied', async () => {
    await mountProbe({ range: 'today' });
    expect(state.inputs.timeseries[0]).toMatchObject({ granularity: 'hour' });
  });

  it('defaults a one-year period to monthly granularity', async () => {
    await mountProbe({ range: '1y' });
    expect(state.inputs.timeseries[0]).toMatchObject({ granularity: 'month' });
  });
});

describe('useUsageAnalytics window across a foreground resume', () => {
  it('ends rolling windows at the next whole UTC hour', async () => {
    const { holder } = await mountProbe({ range: '7d' });
    expect(state.inputs.dashboard[0]).toMatchObject({
      startDate: '2026-11-05T15:00:00.000Z',
      endDate: '2026-11-12T16:00:00.000Z',
    });
    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.summaryError).toBeNull();
  });

  it('keeps the window, and with it the cached queries, when the resume stays on the same UTC day', async () => {
    await mountProbe({ range: '7d' });
    expect(state.requests.dashboard).toBe(1);

    vi.setSystemTime(new Date('2026-11-12T18:05:00.000Z'));
    resume();
    await settle();

    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T16:00:00.000Z',
    ]);
    expect(state.requests.dashboard).toBe(1);
    expect(state.requests.timeseries).toBe(1);
  });

  it('moves the window to the new UTC day when the resume crosses midnight', async () => {
    await mountProbe({ range: '7d' });

    vi.setSystemTime(new Date('2026-11-13T00:05:00.000Z'));
    resume();
    await settle();

    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T16:00:00.000Z',
      '2026-11-13T01:00:00.000Z',
    ]);
    expect(state.inputs.dashboard[1]?.startDate).toBe('2026-11-06T00:00:00.000Z');
  });

  it('moves the window from the midnight timer, without a resume', async () => {
    await mountProbe({ range: '7d' });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000 + 30 * 60 * 1000 + 1_000);
    });
    await settle();

    expect(state.inputs.dashboard[1]?.startDate).toBe('2026-11-06T00:00:00.000Z');
    expect(state.inputs.dashboard[1]?.endDate).toBe('2026-11-13T01:00:00.000Z');
  });
});

describe('useUsageAnalytics enabled gating', () => {
  it('does not fetch analytics queries while disabled, across range changes', async () => {
    const holder: { current: ProbeState | undefined } = { current: undefined };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(Probe, { holder, enabled: false })
    );
    mountedRenderers.push({ unmount });
    await settle();

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, { holder, range: '30d', enabled: false })
        )
      );
    });
    await settle();

    expect(state.requests).toEqual({
      dashboard: 0,
      timeseries: 0,
      models: 0,
      features: 0,
      table: 0,
    });
    expect(state.coverage.inputs).toEqual([]);
  });

  it('skips refetching disabled queries on invalidation and refreshes when re-enabled', async () => {
    const holder: { current: ProbeState | undefined } = { current: undefined };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(Probe, { holder, enabled: true })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.requests.dashboard).toBe(1);
    expect(state.coverage.inputs).toHaveLength(1);

    const updateEnabled = (enabled: boolean) => {
      act(() => {
        renderer.update(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, { holder, enabled })
          )
        );
      });
    };

    updateEnabled(false);
    await settle();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['usageAnalytics'] });
    });
    await settle();

    expect(state.requests.dashboard).toBe(1);
    expect(state.coverage.inputs).toHaveLength(1);

    updateEnabled(true);
    await settle();
    expect(state.requests.dashboard).toBe(2);
    expect(state.coverage.inputs).toHaveLength(2);
  });
});

describe('useUsageAnalytics filters and trend data', () => {
  it('forwards include and exclude filters on the dashboard and timeseries reads', async () => {
    const filters = addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model'),
      'feature',
      'exclude',
      'code-review'
    );
    await mountProbe({ filters });
    expect(state.inputs.dashboard[0]).toMatchObject({
      models: ['acme/model'],
      excludedFeatures: ['code-review'],
    });
    expect(state.inputs.timeseries[0]).toMatchObject({
      models: ['acme/model'],
      excludedFeatures: ['code-review'],
    });
  });

  it('keeps the fourth filters argument optional', async () => {
    await mountProbe();
    expect(state.inputs.dashboard[0]?.models).toBeUndefined();
    expect(state.inputs.dashboard[0]?.excludedFeatures).toBeUndefined();
  });

  it('builds the trend series from the timeseries read and coverage window', async () => {
    state.timeseriesAnswer = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-11-10', value: 3 },
        { datetime: '2026-11-12', value: 5 },
      ],
    };
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const { holder } = await mountProbe({ range: '7d', granularity: 'day' });

    expect(holder.current?.days).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(holder.current?.trend.chartData[1]).toEqual({ datetime: '2026-11-11', value: 0 });
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBe('2026-11-10T14:00:00.000Z');
  });

  it('keeps observed data while coverage is unknown and treats a failed coverage read as unknown', async () => {
    state.coverage.mode = 'fail';
    state.timeseriesAnswer = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-11-11', value: 1 },
        { datetime: '2026-11-12', value: 2 },
      ],
    };
    const { holder } = await mountProbe({ range: '7d', granularity: 'day' });
    expect(holder.current?.days).toEqual(['2026-11-11', '2026-11-12']);
    expect(holder.current?.historyPartial).toBe(false);
  });

  it('shows no trend and a partial flag when nothing is built yet', async () => {
    state.coverage.value = { startDate: null, endDate: null, historyIncomplete: true };
    const { holder } = await mountProbe({ range: '7d' });
    expect(holder.current?.days).toEqual([]);
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBeNull();
  });

  it('reports no errors when every widget succeeds', async () => {
    const { holder } = await mountProbe();
    expect(holder.current?.summaryError).toBeNull();
    expect(holder.current?.seriesError).toBeNull();
    expect(holder.current?.breakdownError).toBeNull();
  });

  it('prefers a fresh top-level failure over stale per-widget errors', async () => {
    state.dashboardErrors = {
      summary: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' },
      modelBreakdown: { code: 'NOT_FOUND', message: 'missing' },
    };
    const { holder, queryClient } = await mountProbe();
    expect(selectUsageErrorView(holder.current?.summaryError)).toEqual({
      name: 'server',
      variant: 'server',
      showRetry: true,
    });

    state.dashboardFailure = Object.assign(new Error('dashboard failed'), {
      data: { code: 'FORBIDDEN', message: 'denied' },
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['usageAnalytics'] });
    });
    await settle();

    expect(selectUsageErrorView(holder.current?.summaryError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(holder.current?.seriesError).toBeNull();
    expect(selectUsageErrorView(holder.current?.breakdownError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
  });

  it('surfaces widget and timeseries failures on their own errors', async () => {
    state.breakdownRows = [{ key: 'ok', label: 'ok', value: 1, percentage: 100 }];
    state.dashboardErrors = {
      summary: { code: 'FORBIDDEN', message: 'denied' },
      modelBreakdown: { code: 'NOT_FOUND', message: 'missing' },
    };
    state.timeseriesFailure = Object.assign(new Error('trend failed'), {
      data: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' },
    });
    const { holder } = await mountProbe();

    expect(holder.current?.summary).toBeUndefined();
    expect(holder.current?.models).toBeUndefined();
    expect(holder.current?.days).toEqual([]);
    expect(selectUsageErrorView(holder.current?.summaryError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(selectUsageErrorView(holder.current?.seriesError)).toEqual({
      name: 'server',
      variant: 'server',
      showRetry: true,
    });
    expect(selectUsageErrorView(holder.current?.breakdownError)).toEqual({
      name: 'not-found',
      variant: 'not-found',
      showRetry: false,
    });
  });
});

describe('useUsageAnalytics coverage', () => {
  const OBSERVED = {
    effectiveGranularity: 'day' as const,
    timeseries: [{ datetime: '2026-11-12', value: 1 }],
  };
  const WHOLE_WINDOW = [
    '2026-11-05',
    '2026-11-06',
    '2026-11-07',
    '2026-11-08',
    '2026-11-09',
    '2026-11-10',
    '2026-11-11',
    '2026-11-12',
  ];

  it("asks for the caller's own coverage with no input in a personal scope", async () => {
    await mountProbe();
    expect(state.coverage.inputs).toEqual([undefined]);
  });

  it("asks for the organization's coverage in an organization scope", async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    await mountProbe();
    expect(state.coverage.inputs).toEqual([{ organizationId: 'org-1' }]);
  });

  it('leaves the days before coverage out of the series and flags the totals as partial', async () => {
    state.timeseriesAnswer = OBSERVED;
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const { holder } = await mountProbe({ granularity: 'day' });

    expect(holder.current?.days).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBe('2026-11-10T14:00:00.000Z');
  });

  it('does not flag a window the built history fully covers, though the scope has older usage', async () => {
    state.timeseriesAnswer = OBSERVED;
    state.coverage.value = {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const { holder } = await mountProbe({ granularity: 'day' });

    expect(holder.current?.days).toEqual(WHOLE_WINDOW);
    expect(holder.current?.historyPartial).toBe(false);
  });

  it('does not flag a partial window for a scope created inside the built history', async () => {
    state.timeseriesAnswer = OBSERVED;
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: false,
    };
    const { holder } = await mountProbe({ granularity: 'day' });

    expect(holder.current?.days).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(holder.current?.historyPartial).toBe(false);
  });

  it('shows no points and a partial flag when nothing is built yet', async () => {
    state.coverage.value = { startDate: null, endDate: null, historyIncomplete: true };
    const { holder } = await mountProbe({ granularity: 'day' });

    expect(holder.current?.days).toEqual([]);
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBeNull();
  });

  it('treats a failed coverage read as unknown without inventing unobserved days', async () => {
    state.coverage.mode = 'fail';
    state.timeseriesAnswer = OBSERVED;
    const { holder } = await mountProbe({ granularity: 'day' });

    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.days).toEqual(['2026-11-12']);
    expect(holder.current?.historyPartial).toBe(false);
  });
});

describe('useUsageTable', () => {
  it('queries the shared window, active filters, day granularity and grouping', async () => {
    const filters = addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model');
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
        range: '7d',
        groupBy: 'model',
        filters,
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.inputs.table).toHaveLength(1);
    expect(state.inputs.table[0]).toMatchObject({
      organizationId: 'org-1',
      viewAs: 'org-wide',
      granularity: 'day',
      allowPartialHistory: true,
      startDate: '2026-11-05T15:00:00.000Z',
      endDate: '2026-11-12T16:00:00.000Z',
      models: ['acme/model'],
      groupBy: ['model'],
      limit: 10_000,
    });
  });

  it('sends an empty groupBy for none and accepts a one-dimension array', async () => {
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '30d',
        groupBy: 'none',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.inputs.table[0]?.groupBy).toEqual([]);

    const second = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '30d',
        groupBy: ['feature'],
        holder,
      })
    );
    mountedRenderers.push({ unmount: second.unmount });
    await settle();
    expect(state.inputs.table.at(-1)?.groupBy).toEqual(['feature']);
  });

  it('settles while the device reports offline', async () => {
    onlineManager.setOnline(false);
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '7d',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.requests.table).toBe(1);
  });

  it('reports partial history from coverage for the table window', async () => {
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '7d',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(holder.current).toMatchObject({
      coverageStart: '2026-11-10T14:00:00.000Z',
      historyPartial: true,
    });
  });

  it('does not flag a table window fully covered by the built history', async () => {
    state.coverage.value = {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '7d',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(holder.current).toMatchObject({
      coverageStart: '2026-10-01T00:00:00.000Z',
      historyPartial: false,
    });
  });

  it('flags a table that reached the server row cap as possibly truncated', async () => {
    state.tableRows = Array.from({ length: 10_000 }, (_, index) => ({ index }));
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '1y',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(holder.current).toMatchObject({ truncated: true });
  });

  it('does not flag a table below the server row cap as truncated', async () => {
    state.tableRows = Array.from({ length: 9_999 }, (_, index) => ({ index }));
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'personal' },
        range: '1y',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(holder.current).toMatchObject({ truncated: false });
  });

  it('maps an organization scope without org-wide access to self view', async () => {
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: false },
        range: '7d',
        groupBy: 'model',
        holder,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.inputs.table).toHaveLength(1);
    expect(state.inputs.table[0]).toMatchObject({
      organizationId: 'org-1',
      viewAs: 'self',
    });
    expect(state.coverage.inputs).toEqual([{ organizationId: 'org-1' }]);
  });
});

describe('useUsageFilterSuggestions', () => {
  it('keeps keys referentially stable when breakdown data is unchanged', async () => {
    state.breakdownRows = [{ key: 'beta' }, { key: '' }, { key: 'alpha' }];
    const holder = {
      current: undefined as ReturnType<typeof useUsageFilterSuggestions> | undefined,
    };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(SuggestionProbe, { dimension: 'model', enabled: true, holder })
    );
    mountedRenderers.push({ unmount });
    await settle();
    const first = holder.current?.keys;
    expect(first).toEqual(['beta', 'alpha']);

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SuggestionProbe, { dimension: 'model', enabled: true, holder })
        )
      );
    });
    expect(holder.current?.keys).toBe(first);
  });

  it('asks for 100 suggestion rows with day granularity without active filters', async () => {
    const { unmount } = await renderWithProviders(
      createElement(SuggestionProbe, { dimension: 'model', enabled: true })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.requests.models).toBe(1);
    const input = state.inputs.models[0];
    expect(input).toMatchObject({
      dimension: 'model',
      metric: 'cost',
      granularity: 'day',
      limit: 100,
    });
    expect(input?.models).toBeUndefined();
  });

  it('does not fetch breakdown suggestions while the sheet is closed', async () => {
    const { unmount } = await renderWithProviders(
      createElement(SuggestionProbe, { dimension: 'model', enabled: false })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.requests.models).toBe(0);
    expect(state.requests.features).toBe(0);
  });
});
