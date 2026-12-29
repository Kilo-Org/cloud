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
    distinctUsers: number;
    distinctBots: number;
  };
  const summary: Summary = {
    costMicrodollars: 5_000_000,
    requestCount: 12,
    totalTokens: 2400,
    inputTokens: 2000,
    outputTokens: 400,
    costPerRequest: 2500,
    distinctUsers: 7,
    distinctBots: 0,
  };
  return {
    summary: summary as Summary | undefined,
    points: [],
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

const trend = vi.hoisted(() => ({
  data: undefined as
    | {
        effectiveGranularity: 'hour' | 'day' | 'week' | 'month';
        timeseries: { datetime: string; value: number; label?: string }[];
      }
    | undefined,
  window: { startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-30T23:59:59.999Z' },
  coverage: undefined as unknown,
  error: null as unknown,
  isLoading: false,
  isFetching: false,
  refetch: (): void => undefined,
  calls: [] as unknown[][],
}));

const orgMembers = vi.hoisted(() => ({
  data: undefined as
    | {
        members: {
          id: string;
          email: string | null;
          name: string | null;
          status: string | null;
        }[];
      }
    | undefined,
  calls: [] as (string | null)[],
}));

vi.mock('@/lib/hooks/use-usage-analytics', () => ({
  useUsageAnalytics: (...args: unknown[]) => {
    usage.calls.push(args);
    return usage;
  },
  useUsageTimeseries: (...args: unknown[]) => {
    trend.calls.push(args);
    return trend;
  },
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: (organizationId: string | null) => {
    orgMembers.calls.push(organizationId);
    return { data: orgMembers.data, isPending: false };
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
vi.mock('@/components/usage/usage-option-picker', () => ({
  UsageOptionPicker: 'UsageOptionPicker',
}));
vi.mock('@/components/usage/usage-trend-chart', () => ({ UsageTrendChart: 'UsageTrendChart' }));
vi.mock('@/components/usage/usage-breakdown-list', () => ({
  UsageBreakdownList: 'UsageBreakdownList',
}));
vi.mock('@/components/usage/usage-filters-bar', () => ({ UsageFiltersBar: 'UsageFiltersBar' }));
vi.mock('@/components/usage/usage-filter-sheet', () => ({ UsageFilterSheet: 'UsageFilterSheet' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('react-native', () => ({ ScrollView: 'ScrollView', View: 'View' }));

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
    distinctUsers: 7,
    distinctBots: 0,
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
  trend.data = undefined;
  trend.coverage = undefined;
  trend.error = null;
  trend.isLoading = false;
  trend.isFetching = false;
  trend.refetch = () => undefined;
  trend.calls = [];
  orgMembers.data = undefined;
  orgMembers.calls = [];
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

const SUMMARY_BASE = {
  costMicrodollars: 5_000_000,
  requestCount: 12,
  totalTokens: 2400,
  inputTokens: 2000,
  outputTokens: 400,
  costPerRequest: 2500,
};

function accessibleTileLabels(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']
) {
  return renderer.root
    .findAll(node => Object.is(node.type, 'View') && node.props.accessible === true)
    .map(node => node.props.accessibilityLabel);
}

describe('UsageContent summary grid', () => {
  it('keeps four tiles for personal and org-self scopes', async () => {
    usage.summary = { ...SUMMARY_BASE, distinctUsers: 8, distinctBots: 2 };
    for (const scope of [
      { kind: 'personal' as const },
      { kind: 'organization' as const, organizationId: 'org-1', orgWide: false },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each scope mounts once to check the four-tile gate
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, { scope })
      );
      const labels = accessibleTileLabels(renderer);
      expect(labels).toHaveLength(4);
      expect(labels.join('|')).not.toContain('Active users');
      unmount();
    }
  });

  it('adds an accessible Active users tile for single org-wide and all-organizations scopes', async () => {
    usage.summary = { ...SUMMARY_BASE, distinctUsers: 7, distinctBots: 0 };
    for (const scope of [
      { kind: 'organization' as const, organizationId: 'org-1', orgWide: true },
      { kind: 'all-organizations' as const, organizationIds: ['org-1', 'org-child-1'] },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each scope mounts once to check the five-tile gate
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, { scope })
      );
      const tiles = renderer.root
        .findAllByType('View')
        .filter(node => node.props.accessible === true);
      expect(tiles.map(tile => tile.props.accessibilityLabel)).toEqual([
        'Cost, \u2066$5\u2069',
        'Requests, 12',
        `Tokens, compact:2400, ${DETAIL}`,
        'Avg cost / req, \u2066$0.0025\u2069',
        'Active users, 7',
      ]);
      const activeTile = tiles[4];
      expect(activeTile).toBeDefined();
      if (!activeTile) {
        throw new Error('expected the active tile');
      }
      expect(activeTile.findAllByType('Text')).toHaveLength(2);
      for (const line of activeTile.findAllByType('Text')) {
        expect(line.props.accessible).toBe(false);
        expect(line.props.importantForAccessibility).toBe('no');
      }
      // The detail row keeps its two-line floor even when the org has no bots.
      const floors = activeTile
        .findAllByType('View')
        .filter(node => node.props.className === 'min-h-8');
      expect(floors).toHaveLength(1);
      unmount();
    }
  });

  it('names mixed humans and bots separately and counts only bots as Active bots', async () => {
    const cases = [
      { distinctUsers: 16, distinctBots: 2, label: 'Active users, 14, + 2 bots' },
      { distinctUsers: 5, distinctBots: 1, label: 'Active users, 4, + 1 bot' },
      { distinctUsers: 2, distinctBots: 2, label: 'Active bots, 2' },
    ];
    for (const testCase of cases) {
      usage.summary = {
        ...SUMMARY_BASE,
        distinctUsers: testCase.distinctUsers,
        distinctBots: testCase.distinctBots,
      };
      // eslint-disable-next-line no-await-in-loop -- each case mounts once to check one active-user copy form
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, {
          scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
        })
      );
      const labels = accessibleTileLabels(renderer);
      expect(labels).toHaveLength(5);
      expect(labels[4]).toBe(testCase.label);
      unmount();
    }
  });

  it('renders matching four-card and five-card loading skeletons', async () => {
    usage.summary = undefined;
    const isCardTile = (node: { props: { className?: unknown } }) =>
      typeof node.props.className === 'string' &&
      node.props.className.includes('rounded-xl bg-secondary');

    const personal = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    expect(personal.renderer.root.findAll(isCardTile)).toHaveLength(5);
    expect(personal.renderer.root.findAllByType('Skeleton')).toHaveLength(10);
    personal.unmount();

    const orgWide = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );
    const orgCards = orgWide.renderer.root.findAll(isCardTile);
    expect(orgCards).toHaveLength(6);
    expect(orgWide.renderer.root.findAllByType('Skeleton')).toHaveLength(13);

    // Every summary placeholder bar takes the loaded line box (h-8 figure, h-4
    // caption), and the active-users card reserves its detail floor just like
    // the loaded tile does.
    const summaryCards = orgCards.filter(
      card =>
        !card.findAllByType('Skeleton').some(node => String(node.props.className).includes('h-44'))
    );
    expect(summaryCards).toHaveLength(5);
    const barClasses = summaryCards.flatMap(card =>
      card.findAllByType('Skeleton').map(node => String(node.props.className))
    );
    expect(barClasses).toHaveLength(12);
    for (const className of barClasses) {
      expect(className).toMatch(/\bh-(8|4)\b/);
    }
    for (const card of summaryCards) {
      const bars = card.findAllByType('Skeleton').map(node => String(node.props.className));
      expect(bars[0]).toContain('h-8');
      expect(bars[1]).toContain('h-4');
      for (const bar of bars.slice(2)) {
        expect(bar).toContain('h-4');
      }
    }
    const detailFloors = summaryCards.map(
      card => card.findAllByType('View').filter(node => node.props.className === 'min-h-8').length
    );
    expect(detailFloors).toEqual([0, 0, 1, 0, 1]);
    orgWide.unmount();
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
    const periodPicker = renderer.root.find(
      node =>
        Object.is(node.type, 'UsageOptionPicker') && node.props.testID === 'usage-period-picker'
    );
    act(() => {
      (periodPicker.props.onChange as (value: string) => void)('7d');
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

    const periodPicker = renderer.root.find(
      node =>
        Object.is(node.type, 'UsageOptionPicker') && node.props.testID === 'usage-period-picker'
    );
    act(() => {
      (periodPicker.props.onChange as (value: string) => void)('30d');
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

function findPicker(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer'],
  testID: string
) {
  return renderer.root.find(
    node => Object.is(node.type, 'UsageOptionPicker') && node.props.testID === testID
  );
}

function pickerValues(picker: { props: { options?: unknown } }): string[] {
  return (picker.props.options as { value: string }[]).map(option => option.value);
}

function trendArgs(): Record<string, unknown> {
  return trend.calls.at(-1)?.[0] as Record<string, unknown>;
}

describe('UsageContent trend controls', () => {
  it('keeps the picker chips on one horizontally scrolling row', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const controls = renderer.root.find(
      node => Object.is(node.type, 'ScrollView') && node.props.testID === 'usage-trend-controls'
    );
    expect(controls.props.horizontal).toBe(true);
    expect(controls.props.contentContainerClassName).toContain('gap-2');
    unmount();
  });

  it('offers all twelve metrics and resets granularity to each period default', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const metricPicker = findPicker(renderer, 'usage-metric-picker');
    expect(pickerValues(metricPicker)).toEqual([
      'cost',
      'requests',
      'tokens',
      'inputTokens',
      'outputTokens',
      'costPerRequest',
      'tokensPerRequest',
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'cacheHitRatio',
      'outputInputRatio',
    ]);
    expect(pickerValues(findPicker(renderer, 'usage-cost-basis-picker'))).toEqual([
      'cost',
      'market',
    ]);
    expect(findPicker(renderer, 'usage-granularity-picker').props.value).toBe('day');
    expect(pickerValues(findPicker(renderer, 'usage-granularity-picker'))).toEqual([
      'day',
      'week',
      'month',
    ]);

    act(() => {
      (findPicker(renderer, 'usage-period-picker').props.onChange as (value: string) => void)('7d');
    });
    expect(findPicker(renderer, 'usage-granularity-picker').props.value).toBe('hour');
    expect(pickerValues(findPicker(renderer, 'usage-granularity-picker'))).toEqual(['hour', 'day']);
    expect(trendArgs()).toMatchObject({ range: '7d', granularity: 'hour' });

    act(() => {
      (findPicker(renderer, 'usage-period-picker').props.onChange as (value: string) => void)('1y');
    });
    expect(findPicker(renderer, 'usage-granularity-picker').props.value).toBe('month');
    expect(pickerValues(findPicker(renderer, 'usage-granularity-picker'))).toEqual([
      'day',
      'week',
      'month',
    ]);
    expect(trendArgs()).toMatchObject({ range: '1y', granularity: 'month' });

    act(() => {
      (findPicker(renderer, 'usage-period-picker').props.onChange as (value: string) => void)(
        'yesterday'
      );
    });
    expect(findPicker(renderer, 'usage-granularity-picker').props.value).toBe('hour');
    expect(trendArgs()).toMatchObject({ range: 'yesterday', granularity: 'hour' });
    unmount();
  });

  it('forwards the market cost basis and labels cost metrics and summary tiles', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    act(() => {
      (findPicker(renderer, 'usage-cost-basis-picker').props.onChange as (value: string) => void)(
        'market'
      );
    });
    expect(usage.calls.at(-1)?.[5]).toBe('market');
    expect(trendArgs()).toMatchObject({ costSource: 'market' });
    const metricOptions = findPicker(renderer, 'usage-metric-picker').props.options as {
      value: string;
      label: string;
    }[];
    expect(metricOptions.find(option => option.value === 'cost')?.label).toBe(
      i18n.t('usage.marketCost')
    );
    expect(metricOptions.find(option => option.value === 'costPerRequest')?.label).toBe(
      i18n.t('usage.metrics.marketCostPerRequest')
    );
    expect(accessibleTileLabels(renderer).slice(0, 4)).toEqual([
      `${i18n.t('usage.marketCost')}, \u2066$5\u2069`,
      'Requests, 12',
      `Tokens, compact:2400, ${DETAIL}`,
      `${i18n.t('usage.avgMarketCostPerRequest')}, \u2066$0.0025\u2069`,
    ]);
    unmount();
  });

  it('offers user grouping only for a single org-wide scope and resets it on scope change', async () => {
    const personal = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    expect(pickerValues(findPicker(personal.renderer, 'usage-group-by-picker'))).not.toContain(
      'user'
    );
    personal.unmount();

    const allOrganizations = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'all-organizations', organizationIds: ['org-1', 'org-child-1'] },
      })
    );
    expect(
      pickerValues(findPicker(allOrganizations.renderer, 'usage-group-by-picker'))
    ).not.toContain('user');
    allOrganizations.unmount();

    orgMembers.data = {
      members: [{ id: 'user-1', email: 'ada@example.com', name: 'Ada', status: 'active' }],
    };
    const orgWide = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: true,
    };
    const ui = await renderWithProviders(createElement(UsageContent, { scope: orgWide }));
    expect(pickerValues(findPicker(ui.renderer, 'usage-group-by-picker'))).toContain('user');

    act(() => {
      (findPicker(ui.renderer, 'usage-group-by-picker').props.onChange as (value: string) => void)(
        'user'
      );
    });
    expect(trendArgs()).toMatchObject({ splitBy: 'user' });
    expect(orgMembers.calls).toContain('org-1');
    const chart = ui.renderer.root.findByType('UsageTrendChart');
    expect((chart.props.seriesLabelFor as (key: string) => string)('user-1')).toBe(
      'ada@example.com'
    );

    act(() => {
      ui.renderer.update(
        createElement(
          QueryClientProvider,
          { client: ui.queryClient },
          createElement(UsageContent, {
            scope: { kind: 'organization', organizationId: 'org-1', orgWide: false },
          })
        )
      );
    });
    expect(findPicker(ui.renderer, 'usage-group-by-picker').props.value).toBe('none');
    expect(pickerValues(findPicker(ui.renderer, 'usage-group-by-picker'))).not.toContain('user');
    expect(trendArgs()).toMatchObject({ splitBy: 'none' });
    ui.unmount();
  });

  it('renders the timeseries chart, error state and retry', async () => {
    trend.data = {
      effectiveGranularity: 'day',
      timeseries: [{ datetime: '2026-12-12', value: 1 }],
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const chart = renderer.root.findByType('UsageTrendChart');
    expect(chart.props.data).toBe(trend.data);
    expect(chart.props.metric).toBe('cost');
    expect(chart.props.accessibilityLabel).toBe(
      i18n.t('usage.chartA11y', { metric: 'Cost', granularity: 'Day' })
    );
    unmount();

    const trendRefetch = vi.fn<() => void>();
    const usageRefetch = vi.fn<() => void>();
    trend.data = undefined;
    trend.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };
    trend.refetch = trendRefetch;
    usage.refetch = usageRefetch;
    const errored = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const errorView = errored.renderer.root.findByType('QueryError');
    act(() => {
      (errorView.props.onRetry as (() => void) | undefined)?.();
    });
    expect(trendRefetch).toHaveBeenCalledTimes(1);
    expect(usageRefetch).toHaveBeenCalledTimes(1);
    errored.unmount();
  });

  it('resolves project labels for grouped trend series', async () => {
    const routerId = '00000000-0000-4000-8000-000000000001';
    const benchmark = `Auto-routing benchmarks / org/my-pool/${routerId}`;
    trend.data = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-12-12', label: 'handbook', value: 10 },
        { datetime: '2026-12-12', label: benchmark, value: 5 },
      ],
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    act(() => {
      (findPicker(renderer, 'usage-group-by-picker').props.onChange as (value: string) => void)(
        'project'
      );
    });
    const chart = renderer.root.findByType('UsageTrendChart');
    const labelFor = chart.props.seriesLabelFor as (key: string) => string;
    expect(labelFor('handbook')).toBe('handbook');
    expect(labelFor(benchmark)).toBe('my-pool (benchmark pool)');
    expect(labelFor('')).toBe(i18n.t('usage.unattributed'));
    unmount();
  });
});
