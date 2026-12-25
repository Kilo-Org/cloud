/* eslint-disable max-lines -- the window, coverage and dimension-filter contracts share one mounted hook suite */
import { createElement } from 'react';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addUsageFilter,
  clearUsageFilters,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import {
  useUsageAnalytics,
  useUsageFilterSuggestions,
  useUsageTable,
} from '@/lib/hooks/use-usage-analytics';
import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

// The window's end is the moment the hook measured, and it is part of every
// query key, so a window rebuilt on a foreground resume would empty the cache
// and swap the dashboard for its skeleton. These tests pin that contract: a
// resume moves the window only when the UTC day changed.

type BreakdownInput = { dimension?: string } & Record<string, unknown>;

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
    requests: {
      summary: 0,
      timeseries: 0,
      models: 0,
      features: 0,
      projects: 0,
      users: 0,
      table: 0,
    },
    coverage: {
      mode: 'answer' as 'answer' | 'fail',
      value: noCoverage(),
      inputs: [] as unknown[],
    },
    inputs: {
      summary: [] as Record<string, unknown>[],
      timeseries: [] as Record<string, unknown>[],
      models: [] as BreakdownInput[],
      features: [] as BreakdownInput[],
      projects: [] as BreakdownInput[],
      users: [] as BreakdownInput[],
      table: [] as Record<string, unknown>[],
    },
    tableRows: [] as unknown[],
    failBreakdown: [] as string[],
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
  const answer = {
    summary: () => ({
      costMicrodollars: 0,
      requestCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      costPerRequest: 0,
    }),
    timeseries: () => ({ timeseries: [] }),
    breakdown: () => ({ breakdown: [] }),
    table: () => ({ rows: state.tableRows, effectiveGranularity: 'day' }),
  };

  function procedure(name: 'summary' | 'timeseries' | 'table', path: string) {
    return {
      queryOptions: (input: Record<string, unknown>) => ({
        queryKey: ['usageAnalytics', path, input],
        queryFn: () => {
          state.requests[name] += 1;
          state.inputs[name].push(input);
          return Promise.resolve(answer[name]());
        },
      }),
    };
  }

  return {
    useTRPC: () => ({
      usageAnalytics: {
        getSummary: procedure('summary', 'getSummary'),
        getTimeseries: procedure('timeseries', 'getTimeseries'),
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
        getTable: procedure('table', 'getTable'),
        getBreakdown: {
          queryOptions: (input: BreakdownInput) => {
            let name: 'features' | 'projects' | 'users' | 'models' = 'models';
            if (input.dimension === 'feature') {
              name = 'features';
            } else if (input.dimension === 'project') {
              name = 'projects';
            } else if (input.dimension === 'user') {
              name = 'users';
            }
            return {
              queryKey: ['usageAnalytics', 'getBreakdown', input],
              queryFn: () => {
                state.requests[name] += 1;
                state.inputs[name].push(input);
                if (state.failBreakdown.includes(input.dimension ?? '')) {
                  return Promise.reject(new Error(`${input.dimension} breakdown unavailable`));
                }
                return Promise.resolve(answer.breakdown());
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
  isFetching: boolean;
  days: string[] | undefined;
  historyPartial: boolean;
  coverageStart: string | null;
  breakdowns: ReturnType<typeof useUsageAnalytics>['breakdowns'];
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
}: {
  dimension: 'feature' | 'model';
  enabled: boolean;
}) {
  useUsageFilterSuggestions(probeScope.current, '7d', dimension, enabled);
  return null;
}

function Probe({ holder }: { holder: { current: ProbeState | undefined } }) {
  const usage = useUsageAnalytics(probeScope.current, '7d', 'cost');
  holder.current = {
    summary: usage.summary,
    isFetching: usage.isFetching,
    days: usage.points?.map(point => point.datetime),
    historyPartial: usage.historyPartial,
    coverageStart: usage.coverageStart,
    breakdowns: usage.breakdowns,
  };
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
  state.requests = {
    summary: 0,
    timeseries: 0,
    models: 0,
    features: 0,
    projects: 0,
    users: 0,
    table: 0,
  };
  onlineManager.setOnline(true);
  state.coverage.mode = 'answer';
  state.coverage.value = noCoverage();
  state.coverage.inputs = [];
  probeScope.current = { kind: 'personal' };
  state.inputs.summary = [];
  state.inputs.timeseries = [];
  state.inputs.models = [];
  state.inputs.features = [];
  state.inputs.projects = [];
  state.inputs.users = [];
  state.inputs.table = [];
  state.tableRows = [];
  state.failBreakdown = [];
});

afterEach(() => {
  for (const mounted of mountedRenderers.splice(0)) {
    mounted.unmount();
  }
  vi.useRealTimers();
});

describe('useUsageAnalytics window across a foreground resume', () => {
  it('ends the window at the moment the screen mounted', async () => {
    const { holder } = await mountProbe();
    expect(state.inputs.summary.map(input => input.endDate)).toEqual(['2026-11-12T15:30:00.000Z']);
    expect(state.inputs.summary[0]?.startDate).toBe('2026-11-06T00:00:00.000Z');
    expect(holder.current?.summary).toBeDefined();
  });

  it('keeps the window, and with it the cached dashboard, when the resume stays on the same UTC day', async () => {
    const { holder, queryClient } = await mountProbe();
    expect(state.requests.summary).toBe(1);

    vi.setSystemTime(new Date('2026-11-12T18:05:00.000Z'));
    resume();
    await settle();

    // The key did not move, so nothing refetched it and the screen kept the
    // numbers it already had.
    expect(state.inputs.summary.map(input => input.endDate)).toEqual(['2026-11-12T15:30:00.000Z']);
    expect(state.requests.summary).toBe(1);
    expect(holder.current?.summary).toBeDefined();

    // The route's own foreground refresh refetches those keys in place on the
    // same edge. The cached summary stays visible while the read is in flight.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['usageAnalytics'] });
    });
    await settle();

    expect(state.requests.summary).toBe(2);
    expect(state.inputs.summary.map(input => input.endDate)).toEqual([
      '2026-11-12T15:30:00.000Z',
      '2026-11-12T15:30:00.000Z',
    ]);
    expect(holder.current?.summary).toBeDefined();
    expect(holder.current?.isFetching).toBe(false);
  });

  it('moves the window to the new UTC day when the resume crosses midnight', async () => {
    await mountProbe();

    vi.setSystemTime(new Date('2026-11-13T00:05:00.000Z'));
    resume();
    await settle();

    expect(state.inputs.summary.map(input => input.endDate)).toEqual([
      '2026-11-12T15:30:00.000Z',
      '2026-11-13T00:05:00.000Z',
    ]);
    expect(state.inputs.summary[1]?.startDate).toBe('2026-11-07T00:00:00.000Z');
  });

  it('moves the window from the midnight timer, without a resume', async () => {
    await mountProbe();

    // 8h30m to the UTC midnight after 15:30, plus the one-second margin.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000 + 30 * 60 * 1000 + 1_000);
    });
    await settle();

    expect(state.inputs.summary[1]?.startDate).toBe('2026-11-07T00:00:00.000Z');
    expect(String(state.inputs.summary[1]?.endDate)).toMatch(/^2026-11-13T00:00:/);
  });
});

describe('useUsageAnalytics active dimension filters', () => {
  it('forwards include and exclude filters to the summary, timeseries and both breakdowns', async () => {
    const filters = addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model'),
      'feature',
      'exclude',
      'code-review'
    );
    const { unmount } = await renderWithProviders(createElement(FilterProbe, { filters }));
    mountedRenderers.push({ unmount });
    await settle();

    for (const inputs of [
      state.inputs.summary,
      state.inputs.timeseries,
      state.inputs.models,
      state.inputs.features,
      state.inputs.projects,
    ]) {
      expect(inputs).toHaveLength(1);
      const input = inputs[0];
      expect(input?.models).toEqual(['acme/model']);
      expect(input?.excludedFeatures).toEqual(['code-review']);
    }
    // Personal usage never queries the org-wide user breakdown.
    expect(state.inputs.users).toHaveLength(0);
  });

  it('forwards include and exclude filters to the org-wide user breakdown too', async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    const filters = addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'project', 'include', 'handbook'),
      'user',
      'exclude',
      'user-2'
    );
    const { unmount } = await renderWithProviders(createElement(FilterProbe, { filters }));
    mountedRenderers.push({ unmount });
    await settle();

    for (const inputs of [
      state.inputs.summary,
      state.inputs.timeseries,
      state.inputs.models,
      state.inputs.features,
      state.inputs.projects,
      state.inputs.users,
    ]) {
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.projects).toEqual(['handbook']);
      expect(inputs[0]?.excludedUserIds).toEqual(['user-2']);
    }
  });

  it('keeps the fourth filters argument optional', async () => {
    await mountProbe();
    expect(state.inputs.summary[0]?.models).toBeUndefined();
    expect(state.inputs.summary[0]?.excludedFeatures).toBeUndefined();
  });
});

describe('useUsageAnalytics breakdown queries', () => {
  it('queries top projects for a personal scope and leaves top users disabled', async () => {
    const { holder } = await mountProbe();

    expect(state.inputs.projects).toHaveLength(1);
    expect(state.inputs.projects[0]).toMatchObject({
      dimension: 'project',
      metric: 'cost',
      limit: 10,
    });
    expect(state.inputs.projects[0]?.organizationId).toBeUndefined();
    expect(state.inputs.users).toHaveLength(0);
    expect(state.requests.users).toBe(0);
    expect(holder.current?.breakdowns.users).toMatchObject({
      rows: undefined,
      error: null,
      isPending: false,
    });
  });

  it('queries top projects but not top users for an organization self scope', async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: false };
    const { holder } = await mountProbe();

    expect(state.inputs.projects).toHaveLength(1);
    expect(state.inputs.projects[0]).toMatchObject({
      dimension: 'project',
      metric: 'cost',
      limit: 10,
      organizationId: 'org-1',
      viewAs: 'self',
    });
    expect(state.inputs.users).toHaveLength(0);
    expect(state.requests.users).toBe(0);
    expect(holder.current?.breakdowns.users.isPending).toBe(false);
  });

  it('queries top projects and top users for an organization-wide scope', async () => {
    probeScope.current = { kind: 'organization', organizationId: 'org-1', orgWide: true };
    await mountProbe();

    expect(state.inputs.projects).toHaveLength(1);
    expect(state.inputs.projects[0]).toMatchObject({
      dimension: 'project',
      metric: 'cost',
      limit: 10,
      organizationId: 'org-1',
      viewAs: 'org-wide',
    });
    expect(state.inputs.users).toHaveLength(1);
    expect(state.inputs.users[0]).toMatchObject({
      dimension: 'user',
      metric: 'cost',
      limit: 10,
      organizationId: 'org-1',
      viewAs: 'org-wide',
    });
  });

  it('keeps each breakdown section error and retry independent', async () => {
    state.failBreakdown = ['model'];
    const { holder } = await mountProbe();

    expect(holder.current?.breakdowns.models.error).toBeTruthy();
    expect(holder.current?.breakdowns.features.error).toBeNull();
    expect(holder.current?.breakdowns.projects.error).toBeNull();
    expect(holder.current?.breakdowns.projects.rows).toBeDefined();

    const before = { ...state.requests };
    act(() => {
      holder.current?.breakdowns.projects.refetch();
    });
    await settle();

    expect(state.requests.projects).toBe(before.projects + 1);
    expect(state.requests.models).toBe(before.models);
    expect(state.requests.features).toBe(before.features);
    expect(state.requests.summary).toBe(before.summary);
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
      endDate: '2026-11-12T15:30:00.000Z',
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
