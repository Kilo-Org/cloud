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

type BreakdownEntry = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};
type UsageMockState = {
  summary: {
    costMicrodollars: number;
    requestCount: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    costPerRequest: number;
  };
  points: unknown[];
  models: BreakdownEntry[] | undefined;
  features: BreakdownEntry[] | undefined;
  projects: BreakdownEntry[] | undefined;
  users: BreakdownEntry[] | undefined;
  userLabels: ReadonlyMap<string, string>;
  summaryError: unknown;
  seriesError: unknown;
  modelsError: unknown;
  featuresError: unknown;
  projectsError: unknown;
  usersError: unknown;
  breakdownError: unknown;
  coverageStart: string | null;
  historyPartial: boolean;
  isLoading: boolean;
  isFetching: boolean;
  refetch: () => void;
  calls: unknown[][];
};

const usage = vi.hoisted((): UsageMockState => ({
  summary: {
    costMicrodollars: 5_000_000,
    requestCount: 12,
    totalTokens: 2400,
    inputTokens: 2000,
    outputTokens: 400,
    costPerRequest: 2500,
  },
  points: [],
  models: [],
  features: [],
  projects: [],
  users: [],
  userLabels: new Map(),
  summaryError: null,
  seriesError: null,
  modelsError: null,
  featuresError: null,
  projectsError: null,
  usersError: null,
  breakdownError: null,
  coverageStart: null,
  historyPartial: false,
  isLoading: false,
  isFetching: false,
  refetch: () => undefined,
  calls: [],
}));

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
  projectDisplayLabels: (values: readonly string[], unattributed: string) =>
    new Map(values.map(value => [value, value === '' ? unattributed : value])),
}));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: (value: number, _locale: string, options?: Intl.NumberFormatOptions) =>
    options?.notation === 'compact' ? `compact:${value}` : String(value),
  formatPercent: (value: number) => `${value}%`,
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
vi.mock('@/components/usage/usage-filters-bar', () => ({ UsageFiltersBar: 'UsageFiltersBar' }));
vi.mock('@/components/usage/usage-filter-sheet', () => ({ UsageFilterSheet: 'UsageFilterSheet' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('react-native', () => ({ View: 'View' }));

const DETAIL = i18n.t('codeReviewer.reviewDetail.tokensInOut', {
  input: 'compact:2000',
  output: 'compact:400',
});

afterEach(() => {
  usage.historyPartial = false;
  usage.coverageStart = null;
  usage.models = [];
  usage.features = [];
  usage.projects = [];
  usage.users = [];
  usage.userLabels = new Map();
  usage.modelsError = null;
  usage.featuresError = null;
  usage.projectsError = null;
  usage.usersError = null;
  usage.isLoading = false;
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

type RendererInstance = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function nodesOfType(renderer: RendererInstance, type: string) {
  return renderer.root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function sectionLabels(renderer: RendererInstance) {
  return nodesOfType(renderer, 'Section').map(node => node.props.label);
}

function rowLabels(renderer: RendererInstance) {
  return nodesOfType(renderer, 'KvRow').map(node => node.props.label);
}

describe('UsageContent breakdown sections', () => {
  it('shows Top projects in every scope and Top users only for org-wide reads', async () => {
    usage.projects = [
      { key: '', label: '', value: 1_000_000, percentage: 20 },
      { key: 'handbook', label: 'handbook', value: 4_000_000, percentage: 80 },
    ];
    usage.users = [{ key: 'user-1', label: 'user-1', value: 4_000_000, percentage: 100 }];
    usage.userLabels = new Map([['user-1', 'user1@example.test']]);

    for (const scope of [
      { kind: 'personal' as const },
      { kind: 'organization' as const, organizationId: 'org-1', orgWide: false },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each scope mounts and unmounts its own tree
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, { scope })
      );
      expect(sectionLabels(renderer)).toContain(i18n.t('usage.topProjects'));
      expect(sectionLabels(renderer)).not.toContain(i18n.t('usage.topUsers'));
      expect(rowLabels(renderer)).toEqual(
        expect.arrayContaining([i18n.t('usage.unattributedProject'), 'handbook'])
      );
      const projectRowLabels = new Set([i18n.t('usage.unattributedProject'), 'handbook']);
      const projectRows = nodesOfType(renderer, 'KvRow').filter(
        node => typeof node.props.label === 'string' && projectRowLabels.has(node.props.label)
      );
      expect(projectRows.every(node => node.props.labelEllipsizeMode === 'middle')).toBe(true);
      unmount();
    }

    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );
    expect(sectionLabels(renderer)).toContain(i18n.t('usage.topUsers'));
    expect(rowLabels(renderer)).toContain('user1@example.test');
    unmount();
  });

  it('renders per-section loading, empty, error-with-retry and happy states independently', async () => {
    const refetch = vi.fn<() => void>();
    usage.refetch = refetch;
    usage.isLoading = true;
    usage.models = undefined;
    usage.features = [];
    usage.projects = [{ key: 'handbook', label: 'handbook', value: 4_000_000, percentage: 100 }];
    usage.projectsError = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } };
    usage.users = [{ key: 'user-1', label: 'user-1', value: 3_000_000, percentage: 100 }];
    usage.userLabels = new Map([['user-1', 'user1@example.test']]);

    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, {
        scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
      })
    );

    const labels = sectionLabels(renderer);
    expect(labels).not.toContain(i18n.t('usage.topModels'));
    expect(labels).toEqual(
      expect.arrayContaining([
        i18n.t('usage.topFeatures'),
        i18n.t('usage.topProjects'),
        i18n.t('usage.topUsers'),
      ])
    );
    expect(nodesOfType(renderer, 'SectionHeaderSkeleton')).toHaveLength(1);
    const skeletonRows = nodesOfType(renderer, 'RowSkeleton');
    expect(skeletonRows).toHaveLength(3);
    expect(skeletonRows.every(node => node.props.trailingValue === true)).toBe(true);
    const emptyStates = nodesOfType(renderer, 'EmptyState');
    expect(emptyStates).toHaveLength(1);
    expect(emptyStates[0]?.props.compactTitleClassName).toContain('text-muted-foreground');
    const errors = nodesOfType(renderer, 'QueryError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('server');
    expect(rowLabels(renderer)).toContain('user1@example.test');
    const onRetry = errors[0]?.props.onRetry as (() => void) | undefined;
    act(() => {
      onRetry?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    unmount();
  });
});
