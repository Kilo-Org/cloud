/* eslint-disable max-lines -- the window, coverage and dimension-filter contracts share one mounted hook suite */
import { createElement } from 'react';
import { onlineManager, type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { selectUsageErrorView } from '@/components/usage/usage-error-view';
import {
  addUsageFilter,
  clearUsageFilters,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import {
  useUsageAnalytics,
  useUsageFilterSuggestions,
  useUsageTable,
  useUsageTimeseries,
} from '@/lib/hooks/use-usage-analytics';
import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

// The window's end is the moment the hook measured, and it is part of every
// query key, so a window rebuilt on a foreground resume would empty the cache
// and swap the dashboard for its skeleton. These tests pin that contract: a
// resume moves the window only when the UTC day changed.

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
    requests: { dashboard: 0, models: 0, features: 0, table: 0, timeseries: 0 },
    coverage: {
      mode: 'answer' as 'answer' | 'fail',
      value: noCoverage(),
      inputs: [] as unknown[],
    },
    inputs: {
      dashboard: [] as Record<string, unknown>[],
      models: [] as BreakdownInput[],
      features: [] as BreakdownInput[],
      table: [] as Record<string, unknown>[],
      timeseries: [] as Record<string, unknown>[],
    },
    dashboardErrors: undefined as Record<string, WidgetFailure> | undefined,
    dashboardFailure: undefined as Error | undefined,
    tableRows: [] as unknown[],
    breakdownRows: [] as BreakdownRow[],
    projectBreakdownRows: [] as BreakdownRow[],
    userBreakdownRows: [] as BreakdownRow[],
    users: [] as { id: string; name: string | null; email: string | null }[],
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
  const dashboardAnswer = (input: Record<string, unknown>) => ({
    summary: {
      costMicrodollars: 0,
      requestCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      costPerRequest: 0,
    },
    timeseries: { timeseries: [] },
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
    projectBreakdown: {
      breakdown: state.projectBreakdownRows,
      totalValue: 0,
      effectiveGranularity: 'day',
    },
    ...(input.includeUserBreakdown === true
      ? {
          userBreakdown: {
            breakdown: state.userBreakdownRows,
            totalValue: 0,
            effectiveGranularity: 'day',
          },
        }
      : {}),
    benchmarkCharges: {
      status: 'empty',
      totalCostMicrodollars: 0,
      totalRequestCount: 0,
      pools: [],
      hasMorePools: false,
    },
    users: state.users,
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
              return Promise.resolve(dashboardAnswer(input));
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
        getTimeseries: {
          queryOptions: (input: Record<string, unknown>) => ({
            queryKey: ['usageAnalytics', 'getTimeseries', input],
            retry: false,
            queryFn: () => {
              state.requests.timeseries += 1;
              state.inputs.timeseries.push(input);
              return Promise.resolve({
                timeseries: [],
                effectiveGranularity: input.granularity,
              });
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
  models: unknown;
  features: unknown;
  projects: unknown;
  users: unknown;
  modelsError: unknown;
  featuresError: unknown;
  projectsError: unknown;
  usersError: unknown;
  isLoading: boolean;
  isFetching: boolean;
  days: string[] | undefined;
  historyPartial: boolean;
  coverageStart: string | null;
};

const probeScope = vi.hoisted((): { current: ProbeScope } => ({
  current: { kind: 'personal' },
}));

function FilterProbe({ filters }: { filters: UsageFilters }) {
  useUsageAnalytics(probeScope.current, '7d', 'cost', filters);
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
  range: '7d' | '30d' | '90d';
  groupBy: 'none' | 'user' | 'model' | ['feature' | 'model'];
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

function Probe({
  holder,
  range = '7d',
  enabled = true,
  costSource = 'cost',
}: {
  holder: { current: ProbeState | undefined };
  range?: '7d' | '30d' | '90d';
  enabled?: boolean;
  costSource?: 'cost' | 'market';
}) {
  const usage = useUsageAnalytics(
    probeScope.current,
    range,
    'cost',
    undefined,
    enabled,
    costSource
  );
  holder.current = {
    summary: usage.summary,
    summaryError: usage.summaryError,
    seriesError: usage.seriesError,
    models: usage.models,
    features: usage.features,
    projects: usage.projects,
    users: usage.users,
    modelsError: usage.modelsError,
    featuresError: usage.featuresError,
    projectsError: usage.projectsError,
    usersError: usage.usersError,
    isLoading: usage.isLoading,
    isFetching: usage.isFetching,
    days: usage.points?.map(point => point.datetime),
    historyPartial: usage.historyPartial,
    coverageStart: usage.coverageStart,
  };
  return null;
}

type UsageTimeseriesProbeResult = ReturnType<typeof useUsageTimeseries>;

function TimeseriesProbe({
  holder,
  range = '7d',
  granularity = 'day',
  metric = 'cost',
  costSource = 'cost',
  splitBy = 'none',
  filters,
  enabled = true,
}: {
  holder: { current: UsageTimeseriesProbeResult | undefined };
  range?: '7d' | '30d' | '90d' | '1y' | 'today' | 'yesterday';
  granularity?: 'hour' | 'day' | 'week' | 'month';
  metric?: 'cost' | 'requests' | 'tokens' | 'errorRate';
  costSource?: 'cost' | 'market';
  splitBy?: 'none' | 'model' | 'user';
  filters?: UsageFilters;
  enabled?: boolean;
}) {
  const result = useUsageTimeseries({
    scope: probeScope.current,
    range,
    granularity,
    metric,
    costSource,
    splitBy,
    activeFilters: filters,
    enabled,
  });
  holder.current = result;
  return null;
}

type Mounted = {
  holder: { current: ProbeState | undefined };
  queryClient: QueryClient;
  unmount: () => void;
};

const mountedRenderers: { unmount: () => void }[] = [];

/** Let the queries resolve and the tree commit. */
async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function mountProbe(): Promise<Mounted> {
  const holder: { current: ProbeState | undefined } = { current: undefined };
  const { queryClient, unmount } = await renderWithProviders(createElement(Probe, { holder }));
  mountedRenderers.push({ unmount });
  await settle();
  return { holder, queryClient, unmount };
}

/** A background -> active edge, the way the app delivers a foreground resume. */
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
  state.requests = { dashboard: 0, models: 0, features: 0, table: 0, timeseries: 0 };
  onlineManager.setOnline(true);
  state.coverage.mode = 'answer';
  state.coverage.value = noCoverage();
  state.coverage.inputs = [];
  probeScope.current = { kind: 'personal' };
  state.inputs.dashboard = [];
  state.inputs.models = [];
  state.inputs.features = [];
  state.inputs.table = [];
  state.inputs.timeseries = [];
  state.dashboardErrors = undefined;
  state.dashboardFailure = undefined;
  state.tableRows = [];
  state.breakdownRows = [];
  state.projectBreakdownRows = [];
  state.userBreakdownRows = [];
  state.users = [];
});

afterEach(() => {
  for (const mounted of mountedRenderers.splice(0)) {
    mounted.unmount();
  }
  vi.useRealTimers();
});

describe('useUsageAnalytics window across a foreground resume', () => {
  it('ends the window at the end of the UTC day it mounted', async () => {
    const { holder } = await mountProbe();
    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T23:59:59.999Z',
    ]);
    expect(state.inputs.dashboard[0]?.startDate).toBe('2026-11-06T00:00:00.000Z');
    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.summaryError).toBeNull();
  });

  it('issues one consolidated dashboard request with the metric and breakdown limits', async () => {
    await mountProbe();
    expect(state.requests.dashboard).toBe(1);
    expect(state.requests.models).toBe(0);
    expect(state.requests.features).toBe(0);
    expect(state.inputs.dashboard[0]).toMatchObject({
      metric: 'cost',
      modelLimit: 10,
      featureLimit: 20,
      projectLimit: 10,
      userLimit: 10,
      includeProjectBreakdown: true,
      includeUserBreakdown: false,
      includeBenchmarkCharges: false,
      granularity: 'day',
    });
  });

  it('keeps the window, and with it the cached dashboard, when the resume stays on the same UTC day', async () => {
    const { holder, queryClient } = await mountProbe();
    expect(state.requests.dashboard).toBe(1);

    vi.setSystemTime(new Date('2026-11-12T18:05:00.000Z'));
    resume();
    await settle();

    // The key did not move, so nothing refetched it and the screen kept the
    // numbers it already had.
    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T23:59:59.999Z',
    ]);
    expect(state.requests.dashboard).toBe(1);
    expect(holder.current?.summary).toBeDefined();

    // The route's own foreground refresh refetches those keys in place on the
    // same edge. The cached summary stays visible while the read is in flight.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['usageAnalytics'] });
    });
    await settle();

    expect(state.requests.dashboard).toBe(2);
    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T23:59:59.999Z',
      '2026-11-12T23:59:59.999Z',
    ]);
    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.isFetching).toBe(false);
  });

  it('moves the window to the new UTC day when the resume crosses midnight', async () => {
    await mountProbe();

    vi.setSystemTime(new Date('2026-11-13T00:05:00.000Z'));
    resume();
    await settle();

    expect(state.inputs.dashboard.map(input => input.endDate)).toEqual([
      '2026-11-12T23:59:59.999Z',
      '2026-11-13T23:59:59.999Z',
    ]);
    expect(state.inputs.dashboard[1]?.startDate).toBe('2026-11-07T00:00:00.000Z');
  });

  it('moves the window from the midnight timer, without a resume', async () => {
    await mountProbe();

    // 8h30m to the UTC midnight after 15:30, plus the one-second margin.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000 + 30 * 60 * 1000 + 1_000);
    });
    await settle();

    expect(state.inputs.dashboard[1]?.startDate).toBe('2026-11-07T00:00:00.000Z');
    expect(state.inputs.dashboard[1]?.endDate).toBe('2026-11-13T23:59:59.999Z');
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
      models: 0,
      features: 0,
      table: 0,
      timeseries: 0,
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

    // Hidden queries are marked stale but do not refetch while disabled.
    expect(state.requests.dashboard).toBe(1);
    expect(state.coverage.inputs).toHaveLength(1);

    updateEnabled(true);
    await settle();
    expect(state.requests.dashboard).toBe(2);
    expect(state.coverage.inputs).toHaveLength(2);
  });
});

describe('useUsageAnalytics cost basis', () => {
  it('forwards costSource while keeping dashboard metric and granularity pinned', async () => {
    const holder: { current: ProbeState | undefined } = { current: undefined };
    const { unmount } = await renderWithProviders(
      createElement(Probe, { holder, costSource: 'market' })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.inputs.dashboard[0]).toMatchObject({
      metric: 'cost',
      granularity: 'day',
      costSource: 'market',
    });
  });
});

describe('useUsageTimeseries', () => {
  it('queries the shared window with granularity, metric, cost basis, grouping and filters', async () => {
    const filters = addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model');
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    const holder: { current: UsageTimeseriesProbeResult | undefined } = { current: undefined };
    const { unmount } = await renderWithProviders(
      createElement(TimeseriesProbe, {
        holder,
        range: '7d',
        granularity: 'hour',
        metric: 'errorRate',
        costSource: 'market',
        splitBy: 'user',
        filters,
      })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.requests.timeseries).toBe(1);
    expect(state.inputs.timeseries[0]).toMatchObject({
      organizationId: 'org-1',
      viewAs: 'org-wide',
      granularity: 'hour',
      costSource: 'market',
      metric: 'errorRate',
      splitBy: 'user',
      models: ['acme/model'],
      allowPartialHistory: true,
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T23:59:59.999Z',
    });
    expect(holder.current?.timeseries).toEqual([]);
    expect(holder.current?.effectiveGranularity).toBe('hour');
    expect(holder.current?.window).toEqual({
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T23:59:59.999Z',
    });
  });

  it('omits splitBy for none and does not fetch while disabled', async () => {
    const holder: { current: UsageTimeseriesProbeResult | undefined } = { current: undefined };
    const { unmount } = await renderWithProviders(
      createElement(TimeseriesProbe, { holder, splitBy: 'none' })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.inputs.timeseries[0]).not.toHaveProperty('splitBy');

    const disabledHolder: { current: UsageTimeseriesProbeResult | undefined } = {
      current: undefined,
    };
    const disabled = await renderWithProviders(
      createElement(TimeseriesProbe, { holder: disabledHolder, enabled: false })
    );
    mountedRenderers.push({ unmount: disabled.unmount });
    await settle();
    expect(state.requests.timeseries).toBe(1);
  });

  it('accepts the positional call shape', async () => {
    function PositionalProbe({ holder }: { holder: { current: unknown } }) {
      holder.current = useUsageTimeseries(
        probeScope.current,
        'today',
        'hour',
        'requests',
        'cost',
        'model'
      );
      return null;
    }
    const holder = { current: undefined as unknown };
    const { unmount } = await renderWithProviders(createElement(PositionalProbe, { holder }));
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.inputs.timeseries.at(-1)).toMatchObject({
      granularity: 'hour',
      metric: 'requests',
      splitBy: 'model',
      startDate: '2026-11-12T00:00:00.000Z',
    });
  });
});

describe('useUsageAnalytics active dimension filters', () => {
  it('forwards include and exclude filters on the consolidated dashboard request', async () => {
    const filters = addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model'),
      'feature',
      'exclude',
      'code-review'
    );
    const { unmount } = await renderWithProviders(createElement(FilterProbe, { filters }));
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.inputs.dashboard).toHaveLength(1);
    const input = state.inputs.dashboard[0];
    expect(input?.models).toEqual(['acme/model']);
    expect(input?.excludedFeatures).toEqual(['code-review']);
    expect(state.requests.dashboard).toBe(1);
  });

  it('keeps the fourth filters argument optional', async () => {
    await mountProbe();
    expect(state.inputs.dashboard[0]?.models).toBeUndefined();
    expect(state.inputs.dashboard[0]?.excludedFeatures).toBeUndefined();
  });
});

describe('useUsageAnalytics breakdown scopes', () => {
  const PROJECT_ROW = { key: 'project-1', label: 'project-1', value: 4, percentage: 100 };
  const USER_ROW = { key: 'user-1', label: 'Ada Lovelace', value: 4, percentage: 100 };

  it('returns project rows for a personal scope without requesting users', async () => {
    state.projectBreakdownRows = [PROJECT_ROW];
    const { holder } = await mountProbe();

    expect(state.inputs.dashboard[0]).toMatchObject({
      includeProjectBreakdown: true,
      projectLimit: 10,
      includeUserBreakdown: false,
      userLimit: 10,
    });
    expect(holder.current?.projects).toEqual([PROJECT_ROW]);
    expect(holder.current?.users).toBeUndefined();
    expect(holder.current?.usersError).toBeNull();
    expect(holder.current?.isLoading).toBe(false);
  });

  it('requests and returns the labeled user breakdown for a single org-wide organization scope', async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    state.userBreakdownRows = [USER_ROW];
    state.users = [{ id: 'user-1', name: 'Ada Lovelace', email: null }];
    const { holder } = await mountProbe();

    expect(state.inputs.dashboard[0]).toMatchObject({
      organizationId: 'org-1',
      viewAs: 'org-wide',
      includeProjectBreakdown: true,
      projectLimit: 10,
      includeUserBreakdown: true,
      userLimit: 10,
    });
    expect(holder.current?.projects).toEqual([]);
    expect(holder.current?.users).toEqual([USER_ROW]);
    expect(holder.current?.usersError).toBeNull();
  });

  it('does not request the user breakdown for org self, personal or all-organizations scopes', async () => {
    for (const scope of [
      { kind: 'personal' as const },
      { kind: 'organization' as const, organizationId: 'org-1', orgWide: false },
      { kind: 'all-organizations' as const, organizationIds: ['org-1', 'org-child-1'] },
    ]) {
      probeScope.current = scope;
      state.inputs.dashboard = [];
      // eslint-disable-next-line no-await-in-loop -- each scope mounts once with its own query cache
      const { holder } = await mountProbe();

      expect(state.inputs.dashboard.at(-1)).toMatchObject({
        includeProjectBreakdown: true,
        projectLimit: 10,
        includeUserBreakdown: false,
        userLimit: 10,
      });
      expect(holder.current?.users).toBeUndefined();
      expect(holder.current?.usersError).toBeNull();
    }
  });
});

describe('useUsageTable', () => {
  it('queries the shared window, active filters and dimension grouping', async () => {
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
      startDate: '2026-11-06T00:00:00.000Z',
      endDate: '2026-11-12T23:59:59.999Z',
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
        range: '90d',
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
        range: '90d',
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

  it('does not fetch breakdown suggestions while the sheet is closed', async () => {
    const { unmount } = await renderWithProviders(
      createElement(SuggestionProbe, { dimension: 'model', enabled: false })
    );
    mountedRenderers.push({ unmount });
    await settle();
    expect(state.requests.models).toBe(0);
    expect(state.requests.features).toBe(0);
  });

  it('asks for 100 suggestion rows without active filters', async () => {
    const { unmount } = await renderWithProviders(
      createElement(SuggestionProbe, { dimension: 'model', enabled: true })
    );
    mountedRenderers.push({ unmount });
    await settle();

    expect(state.requests.models).toBe(1);
    const input = state.inputs.models[0];
    expect(input).toMatchObject({ dimension: 'model', metric: 'cost', limit: 100 });
    expect(input?.models).toBeUndefined();
    expect(input?.excludedModels).toBeUndefined();
    expect(input?.features).toBeUndefined();
    expect(input?.excludedFeatures).toBeUndefined();
  });
});

describe('useUsageAnalytics scope inputs', () => {
  it('sends a personal-context organization membership as include-orgs self', async () => {
    probeScope.current = {
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-9',
    };
    await mountProbe();

    expect(state.inputs.dashboard[0]).toMatchObject({
      organizationId: 'org-9',
      personalScope: 'include-orgs',
      viewAs: 'self',
    });
    expect(state.coverage.inputs).toEqual([{ organizationId: 'org-9' }]);
  });

  it('sends personal all-usage without an organization id', async () => {
    probeScope.current = { kind: 'personal', includeOrgs: true };
    await mountProbe();

    expect(state.inputs.dashboard[0]).toMatchObject({
      personalScope: 'include-orgs',
      viewAs: 'self',
    });
    expect(state.inputs.dashboard[0]).not.toHaveProperty('organizationId');
    expect(state.coverage.inputs).toEqual([undefined]);
  });

  it('sends all-organizations ids and org-wide view across each analytics query', async () => {
    const organizationIds = ['org-1', 'org-child-1'];
    probeScope.current = { kind: 'all-organizations', organizationIds };
    await mountProbe();

    expect(state.inputs.dashboard[0]).toMatchObject({
      organizationIds,
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
    });
    expect(state.inputs.dashboard[0]).not.toHaveProperty('organizationId');
    expect(state.coverage.inputs).toEqual([{ organizationIds }]);

    const holder = { current: undefined as unknown };
    const table = await renderWithProviders(
      createElement(TableProbe, {
        scope: { kind: 'all-organizations', organizationIds },
        range: '7d',
        groupBy: 'user',
        holder,
      })
    );
    mountedRenderers.push({ unmount: table.unmount });
    await settle();
    expect(state.inputs.table.at(-1)).toMatchObject({
      organizationIds,
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
      groupBy: ['user'],
    });
    expect(state.inputs.table.at(-1)).not.toHaveProperty('organizationId');

    const suggestionHolder = {
      current: undefined as ReturnType<typeof useUsageFilterSuggestions> | undefined,
    };
    const suggestions = await renderWithProviders(
      createElement(SuggestionProbe, {
        dimension: 'model',
        enabled: true,
        holder: suggestionHolder,
      })
    );
    mountedRenderers.push({ unmount: suggestions.unmount });
    await settle();
    expect(state.inputs.models.at(-1)).toMatchObject({
      organizationIds,
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
    });
    expect(state.inputs.models.at(-1)).not.toHaveProperty('organizationId');
  });
});

describe('useUsageAnalytics coverage', () => {
  const WHOLE_WINDOW = [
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
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const { holder } = await mountProbe();

    expect(holder.current?.days).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBe('2026-11-10T14:00:00.000Z');
  });

  it('does not flag a window the built history fully covers, though the scope has older usage', async () => {
    state.coverage.value = {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: true,
    };
    const { holder } = await mountProbe();

    expect(holder.current?.days).toEqual(WHOLE_WINDOW);
    expect(holder.current?.historyPartial).toBe(false);
  });

  it('does not flag a partial window for a scope created inside the built history', async () => {
    state.coverage.value = {
      startDate: '2026-11-10T14:00:00.000Z',
      endDate: '2026-11-12T15:00:00.000Z',
      historyIncomplete: false,
    };
    const { holder } = await mountProbe();

    expect(holder.current?.days).toEqual(['2026-11-10', '2026-11-11', '2026-11-12']);
    expect(holder.current?.historyPartial).toBe(false);
  });

  it('shows no points and a partial flag when nothing is built yet', async () => {
    state.coverage.value = { startDate: null, endDate: null, historyIncomplete: true };
    const { holder } = await mountProbe();

    expect(holder.current?.days).toEqual([]);
    expect(holder.current?.historyPartial).toBe(true);
    expect(holder.current?.coverageStart).toBeNull();
  });

  it('treats a failed coverage read as unknown: whole window, no notice', async () => {
    state.coverage.mode = 'fail';
    const { holder } = await mountProbe();

    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.days).toEqual(WHOLE_WINDOW);
    expect(holder.current?.historyPartial).toBe(false);
  });
});

describe('useUsageAnalytics per-widget dashboard errors', () => {
  it('surfaces widget failures as tRPC envelopes and hides failed widget data', async () => {
    state.breakdownRows = [{ key: 'ok', label: 'ok', value: 1, percentage: 100 }];
    state.projectBreakdownRows = [
      { key: 'project-1', label: 'project-1', value: 2, percentage: 100 },
    ];
    state.dashboardErrors = {
      summary: { code: 'FORBIDDEN', message: 'denied' },
      timeseries: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' },
      modelBreakdown: { code: 'NOT_FOUND', message: 'missing' },
    };
    const { holder } = await mountProbe();

    expect(holder.current?.summary).toBeUndefined();
    expect(holder.current?.days).toBeUndefined();
    expect(holder.current?.models).toBeUndefined();
    expect(holder.current?.features).toEqual([
      { key: 'ok', label: 'ok', value: 1, percentage: 100 },
    ]);
    expect(holder.current?.projects).toEqual([
      { key: 'project-1', label: 'project-1', value: 2, percentage: 100 },
    ]);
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
    expect(selectUsageErrorView(holder.current?.modelsError)).toEqual({
      name: 'not-found',
      variant: 'not-found',
      showRetry: false,
    });
    expect(holder.current?.featuresError).toBeNull();
    expect(holder.current?.projectsError).toBeNull();
  });

  it('keeps project and user widget failures isolated from sibling breakdowns', async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    state.breakdownRows = [{ key: 'ok', label: 'ok', value: 1, percentage: 100 }];
    state.dashboardErrors = {
      projectBreakdown: { code: 'INTERNAL_SERVER_ERROR', message: 'projects failed' },
      userBreakdown: { code: 'FORBIDDEN', message: 'users denied' },
    };
    const { holder } = await mountProbe();

    expect(holder.current?.projects).toBeUndefined();
    expect(holder.current?.projectsError).toEqual({
      data: { code: 'INTERNAL_SERVER_ERROR', message: 'projects failed' },
    });
    expect(holder.current?.users).toBeUndefined();
    expect(holder.current?.usersError).toEqual({
      data: { code: 'FORBIDDEN', message: 'users denied' },
    });
    expect(holder.current?.models).toEqual([{ key: 'ok', label: 'ok', value: 1, percentage: 100 }]);
    expect(holder.current?.features).toEqual([
      { key: 'ok', label: 'ok', value: 1, percentage: 100 },
    ]);
    expect(holder.current?.modelsError).toBeNull();
    expect(holder.current?.featuresError).toBeNull();
  });

  it('reports no errors when every widget succeeds', async () => {
    const { holder } = await mountProbe();
    expect(holder.current?.summaryError).toBeNull();
    expect(holder.current?.seriesError).toBeNull();
    expect(holder.current?.modelsError).toBeNull();
    expect(holder.current?.featuresError).toBeNull();
    expect(holder.current?.projectsError).toBeNull();
    expect(holder.current?.usersError).toBeNull();
  });

  it('prefers a fresh top-level failure over stale per-widget errors', async () => {
    state.dashboardErrors = {
      summary: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' },
      timeseries: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' },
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
    expect(selectUsageErrorView(holder.current?.seriesError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(selectUsageErrorView(holder.current?.modelsError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(selectUsageErrorView(holder.current?.featuresError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(selectUsageErrorView(holder.current?.projectsError)).toEqual({
      name: 'permission',
      variant: 'permission',
      showRetry: false,
    });
    expect(holder.current?.usersError).toBeNull();
  });
});
