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

type FixtureBreakdownRow = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

const usage = vi.hoisted(() => {
  const emptySection = () => ({
    rows: [] as FixtureBreakdownRow[] | undefined,
    error: null as unknown,
    isPending: false,
    isFetching: false,
    refetch: (): void => undefined,
  });
  return {
    summary: {
      costMicrodollars: 5_000_000,
      requestCount: 12,
      totalTokens: 2400,
      inputTokens: 2000,
      outputTokens: 400,
      costPerRequest: 2500,
    },
    points: [],
    breakdowns: {
      models: emptySection(),
      features: emptySection(),
      projects: emptySection(),
      users: emptySection(),
    },
    summaryError: null,
    seriesError: null,
    coverageStart: null as string | null,
    historyPartial: false,
    isFetching: false,
    refetch: () => undefined,
    calls: [] as unknown[][],
  };
});

const orgState = vi.hoisted(() => ({
  calls: [] as (string | null)[],
  data: undefined as
    | { members: { id: string; status: string; email?: string; name?: string }[] }
    | undefined,
  isPending: false,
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
}));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: (value: number, _locale: string, options?: Intl.NumberFormatOptions) =>
    options?.notation === 'compact' ? `compact:${value}` : String(value),
  formatPercent: (value: number) => `${value}%`,
  formatPrefixedMoney: (value: number) => `$${value}`,
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: (organizationId: string | null) => {
    orgState.calls.push(organizationId);
    return { data: orgState.data, isPending: orgState.isPending };
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/icons', () => ({ LineChart: 'LineChart', Rows3: 'Rows3', X: 'X' }));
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
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('react-native', () => ({ View: 'View' }));

const DETAIL = i18n.t('codeReviewer.reviewDetail.tokensInOut', {
  input: 'compact:2000',
  output: 'compact:400',
});

afterEach(() => {
  usage.historyPartial = false;
  usage.coverageStart = null;
  for (const section of Object.values(usage.breakdowns)) {
    section.rows = [];
    section.error = null;
    section.isPending = false;
    section.isFetching = false;
    section.refetch = () => undefined;
  }
  orgState.calls = [];
  orgState.data = undefined;
  orgState.isPending = false;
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
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    expect(
      renderer.root.findAll(node => Object.is(node.type, 'ComputeChargesSection'))
    ).toHaveLength(0);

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
    unmount();
  });
});

const BENCHMARK_POOL_A =
  'Auto-routing benchmarks / org/shared/550e8400-e29b-41d4-a716-446655440000';
const BENCHMARK_POOL_B =
  'Auto-routing benchmarks / org/shared/11111111-1111-4111-8111-111111111111';

function rowsFor(entries: readonly [string, number][]): FixtureBreakdownRow[] {
  return entries.map(([key, value]) => ({ key, label: key, value, percentage: 50 }));
}

describe('UsageContent rankings breakdowns', () => {
  it('shows top projects with unattributed and benchmark pool labels for a personal scope', async () => {
    usage.breakdowns.projects.rows = rowsFor([
      ['handbook', 4_000_000],
      [BENCHMARK_POOL_A, 3_000_000],
      [BENCHMARK_POOL_B, 2_000_000],
      ['', 1_000_000],
    ]);
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const sections = renderer.root.findAllByType('Section');
    expect(sections.map(section => section.props.label)).toEqual([
      i18n.t('usage.topModels'),
      i18n.t('usage.topFeatures'),
      i18n.t('usage.topProjects'),
    ]);
    const projectSection = sections[2];
    if (projectSection === undefined) {
      throw new Error('expected a projects section');
    }
    const rows = projectSection.findAllByType('KvRow');
    expect(rows.map(row => row.props.label)).toEqual([
      'handbook',
      'shared (benchmark pool, 550e8400)',
      'shared (benchmark pool, 11111111)',
      i18n.t('usage.unattributedProject'),
    ]);
    // The full stored key remains the row identity.
    const rowElements = projectSection.findByType('RowGroup').props.children as {
      key: string | null;
    }[];
    expect(rowElements.map(row => row.key)).toEqual([
      'handbook',
      BENCHMARK_POOL_A,
      BENCHMARK_POOL_B,
      '',
    ]);
    expect(orgState.calls).toEqual([]);
    unmount();
  });

  it('adds top users only for org-wide scopes and resolves members with a raw fallback', async () => {
    usage.breakdowns.users.rows = rowsFor([
      ['user-1', 3_000_000],
      ['user-2', 2_000_000],
      ['user-3', 1_000_000],
    ]);
    orgState.data = {
      members: [
        { id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' },
        { id: 'user-2', status: 'active', email: '', name: 'Grace' },
      ],
    };
    const orgWide = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: true,
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: orgWide })
    );

    const userSection = renderer.root
      .findAllByType('Section')
      .find(section => section.props.label === i18n.t('usage.topUsers'));
    expect(userSection).toBeDefined();
    expect(userSection?.findAllByType('KvRow').map(row => row.props.label)).toEqual([
      'ada@example.com',
      'Grace',
      'user-3',
    ]);
    expect(orgState.calls.at(-1)).toBe('org-1');
    unmount();

    orgState.calls = [];
    const selfScope = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: false,
    };
    const selfRender = await renderWithProviders(createElement(UsageContent, { scope: selfScope }));
    expect(
      selfRender.renderer.root
        .findAllByType('Section')
        .some(section => section.props.label === i18n.t('usage.topUsers'))
    ).toBe(false);
    expect(orgState.calls).toEqual([]);
    selfRender.unmount();
  });

  it('keeps the users section on skeletons while the member lookup is pending', async () => {
    usage.breakdowns.users.rows = rowsFor([['user-1', 3_000_000]]);
    orgState.data = {
      members: [{ id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' }],
    };
    orgState.isPending = true;
    const orgWide = {
      kind: 'organization' as const,
      organizationId: 'org-1',
      orgWide: true,
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: orgWide })
    );

    const userSection = renderer.root
      .findAllByType('Section')
      .find(section => section.props.label === i18n.t('usage.topUsers'));
    expect(userSection).toBeDefined();
    expect(userSection?.findAllByType('RowSkeleton')).toHaveLength(5);
    expect(userSection?.findAllByType('KvRow')).toHaveLength(0);
    unmount();
  });

  it('renders loading, empty, error and happy states per section independently', async () => {
    const projectsRefetch = vi.fn((): void => undefined);
    usage.breakdowns.models.rows = undefined;
    usage.breakdowns.models.isFetching = true;
    usage.breakdowns.features.rows = [];
    usage.breakdowns.projects.rows = undefined;
    usage.breakdowns.projects.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    usage.breakdowns.projects.refetch = projectsRefetch;

    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );

    const sections = renderer.root.findAllByType('Section');
    const byLabel = (label: string) =>
      sections.find(section => section.props.label === label) ?? assertDefined(label);
    expect(byLabel(i18n.t('usage.topModels')).findAllByType('RowSkeleton')).toHaveLength(5);
    const features = byLabel(i18n.t('usage.topFeatures'));
    expect(features.findAllByType('EmptyState')).toHaveLength(1);
    expect(features.findAllByType('QueryError')).toHaveLength(0);
    const projects = byLabel(i18n.t('usage.topProjects'));
    const error = projects.findByType('QueryError');
    expect(error.props.variant).toBe('server');
    expect(error.props.onRetry).toBe(projectsRefetch);
    expect(projects.findAllByType('RowSkeleton')).toHaveLength(0);
    unmount();

    usage.breakdowns.models.rows = rowsFor([['anthropic/claude-sonnet-4', 1_000_000]]);
    usage.breakdowns.projects.rows = rowsFor([['handbook', 2_000_000]]);
    usage.breakdowns.projects.error = null;
    const happy = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const happySections = happy.renderer.root.findAllByType('Section');
    expect(happySections.map(section => section.props.label)).toEqual([
      i18n.t('usage.topModels'),
      i18n.t('usage.topFeatures'),
      i18n.t('usage.topProjects'),
    ]);
    expect(happySections[0]?.findAllByType('KvRow').map(row => row.props.label)).toEqual([
      'anthropic/claude-sonnet-4',
    ]);
    expect(happySections[2]?.findAllByType('KvRow').map(row => row.props.label)).toEqual([
      'handbook',
    ]);
    happy.unmount();
  });
});

function assertDefined(label: string): never {
  throw new Error(`expected section ${label}`);
}
