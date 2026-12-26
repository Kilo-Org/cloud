/* eslint-disable max-lines -- the totals grid, trend controls, filters and view switcher contracts share one mounted suite */
// Each tile of the totals grid is one accessibility element, announced in the
// order the tile reads (caption, value, then its own detail).

import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithProviders } from '@/test/render-with-providers';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';

import { UsageContent } from './usage-content';

const usage = vi.hoisted(() => ({
  summary: {
    costMicrodollars: 5_000_000,
    requestCount: 12,
    totalTokens: 2400,
    inputTokens: 2000,
    outputTokens: 400,
    costPerRequest: 2500,
  },
  trend: {
    chartData: [{ datetime: '2026-12-12', value: 5_000_000 }] as {
      datetime: string;
      [key: string]: number | string | null;
    }[],
    seriesKeys: ['value'] as string[],
    otherCount: 0,
  },
  timeseries: {
    effectiveGranularity: 'day',
    timeseries: [{ datetime: '2026-12-12', value: 5_000_000 }],
  },
  points: [{ datetime: '2026-12-12', value: 5_000_000 }],
  window: { startDate: '2026-11-13T00:00:00.000Z', endDate: '2026-12-12T23:59:59.999Z' },
  coverage: undefined as unknown,
  models: [],
  features: [],
  summaryError: null,
  seriesError: null as unknown,
  breakdownError: null,
  coverageStart: null as string | null,
  historyPartial: false,
  isFetching: false,
  refetch: () => undefined,
  calls: [] as unknown[][],
}));

vi.mock('@/lib/hooks/use-usage-analytics', () => ({
  useUsageAnalytics: (...args: unknown[]) => {
    usage.calls.push(args);
    return usage;
  },
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: () => ({
    data: { members: [{ id: 'user-1', email: 'ada@example.com', status: 'active' }] },
  }),
}));
// The tiles and labels are the subject, so formatters render fixed shapes.
vi.mock('@/components/usage/usage-format', () => {
  const metricValues = [
    'cost',
    'requests',
    'tokens',
    'inputTokens',
    'outputTokens',
    'errorRate',
    'avgLatencyMs',
    'avgGenerationTimeMs',
    'costPerRequest',
    'tokensPerRequest',
    'cacheHitRatio',
    'outputInputRatio',
  ];
  return {
    formatUsageCost: (value: number) => `$${value / 1e6}`,
    formatUsageCostPrecise: (value: number) => `$${value / 1e6}`,
    formatUsageMetric: (metric: string, value: number) => `${metric}:${value}`,
    humanizeDimension: (value: string) => value,
    USAGE_METRIC_OPTIONS: metricValues.map(value => ({ value })),
    usageMetricLabelKey: (metric: string, costSource: string) => {
      if (costSource === 'market' && metric === 'cost') {
        return 'usage.trend.metrics.marketCost';
      }
      if (costSource === 'market' && metric === 'costPerRequest') {
        return 'usage.trend.metrics.marketCostPerRequest';
      }
      if (metric === 'cost') {
        return 'common.cost';
      }
      if (metric === 'costPerRequest') {
        return 'usage.trend.metrics.costPerRequest';
      }
      return 'common.cost';
    },
  };
});
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: (value: number, _locale: string, options?: Intl.NumberFormatOptions) =>
    options?.notation === 'compact' ? `compact:${value}` : String(value),
  formatPrefixedMoney: (value: number) => `$${value}`,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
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
vi.mock('react-native', () => ({ View: 'View' }));

const DETAIL = i18n.t('codeReviewer.reviewDetail.tokensInOut', {
  input: 'compact:2000',
  output: 'compact:400',
});

afterEach(() => {
  usage.historyPartial = false;
  usage.coverageStart = null;
  usage.seriesError = null;
  usage.trend = {
    chartData: [{ datetime: '2026-12-12', value: 5_000_000 }],
    seriesKeys: ['value'],
    otherCount: 0,
  };
});

function byType(renderer: ReactTestRenderer, type: string): ReactTestInstance[] {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function findConfigureRow(renderer: ReactTestRenderer, testID: string): ReactTestInstance {
  return renderer.root.find(
    node => Object.is(node.type, 'ConfigureRow') && node.props.testID === testID
  );
}

function openChoice(renderer: ReactTestRenderer, rowTestID: string, optionTestID: string) {
  const row = findConfigureRow(renderer, rowTestID);
  act(() => {
    (row.props.onPress as () => void)();
  });
  const option = renderer.root.find(
    node => Object.is(node.type, 'ChoiceRow') && node.props.testID === optionTestID
  );
  act(() => {
    (option.props.onPress as () => void)();
  });
}

function segmentedByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.find(
    node => Object.is(node.type, 'SegmentedControl') && node.props.accessibilityLabel === label
  );
}

describe('Usage totals grid accessibility', () => {
  it('speaks each tile once, caption then value then its own detail', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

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
    expect(labels[2]).toContain(DETAIL);
    expect(labels[3]).not.toContain(DETAIL);
    unmount();
  });

  it('updates the cost tile labels for the market estimate basis', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const costSourcePicker = segmentedByLabel(renderer, i18n.t('usage.costSourcePicker'));
    act(() => {
      (costSourcePicker.props.onChange as (value: string) => void)('market');
    });
    const tiles = renderer.root
      .findAllByType('View')
      .filter(node => node.props.accessible === true);
    expect(tiles[0]?.props.accessibilityLabel).toContain(i18n.t('usage.trend.metrics.marketCost'));
    expect(tiles[3]?.props.accessibilityLabel).toContain(
      i18n.t('usage.trend.metrics.marketCostPerRequest')
    );
    unmount();
  });

  it('leaves no painted line of a tile in either accessibility tree', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const tiles = renderer.root
      .findAllByType('View')
      .filter(node => node.props.accessible === true);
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

describe('UsageContent trend controls', () => {
  it('uses a period picker that resets granularity to the period default', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    expect(usage.calls.at(-1)?.[1]).toBe('30d');
    expect(usage.calls.at(-1)?.[5]).toBe('day');
    const granularity = segmentedByLabel(renderer, i18n.t('usage.granularityPicker'));
    expect(granularity.props.value).toBe('day');
    expect((granularity.props.options as { value: string }[]).map(o => o.value)).toEqual([
      'day',
      'week',
      'month',
    ]);

    openChoice(renderer, 'usage-period-picker', 'usage-period-option-today');
    expect(usage.calls.at(-1)?.[1]).toBe('today');
    expect(usage.calls.at(-1)?.[5]).toBe('hour');
    const hourly = segmentedByLabel(renderer, i18n.t('usage.granularityPicker'));
    expect((hourly.props.options as { value: string }[]).map(o => o.value)).toEqual([
      'hour',
      'day',
    ]);

    openChoice(renderer, 'usage-period-picker', 'usage-period-option-1y');
    expect(usage.calls.at(-1)?.[1]).toBe('1y');
    expect(usage.calls.at(-1)?.[5]).toBe('month');
    unmount();
  });

  it('passes cost basis, metric and granularity to the hook and relabels market costs', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const costSource = segmentedByLabel(renderer, i18n.t('usage.costSourcePicker'));
    act(() => {
      (costSource.props.onChange as (value: string) => void)('market');
    });
    expect(usage.calls.at(-1)?.[6]).toBe('market');
    expect(findConfigureRow(renderer, 'usage-metric-picker').props.subtitle).toBe(
      i18n.t('usage.trend.metrics.marketCost')
    );

    openChoice(renderer, 'usage-metric-picker', 'usage-metric-option-costPerRequest');
    expect(usage.calls.at(-1)?.[2]).toBe('costPerRequest');
    expect(findConfigureRow(renderer, 'usage-metric-picker').props.subtitle).toBe(
      i18n.t('usage.trend.metrics.marketCostPerRequest')
    );

    const granularity = segmentedByLabel(renderer, i18n.t('usage.granularityPicker'));
    act(() => {
      (granularity.props.onChange as (value: string) => void)('week');
    });
    expect(usage.calls.at(-1)?.[5]).toBe('week');
    unmount();
  });

  it('groups by every supported dimension and resets user grouping off org-wide scope', async () => {
    usage.calls = [];
    const orgWide = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: true,
    };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: orgWide })
    );

    openChoice(renderer, 'usage-group-picker', 'usage-group-option-user');
    expect(usage.calls.at(-1)?.[7]).toBe('user');

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(UsageContent, {
            scope: { kind: 'organization', organizationId: 'org-1', orgWide: false },
          })
        )
      );
    });
    expect(usage.calls.at(-1)?.[7]).toBe('none');
    expect(findConfigureRow(renderer, 'usage-group-picker').props.subtitle).toBe(
      i18n.t('usage.breakdown.columnDate')
    );
    unmount();
  });

  it('omits the organization user option outside an org-wide scope', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const groupRow = findConfigureRow(renderer, 'usage-group-picker');
    act(() => {
      (groupRow.props.onPress as () => void)();
    });
    const options = byType(renderer, 'ChoiceRow').map(node => node.props.testID);
    expect(options).toContain('usage-group-option-inferenceProvider');
    expect(options).not.toContain('usage-group-option-user');
    unmount();
  });

  it('renders the trend error and retries the selected reads', async () => {
    usage.seriesError = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' } };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const error = renderer.root.findByType('QueryError');
    expect(error.props.onRetry).toBeTypeOf('function');
    expect(byType(renderer, 'UsageBarChart')).toHaveLength(0);
    unmount();
  });

  it('passes the grouped trend series to the bar chart', async () => {
    usage.trend = {
      chartData: [
        { datetime: '2026-12-12', 'code-review': 2, slack: 1 },
        { datetime: '2026-12-13', 'code-review': 3, slack: 0 },
      ],
      seriesKeys: ['code-review', 'slack'],
      otherCount: 0,
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );
    openChoice(renderer, 'usage-group-picker', 'usage-group-option-feature');
    const chart = renderer.root.findByType('UsageBarChart');
    const series = chart.props.series as { key: string; label: string; values: number[] }[];
    expect(series.map(item => item.key)).toEqual(['code-review', 'slack']);
    expect(series[0]?.values).toEqual([2, 3]);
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

  it('offers clear all on an empty filtered result and clears the filters', async () => {
    usage.calls = [];
    const originalSummary = usage.summary;
    usage.summary = { ...originalSummary, requestCount: 0 };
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

describe('UsageContent detailed breakdown entry', () => {
  it('hands off the selected range and active dimension filters', async () => {
    usage.calls = [];
    const onOpenBreakdown = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' }, onOpenBreakdown })
    );
    openChoice(renderer, 'usage-period-picker', 'usage-period-option-7d');
    const sheet = renderer.root.findByType('UsageFilterSheet');
    act(() => {
      (sheet.props.onAddFilter as (dimension: string, direction: string, value: string) => void)(
        'model',
        'include',
        'acme/model'
      );
    });
    const breakdownEntry = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.title === i18n.t('usage.breakdown.title'));
    expect(breakdownEntry).toBeDefined();
    act(() => {
      (breakdownEntry?.props.onPress as (() => void) | undefined)?.();
    });
    expect(onOpenBreakdown).toHaveBeenCalledWith({
      range: '7d',
      filters: expect.objectContaining({ models: ['acme/model'] }),
    });
    unmount();
  });
});

describe('UsageContent view switcher', () => {
  it('mounts compute charges only after its tab is chosen', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    expect(
      renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(0);
    expect(usage.calls.at(-1)?.[4]).toBe(true);

    const viewTabs = segmentedByLabel(renderer, i18n.t('usage.viewPicker'));
    expect(viewTabs.props.semantics).toBe('tabs');

    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('compute');
    });

    expect(
      renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(1);
    expect(usage.calls.at(-1)?.[4]).toBe(false);

    openChoice(renderer, 'usage-period-picker', 'usage-period-option-30d');
    expect(usage.calls.at(-1)?.[1]).toBe('30d');
    expect(usage.calls.at(-1)?.[4]).toBe(false);

    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('usage');
    });
    expect(usage.calls.at(-1)?.[4]).toBe(true);
    unmount();
  });
});
