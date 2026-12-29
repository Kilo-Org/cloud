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
    series: undefined as unknown,
    seriesLoading: false,
    effectiveGranularity: 'day' as string,
    window: { startDate: '2026-11-06T00:00:00.000Z', endDate: '2026-11-12T15:30:00.000Z' },
    coveredWindow: { startDate: '2026-11-06T00:00:00.000Z', endDate: '2026-11-12T15:30:00.000Z' },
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
    members: undefined as
      | { members: { id: string; status: string; email?: string; name?: string }[] }
      | undefined,
    calls: [] as unknown[][],
  };
});

vi.mock('@/lib/hooks/use-usage-analytics', () => ({
  useUsageAnalytics: (...args: unknown[]) => {
    usage.calls.push(args);
    return usage;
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
vi.mock('@/components/usage/usage-trend-chart', () => ({ UsageTrendChart: 'UsageTrendChart' }));
vi.mock('@/components/usage/usage-option-picker', () => ({
  UsageOptionPicker: 'UsageOptionPicker',
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: () => ({ data: usage.members }),
}));
vi.mock('@/components/usage/usage-breakdown-list', () => ({
  UsageBreakdownList: 'UsageBreakdownList',
}));
vi.mock('@/components/usage/usage-filters-bar', () => ({ UsageFiltersBar: 'UsageFiltersBar' }));
vi.mock('@/components/usage/usage-filter-sheet', () => ({ UsageFilterSheet: 'UsageFilterSheet' }));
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
    distinctUsers: 7,
    distinctBots: 0,
  };
  usage.models = [];
  usage.features = [];
  usage.projects = [];
  usage.users = [];
  usage.summaryError = null;
  usage.series = undefined;
  usage.seriesLoading = false;
  usage.effectiveGranularity = 'day';
  usage.seriesError = null;
  usage.members = undefined;
  usage.modelsError = null;
  usage.featuresError = null;
  usage.projectsError = null;
  usage.usersError = null;
  usage.isLoading = false;
  usage.isFetching = false;
  usage.refetch = () => undefined;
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
    expect(personal.renderer.root.findAllByType('Skeleton')).toHaveLength(16);
    personal.unmount();

    const orgWide = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );
    const orgCards = orgWide.renderer.root.findAll(isCardTile);
    expect(orgCards).toHaveLength(6);
    expect(orgWide.renderer.root.findAllByType('Skeleton')).toHaveLength(19);

    // Every summary placeholder bar takes the loaded line box (h-8 figure, h-4
    // caption), and the active-users card reserves its detail floor just like
    // the loaded tile does.
    const summaryCards = orgCards.filter(card => card.props.testID !== 'usage-trend-loading');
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

function findOptionPicker(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer'],
  testID: string
) {
  return renderer.root.find(
    node => Object.is(node.type, 'UsageOptionPicker') && node.props.testID === testID
  );
}

function optionValues(picker: Awaited<ReturnType<typeof findOptionPicker>>): string[] {
  return (picker.props.options as readonly { value: string }[]).map(option => option.value);
}

function changeOption(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer'],
  testID: string,
  value: string
) {
  const picker = findOptionPicker(renderer, testID);
  act(() => {
    (picker.props.onChange as (value: string) => void)(value);
  });
}

describe('UsageContent trend controls', () => {
  it('offers period, period-aware granularity, cost basis, all metrics and grouping', async () => {
    usage.calls = [];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    expect(optionValues(findOptionPicker(renderer, 'usage-period-picker'))).toEqual([
      'today',
      'yesterday',
      '7d',
      '30d',
      '1y',
    ]);
    expect(findOptionPicker(renderer, 'usage-granularity-picker').props.value).toBe('day');
    expect(optionValues(findOptionPicker(renderer, 'usage-granularity-picker'))).toEqual([
      'day',
      'week',
      'month',
    ]);
    expect(optionValues(findOptionPicker(renderer, 'usage-metric-picker'))).toHaveLength(12);
    expect(optionValues(findOptionPicker(renderer, 'usage-group-by-picker'))).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    expect(usage.calls.at(-1)?.[5]).toEqual({
      granularity: 'day',
      costSource: 'cost',
      splitBy: 'none',
    });

    changeOption(renderer, 'usage-period-picker', '7d');
    expect(usage.calls.at(-1)?.[1]).toBe('7d');
    expect(findOptionPicker(renderer, 'usage-granularity-picker').props.value).toBe('hour');
    expect(optionValues(findOptionPicker(renderer, 'usage-granularity-picker'))).toEqual([
      'hour',
      'day',
    ]);
    expect(usage.calls.at(-1)?.[5]).toEqual({
      granularity: 'hour',
      costSource: 'cost',
      splitBy: 'none',
    });

    changeOption(renderer, 'usage-period-picker', '1y');
    expect(findOptionPicker(renderer, 'usage-granularity-picker').props.value).toBe('month');
    expect(usage.calls.at(-1)?.[5]).toMatchObject({ granularity: 'month' });

    changeOption(renderer, 'usage-cost-source-picker', 'market');
    const metricPicker = findOptionPicker(renderer, 'usage-metric-picker');
    const metricOption = (value: string) =>
      (metricPicker.props.options as readonly { value: string; label: string }[]).find(
        option => option.value === value
      )?.label;
    expect(metricOption('cost')).toBe(i18n.t('usage.metrics.estimatedMarketCost'));
    expect(metricOption('costPerRequest')).toBe(
      i18n.t('usage.metrics.estimatedMarketCostPerRequest')
    );
    expect(usage.calls.at(-1)?.[5]).toMatchObject({ costSource: 'market' });

    changeOption(renderer, 'usage-metric-picker', 'errorRate');
    expect(usage.calls.at(-1)?.[2]).toBe('errorRate');
    expect(usage.calls.at(-1)?.[5]).toMatchObject({
      granularity: 'month',
      costSource: 'market',
      splitBy: 'none',
    });
    unmount();
  });

  it('offers user grouping only for org-wide scopes and clamps it on scope loss', async () => {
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

    expect(optionValues(findOptionPicker(renderer, 'usage-group-by-picker'))).toContain('user');
    changeOption(renderer, 'usage-group-by-picker', 'user');
    expect(usage.calls.at(-1)?.[5]).toMatchObject({ splitBy: 'user' });
    expect(findOptionPicker(renderer, 'usage-group-by-picker').props.value).toBe('user');

    updateScope({ kind: 'organization', organizationId: 'org-1', orgWide: false });
    expect(usage.calls.at(-1)?.[5]).toMatchObject({ splitBy: 'none' });
    expect(findOptionPicker(renderer, 'usage-group-by-picker').props.value).toBe('none');
    expect(optionValues(findOptionPicker(renderer, 'usage-group-by-picker'))).not.toContain('user');
    unmount();
  });

  it('resolves grouped series labels and passes period options to breakdown and compute', async () => {
    usage.calls = [];
    usage.members = {
      members: [{ id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' }],
    };
    usage.series = {
      effectiveGranularity: 'day',
      timeseries: [{ datetime: '2026-12-01', value: 100, label: 'user-1' }],
    };
    const onOpenBreakdown = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
        onOpenBreakdown,
      })
    );

    changeOption(renderer, 'usage-group-by-picker', 'user');
    let chart = renderer.root.findByType('UsageTrendChart');
    expect(chart.props.splitBy).toBe('user');
    let labelFor = chart.props.seriesLabelFor as (key: string) => string;
    expect(labelFor('user-1')).toBe('ada@example.com');
    expect(labelFor('')).toBe(i18n.t('usage.unattributed'));

    changeOption(renderer, 'usage-group-by-picker', 'project');
    chart = renderer.root.findByType('UsageTrendChart');
    labelFor = chart.props.seriesLabelFor as (key: string) => string;
    expect(labelFor('handbook')).toBe('handbook');
    expect(labelFor('')).toBe(i18n.t('usage.unattributed'));

    changeOption(renderer, 'usage-group-by-picker', 'model');
    chart = renderer.root.findByType('UsageTrendChart');
    labelFor = chart.props.seriesLabelFor as (key: string) => string;
    expect(labelFor('anthropic/claude-sonnet-4')).toBe('anthropic/claude-sonnet-4');

    changeOption(renderer, 'usage-period-picker', '1y');
    const sheet = renderer.root.findByType('UsageFilterSheet');
    expect(sheet.props.range).toBe('1y');
    expect(sheet.props.granularity).toBe('month');
    const entry = renderer.root.findByType('ConfigureRow');
    act(() => {
      (entry.props.onPress as () => void)();
    });
    expect(onOpenBreakdown).toHaveBeenCalledWith({
      range: '90d',
      filters: expect.any(Object),
    });

    const viewTabs = renderer.root.find(
      node =>
        Object.is(node.type, 'SegmentedControl') &&
        node.props.accessibilityLabel === i18n.t('usage.viewPicker')
    );
    act(() => {
      (viewTabs.props.onChange as (value: string) => void)('compute');
    });
    expect(renderer.root.findByType('ComputeChargesSection').props.range).toBe('1y');
    unmount();
  });
});
