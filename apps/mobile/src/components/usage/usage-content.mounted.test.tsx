/* eslint-disable max-lines -- the totals grid, dimension filter and view switcher contracts share one mounted suite */
// Each tile of the totals grid is one accessibility element, announced in the
// order the tile reads (caption, value, then its own detail). Reading the grid
// by position instead puts both values first, both captions second, and the
// tokens tile's input/output detail after the average-cost caption.

import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';
import { i18n } from '@/i18n';

import { UsageContent } from './usage-content';

const usage = vi.hoisted(() => {
  type Entry = { key: string; label: string; value: number; percentage: number };
  type Summary = {
    costMicrodollars: number;
    requestCount: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    costPerRequest: number;
  };
  const summary: Summary = {
    costMicrodollars: 5_000_000,
    requestCount: 12,
    totalTokens: 2400,
    inputTokens: 2000,
    outputTokens: 400,
    costPerRequest: 2500,
  };
  return {
    summary: summary as Summary | undefined,
    points: [] as { datetime: string; value: number }[],
    models: [] as Entry[] | undefined,
    features: [] as Entry[] | undefined,
    projects: [] as Entry[] | undefined,
    users: [] as Entry[] | undefined,
    summaryError: null as unknown,
    seriesError: null as unknown,
    modelsError: null as unknown,
    featuresError: null as unknown,
    projectsError: null as unknown,
    usersError: null as unknown,
    isLoading: false,
    coverageStart: null as string | null,
    historyPartial: false,
    isFetching: false,
    refetch: (): void => undefined,
    calls: [] as unknown[][],
  };
});

const timeseries = vi.hoisted(() => ({
  points: undefined as { datetime: string; value: number }[] | undefined,
  series: undefined as
    | {
        key: string;
        label: string;
        points: { datetime: string; value: number }[];
        total: number | null;
      }[]
    | undefined,
  effectiveGranularity: 'day',
  isLoading: false,
  error: null as unknown,
  isFetching: false,
  historyPartial: false,
  coverageStart: null as string | null,
  refetch: (): void => undefined,
  calls: [] as unknown[][],
}));

vi.mock('@/lib/hooks/use-usage-analytics', () => ({
  useUsageAnalytics: (...args: unknown[]) => {
    usage.calls.push(args);
    return usage;
  },
  useUsageTimeseries: (...args: unknown[]) => {
    timeseries.calls.push(args);
    return timeseries;
  },
}));
// The tiles are the subject, so money renders as a fixed shape and the compact
// token notation reads the same way the org section's test writes it.
vi.mock('@/components/usage/usage-format', () => ({
  formatUsageCost: (value: number) => `$${value / 1e6}`,
  formatUsageCostPrecise: (value: number) => `$${value / 1e6}`,
  humanizeDimension: (value: string) => value,
}));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: (value: number, _locale: string, options?: Intl.NumberFormatOptions) =>
    options?.notation === 'compact' ? `compact:${value}` : String(value),
  formatPrefixedMoney: (value: number) => `$${value}`,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/usage/compute-charges-section', () => ({
  ComputeChargesSection: 'ComputeChargesSection',
}));
vi.mock('@/components/usage/usage-bar-chart', () => ({ UsageBarChart: 'UsageBarChart' }));
vi.mock('@/components/usage/usage-breakdown-list', () => ({
  UsageBreakdownList: 'UsageBreakdownList',
}));
vi.mock('@/components/usage/usage-filters-bar', () => ({ UsageFiltersBar: 'UsageFiltersBar' }));
vi.mock('@/components/usage/usage-filter-sheet', () => ({ UsageFilterSheet: 'UsageFilterSheet' }));
vi.mock('@/components/usage/usage-report-controls.tsx', () => ({
  UsageReportControls: 'UsageReportControls',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('react-native', () => ({ View: 'View' }));

const DETAIL = i18n.t('codeReviewer.reviewDetail.tokensInOut', {
  input: 'compact:2000',
  output: 'compact:400',
});

afterEach(() => {
  usage.historyPartial = false;
  usage.coverageStart = null;
  usage.summary = {
    costMicrodollars: 5_000_000,
    requestCount: 12,
    totalTokens: 2400,
    inputTokens: 2000,
    outputTokens: 400,
    costPerRequest: 2500,
  };
  usage.models = [];
  usage.features = [];
  usage.projects = [];
  usage.users = [];
  usage.summaryError = null;
  usage.seriesError = null;
  usage.modelsError = null;
  usage.featuresError = null;
  usage.projectsError = null;
  usage.usersError = null;
  usage.isLoading = false;
  usage.isFetching = false;
  usage.refetch = () => undefined;
  usage.points = [];
  timeseries.points = undefined;
  timeseries.series = undefined;
  timeseries.isLoading = false;
  timeseries.error = null;
  timeseries.isFetching = false;
  timeseries.refetch = () => undefined;
  timeseries.calls = [];
});

describe('Usage totals grid accessibility', () => {
  it('speaks each tile once, caption then value then its own detail', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    // `Card` spreads onto a `View`, so a tile that is its own element is the
    // accessible `View`; render order is grid order (row-major).
    const tiles = renderer.root
      .findAllByType('View')
      .filter(node => node.props.accessible === true);
    const labels = tiles.map(tile => tile.props.accessibilityLabel);

    expect(tiles).toHaveLength(4);
    expect(labels).toEqual([
      'Cost, \u2066$5\u2069',
      'Requests, 12',
      `Tokens, compact:2400, ${DETAIL}`,
      'Avg cost / req, \u2066$0.0025\u2069',
    ]);
    // The input/output detail belongs to the tokens tile, never to the average
    // cost tile that follows it on the second row.
    expect(labels[2]).toContain(DETAIL);
    expect(labels[3]).not.toContain(DETAIL);
    unmount();
  });

  it('leaves no painted line of a tile in either accessibility tree', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const tiles = renderer.root
      .findAllByType('View')
      .filter(node => node.props.accessible === true);
    // The tokens tile paints three lines: value, caption and the detail.
    expect(tiles[2]?.findAllByType('Text')).toHaveLength(3);
    for (const tile of tiles) {
      const lines = tile.findAllByType('Text');
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.props.accessible).toBe(false);
        expect(line.props.importantForAccessibility).toBe('no');
      }
    }
    unmount();
  });

  it('says where the available history starts when the totals are partial', async () => {
    usage.historyPartial = true;
    usage.coverageStart = '2026-11-10T14:00:00.000Z';
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const text = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).toContain(i18n.t('usage.historyPartialNotice', { date: 'date:2026-11-10' }));
    unmount();
  });

  it('says history is not available yet when nothing is built', async () => {
    usage.historyPartial = true;
    usage.coverageStart = null;
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const text = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).toContain(i18n.t('usage.historyNotBuiltNotice'));
    unmount();
  });

  it('shows no notice when the totals are complete', async () => {
    usage.historyPartial = false;
    usage.coverageStart = '2026-11-10T14:00:00.000Z';
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const text = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).not.toContain(i18n.t('usage.historyPartialNotice', { date: 'date:2026-11-10' }));
    unmount();
  });
});

describe('UsageContent dimension filters', () => {
  it('opens the filter sheet and forwards added filters to the hook', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const initialBar = renderer.root.findByType('UsageFiltersBar');
    act(() => {
      (initialBar.props.onOpenSheet as () => void)();
    });
    expect(renderer.root.findByType('UsageFilterSheet').props.visible).toBe(true);

    const sheet = renderer.root.findByType('UsageFilterSheet');
    act(() => {
      (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
        'model',
        'include',
        'acme/model'
      );
    });

    const forwarded = usage.calls.at(-1)?.[3] as { models: string[] } | undefined;
    expect(forwarded?.models).toEqual(['acme/model']);

    const filteredBar = renderer.root.findByType('UsageFiltersBar');
    const filters = filteredBar.props.filters as {
      models: string[];
      excludedModels: string[];
    };
    act(() => {
      (
        filteredBar.props.onRemoveFilter as (filter: {
          dimension: string;
          direction: string;
          value: string;
        }) => void
      )({ dimension: 'model', direction: 'include', value: 'acme/model' });
    });
    expect(filters.models).toEqual(['acme/model']);
    expect(usage.calls.at(-1)?.[3]).toEqual({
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
    });
    unmount();
  });

  it('drops user filters when the scope changes or is no longer org-wide', async () => {
    usage.calls = [];
    const orgWide = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: true,
    };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: orgWide })
    );
    // Keep the provider at the root so updating the scope preserves the
    // component's filter state instead of remounting it.
    const updateScope = (scope: Parameters<typeof UsageContent>[0]['scope']) => {
      act(() => {
        renderer.update(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(UsageContent, { scope })
          )
        );
      });
    };
    const addFilters = () => {
      const sheet = renderer.root.findByType('UsageFilterSheet');
      act(() => {
        (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
          'user',
          'include',
          'user-1'
        );
        (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
          'model',
          'include',
          'acme/model'
        );
      });
    };
    const forwarded = () =>
      usage.calls.at(-1)?.[3] as { models: string[]; userIds: string[] } | undefined;
    addFilters();
    expect(forwarded()?.userIds).toEqual(['user-1']);

    updateScope({ kind: 'organization', organizationId: 'org-2', orgWide: true });
    expect(forwarded()?.userIds).toEqual([]);
    expect(forwarded()?.models).toEqual(['acme/model']);

    addFilters();
    expect(forwarded()?.userIds).toEqual(['user-1']);

    updateScope({ kind: 'organization', organizationId: 'org-2', orgWide: false });
    expect(forwarded()?.userIds).toEqual([]);
    expect(forwarded()?.models).toEqual(['acme/model']);
    unmount();
  });

  it('drops user filters for all organizations because it is not a single-org view', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: {
          kind: 'all-organizations',
          organizationIds: ['org-1', 'org-child-1'],
        },
      })
    );
    const sheet = renderer.root.findByType('UsageFilterSheet');
    act(() => {
      (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
        'user',
        'include',
        'user-1'
      );
    });
    expect((usage.calls.at(-1)?.[3] as { userIds: string[] } | undefined)?.userIds).toEqual([]);
    const bar = renderer.root.findByType('UsageFiltersBar');
    expect((bar.props.filters as { userIds: string[] }).userIds).toEqual([]);
    unmount();
  });

  it('offers clear all on an empty filtered result and clears the filters', async () => {
    usage.calls = [];
    const originalSummary = usage.summary;
    if (originalSummary !== undefined) {
      usage.summary = { ...originalSummary, requestCount: 0 };
    }
    try {
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, { scope: { kind: 'personal' } })
      );
      const sheet = renderer.root.findByType('UsageFilterSheet');
      act(() => {
        (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
          'feature',
          'exclude',
          'slack'
        );
      });

      const empty = renderer.root.findByType('EmptyState');
      const action = empty.props.action as { props: { onPress: () => void } } | undefined;
      expect(action).toBeDefined();
      act(() => {
        action?.props.onPress();
      });

      expect(renderer.root.findByType('EmptyState').props.action).toBeUndefined();
      const lastFilters = usage.calls.at(-1)?.[3] as { excludedFeatures: string[] };
      expect(lastFilters.excludedFeatures).toEqual([]);
      unmount();
    } finally {
      usage.summary = originalSummary;
    }
  });
});

describe('UsageContent breakdown sections', () => {
  const ROUTER_ID = '00000000-0000-4000-8000-000000000001';
  const BENCHMARK_PROJECT = `Auto-routing benchmarks / org/my-pool/${ROUTER_ID}`;

  it('renders Top projects for every scope and labels unattributed and benchmark rows', async () => {
    const unattributed = { key: '', label: '', value: 2_000_000, percentage: 50 };
    const handbook = { key: 'handbook', label: 'handbook', value: 1_000_000, percentage: 25 };
    const benchmark = {
      key: BENCHMARK_PROJECT,
      label: BENCHMARK_PROJECT,
      value: 1_000_000,
      percentage: 25,
    };
    usage.projects = [unattributed, handbook, benchmark];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const lists = renderer.root.findAll(node => Object.is(node.type, 'UsageBreakdownList'));
    expect(lists.map(list => list.props.title)).toEqual([
      i18n.t('usage.topModels'),
      i18n.t('usage.topFeatures'),
      i18n.t('usage.topProjects'),
    ]);
    const projects = lists[2];
    expect(projects?.props.entries).toBe(usage.projects);
    const labelFor = projects?.props.labelFor as ((entry: unknown) => string) | undefined;
    expect(labelFor?.(unattributed)).toBe(i18n.t('usage.unattributed'));
    expect(labelFor?.(handbook)).toBe('handbook');
    expect(labelFor?.(benchmark)).toBe('my-pool (benchmark pool)');
    unmount();
  });

  it('shows Top users only for a single org-wide organization scope', async () => {
    usage.users = [{ key: 'user-1', label: 'Ada Lovelace', value: 4_000_000, percentage: 100 }];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );

    const lists = renderer.root.findAll(node => Object.is(node.type, 'UsageBreakdownList'));
    expect(lists.map(list => list.props.title)).toEqual([
      i18n.t('usage.topModels'),
      i18n.t('usage.topFeatures'),
      i18n.t('usage.topProjects'),
      i18n.t('usage.topUsers'),
    ]);
    expect(lists[3]?.props.entries).toBe(usage.users);
    unmount();

    for (const scope of [
      { kind: 'personal' as const },
      { kind: 'organization' as const, organizationId: 'org-1', orgWide: false },
      { kind: 'all-organizations' as const, organizationIds: ['org-1', 'org-child-1'] },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each scope renders once to check the users section gate
      const other = await renderWithProviders(createElement(UsageContent, { scope }));
      const titles = other.renderer.root
        .findAll(node => Object.is(node.type, 'UsageBreakdownList'))
        .map(list => list.props.title);
      expect(titles).toContain(i18n.t('usage.topProjects'));
      expect(titles).not.toContain(i18n.t('usage.topUsers'));
      other.unmount();
    }
  });

  it('keeps each section independent across populated, empty, error and loading states', async () => {
    const error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };
    const refetch = vi.fn<() => void>();
    usage.models = undefined;
    usage.modelsError = error;
    usage.features = [];
    usage.featuresError = null;
    usage.projects = [{ key: 'handbook', label: 'handbook', value: 1_000_000, percentage: 100 }];
    usage.projectsError = null;
    usage.isLoading = false;
    usage.refetch = refetch;

    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const lists = renderer.root.findAll(node => Object.is(node.type, 'UsageBreakdownList'));
    expect(lists[0]?.props.error).toBe(error);
    expect(lists[0]?.props.entries).toEqual([]);
    expect(lists[1]?.props.error).toBeNull();
    expect(lists[1]?.props.entries).toEqual([]);
    expect(lists[2]?.props.error).toBeNull();
    expect(lists[2]?.props.entries).toBe(usage.projects);
    for (const list of lists) {
      expect(list.props.loading).toBe(false);
      expect(list.props.emptyTitle).toBe(i18n.t('usage.emptyTitle'));
    }
    const firstList = lists[0];
    if (!firstList) {
      throw new Error('expected the models breakdown list');
    }
    act(() => {
      (firstList.props.onRetry as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    unmount();

    usage.models = undefined;
    usage.modelsError = null;
    usage.features = undefined;
    usage.projects = undefined;
    usage.isLoading = true;
    const pending = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const pendingLists = pending.renderer.root.findAll(node =>
      Object.is(node.type, 'UsageBreakdownList')
    );
    expect(pendingLists).toHaveLength(3);
    for (const list of pendingLists) {
      expect(list.props.loading).toBe(true);
    }
    pending.unmount();
  });

  it('keeps breakdown sections visible when the summary widget fails', async () => {
    usage.summary = undefined;
    usage.summaryError = { data: { code: 'FORBIDDEN', message: 'denied' } };
    usage.models = [{ key: 'acme/model', label: 'acme/model', value: 2_000_000, percentage: 100 }];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const lists = renderer.root.findAll(node => Object.is(node.type, 'UsageBreakdownList'));
    expect(lists.map(list => list.props.title)).toEqual([
      i18n.t('usage.topModels'),
      i18n.t('usage.topFeatures'),
      i18n.t('usage.topProjects'),
    ]);
    expect(lists[0]?.props.entries).toBe(usage.models);
    unmount();
  });
});

describe('UsageContent detailed breakdown entry', () => {
  it('hands off the selected range and active dimension filters', async () => {
    usage.calls = [];
    const onOpenBreakdown = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' }, onOpenBreakdown })
    );
    const rangePicker = renderer.root.find(
      node =>
        Object.is(node.type, 'SegmentedControl') &&
        node.props.accessibilityLabel === i18n.t('usage.rangePicker')
    );
    act(() => {
      (rangePicker.props.onChange as (value: string) => void)('7d');
    });
    const sheet = renderer.root.findByType('UsageFilterSheet');
    act(() => {
      (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
        'model',
        'include',
        'acme/model'
      );
    });
    const entry = renderer.root.findByType('ConfigureRow');
    expect(entry.props.title).toBe(i18n.t('usage.breakdown.title'));
    act(() => {
      (entry.props.onPress as () => void)();
    });
    expect(onOpenBreakdown).toHaveBeenCalledWith({
      range: '7d',
      filters: expect.objectContaining({ models: ['acme/model'] }),
    });
    unmount();
  });
});

describe('UsageContent report controls', () => {
  it('offers the full controls and routes custom trends through the timeseries query', async () => {
    usage.points = [{ datetime: '2026-12-17', value: 5 }];
    timeseries.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    let controls = renderer.root.findByType('UsageReportControls');
    expect(controls.props.granularityOptions).toEqual(['day', 'week', 'month']);
    expect(controls.props.canGroupByUser).toBe(false);
    expect(renderer.root.findByType('UsageBarChart').props.points).toEqual(usage.points);

    act(() => {
      (controls.props.onMetricChange as (metric: string) => void)('inputTokens');
    });
    expect(usage.calls.at(-1)?.[2]).toBe('inputTokens');
    expect(timeseries.calls.at(-1)?.slice(2, 5)).toEqual(['inputTokens', 'day', 'none']);
    expect(timeseries.calls.at(-1)?.[6]).toBe(true);

    timeseries.points = [{ datetime: '2026-12-18', value: 9 }];
    act(() => {
      controls = renderer.root.findByType('UsageReportControls');
      (controls.props.onGranularityChange as (granularity: string) => void)('week');
    });
    expect(timeseries.calls.at(-1)?.slice(2, 5)).toEqual(['inputTokens', 'week', 'none']);

    timeseries.series = [
      {
        key: 'acme/model',
        label: 'acme/model',
        total: 9,
        points: [{ datetime: '2026-12-18', value: 9 }],
      },
    ];
    act(() => {
      controls = renderer.root.findByType('UsageReportControls');
      (controls.props.onSplitByChange as (splitBy: string) => void)('model');
    });
    expect(timeseries.calls.at(-1)?.slice(2, 5)).toEqual(['inputTokens', 'week', 'model']);
    expect(renderer.root.findByType('UsageBarChart').props.series).toEqual(timeseries.series);
    unmount();
  });

  it('keeps the split chart visible for non-additive metrics whose series total is null', async () => {
    usage.points = [{ datetime: '2026-12-17', value: 5 }];
    timeseries.series = [
      {
        key: 'acme/model',
        label: 'acme/model',
        total: null,
        points: [{ datetime: '2026-12-18', value: 0.25 }],
      },
    ];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    act(() => {
      const controls = renderer.root.findByType('UsageReportControls');
      (controls.props.onMetricChange as (metric: string) => void)('errorRate');
      (controls.props.onSplitByChange as (splitBy: string) => void)('model');
    });
    expect(renderer.root.findByType('UsageBarChart').props.series).toEqual(timeseries.series);
    unmount();
  });

  it('clamps an unsupported granularity to day when the range changes', async () => {
    usage.points = [{ datetime: '2026-12-17', value: 5 }];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const rangePicker = () =>
      renderer.root.find(
        node =>
          Object.is(node.type, 'SegmentedControl') &&
          node.props.accessibilityLabel === i18n.t('usage.rangePicker')
      );

    act(() => {
      (
        renderer.root.findByType('UsageReportControls').props.onGranularityChange as (
          granularity: string
        ) => void
      )('week');
    });
    expect(renderer.root.findByType('UsageReportControls').props.granularity).toBe('week');

    act(() => {
      (rangePicker().props.onChange as (range: string) => void)('7d');
    });
    let controls = renderer.root.findByType('UsageReportControls');
    expect(controls.props.granularityOptions).toEqual(['hour', 'day']);
    expect(controls.props.granularity).toBe('day');

    act(() => {
      (controls.props.onGranularityChange as (granularity: string) => void)('hour');
    });
    expect(renderer.root.findByType('UsageReportControls').props.granularity).toBe('hour');

    act(() => {
      (rangePicker().props.onChange as (range: string) => void)('30d');
    });
    controls = renderer.root.findByType('UsageReportControls');
    expect(controls.props.granularityOptions).toEqual(['day', 'week', 'month']);
    expect(controls.props.granularity).toBe('day');
    unmount();
  });

  it('offers user grouping only org-wide and resets it when leaving that scope', async () => {
    usage.points = [{ datetime: '2026-12-17', value: 5 }];
    const orgWide = { kind: 'organization' as const, organizationId: 'org-1', orgWide: true };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: orgWide })
    );

    let controls = renderer.root.findByType('UsageReportControls');
    expect(controls.props.canGroupByUser).toBe(true);
    act(() => {
      (controls.props.onSplitByChange as (splitBy: string) => void)('user');
    });
    expect(renderer.root.findByType('UsageReportControls').props.splitBy).toBe('user');
    expect(timeseries.calls.at(-1)?.[4]).toBe('user');

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(UsageContent, { scope: { kind: 'personal' } })
        )
      );
    });
    controls = renderer.root.findByType('UsageReportControls');
    expect(controls.props.canGroupByUser).toBe(false);
    expect(controls.props.splitBy).toBe('none');
    expect(timeseries.calls.at(-1)?.[4]).toBe('none');
    unmount();
  });
});

describe('UsageContent view switcher', () => {
  it('shows the select-one-organization notice instead of compute charges for all organizations', async () => {
    usage.calls = [];
    const ui = await renderWithProviders(
      createElement(UsageContent, {
        scope: {
          kind: 'all-organizations',
          organizationIds: ['org-1', 'org-child-1'],
        },
      })
    );
    const viewTabs = ui.renderer.root.find(
      node =>
        Object.is(node.type, 'SegmentedControl') &&
        node.props.accessibilityLabel === i18n.t('usage.viewPicker')
    );
    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('compute');
    });

    expect(
      ui.renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(0);
    const texts = ui.renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('usage.compute.selectOneOrg'));
    ui.unmount();
  });

  it('mounts compute charges only after its tab is chosen', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    expect(
      renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(0);
    expect(usage.calls.at(-1)?.[4]).toBe(true);

    const viewTabs = renderer.root.find(
      node =>
        Object.is(node.type, 'SegmentedControl') &&
        node.props.accessibilityLabel === i18n.t('usage.viewPicker')
    );
    expect(viewTabs.props.semantics).toBe('tabs');

    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('compute');
    });

    expect(
      renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(1);
    expect(usage.calls.at(-1)?.[4]).toBe(false);

    const rangePicker = renderer.root.find(
      node =>
        Object.is(node.type, 'SegmentedControl') &&
        node.props.accessibilityLabel === i18n.t('usage.rangePicker')
    );
    act(() => {
      (rangePicker.props.onChange as (value: string) => void)('30d');
    });
    expect(usage.calls.at(-1)?.[1]).toBe('30d');
    expect(usage.calls.at(-1)?.[4]).toBe(false);

    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('usage');
    });
    expect(usage.calls.at(-1)?.[4]).toBe(true);
    unmount();
  });
});
