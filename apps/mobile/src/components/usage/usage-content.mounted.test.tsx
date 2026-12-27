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

type BreakdownRow = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

const usage = vi.hoisted(() => ({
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
  projects: [] as BreakdownRow[] | undefined,
  users: [] as BreakdownRow[] | undefined,
  usersLoading: false,
  usersFetching: false,
  summaryError: null,
  seriesError: null,
  breakdownError: null,
  projectBreakdownError: null as unknown,
  userBreakdownError: null as unknown,
  coverageStart: null as string | null,
  historyPartial: false,
  isFetching: false,
  dashboardFetching: false,
  refetch: () => undefined,
  refetchProjects: () => undefined,
  refetchUsers: () => undefined,
  calls: [] as unknown[][],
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
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('react-native', () => ({ View: 'View' }));

const DETAIL = i18n.t('codeReviewer.reviewDetail.tokensInOut', {
  input: 'compact:2000',
  output: 'compact:400',
});

const BENCHMARK_FIRST =
  'Auto-routing benchmarks / org/handbook-bench/00000000-0000-4000-8000-000000000001';
const BENCHMARK_SECOND =
  'Auto-routing benchmarks / user/handbook-bench/00000000-0000-4000-8000-000000000002';
const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };
const ORG_WIDE_SCOPE = {
  kind: 'organization' as const,
  organizationId: 'org-1',
  orgWide: true,
};
const PROJECT_ROWS: BreakdownRow[] = [
  { key: 'handbook', label: 'handbook', value: 5_000_000, percentage: 50 },
  { key: BENCHMARK_FIRST, label: BENCHMARK_FIRST, value: 3_000_000, percentage: 30 },
  { key: BENCHMARK_SECOND, label: BENCHMARK_SECOND, value: 1_000_000, percentage: 10 },
  { key: '', label: '', value: 1_000_000, percentage: 10 },
];

type Renderer = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function breakdownLists(renderer: Renderer, title: string) {
  return renderer.root.findAll(
    node => Object.is(node.type, 'UsageBreakdownList') && node.props.title === title
  );
}

function breakdownList(renderer: Renderer, title: string) {
  const [list] = breakdownLists(renderer, title);
  if (list === undefined) {
    throw new Error(`missing breakdown list: ${title}`);
  }
  return list;
}

afterEach(() => {
  usage.historyPartial = false;
  usage.coverageStart = null;
  usage.projects = [];
  usage.users = [];
  usage.usersLoading = false;
  usage.usersFetching = false;
  usage.isFetching = false;
  usage.dashboardFetching = false;
  usage.projectBreakdownError = null;
  usage.userBreakdownError = null;
  usage.refetchProjects = () => undefined;
  usage.refetchUsers = () => undefined;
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

describe('UsageContent project and user breakdowns', () => {
  const SCOPE_CASES: readonly [string, Parameters<typeof UsageContent>[0]['scope'], boolean][] = [
    ['personal', { kind: 'personal' }, false],
    ['all-usage', { kind: 'personal', includeOrgs: true }, false],
    ['organization self', { kind: 'organization', organizationId: 'org-1', orgWide: false }, false],
    ['organization wide', ORG_WIDE_SCOPE, true],
    [
      'all organizations',
      { kind: 'all-organizations', organizationIds: ['org-1', 'org-2'] },
      false,
    ],
  ];

  it.each(SCOPE_CASES)(
    'renders Top Projects in %s and Top Users only for org-wide scope',
    async (_label, scope, expectsUsers) => {
      usage.projects = PROJECT_ROWS;
      usage.users = [
        { key: '00000000-0000-4000-8000-000000000003', label: '', value: 5, percentage: 50 },
        { key: '00000000-0000-4000-8000-000000000004', label: '', value: 5, percentage: 50 },
      ];
      const { renderer, unmount } = await renderWithProviders(
        createElement(UsageContent, { scope })
      );

      const projects = breakdownList(renderer, i18n.t('usage.topProjects'));
      expect((projects.props.entries as { label: string }[]).map(entry => entry.label)).toEqual([
        'handbook',
        i18n.t('usage.projectLabels.benchmarkPoolDisambiguated', {
          slug: 'handbook-bench',
          routerId: '00000001',
        }),
        i18n.t('usage.projectLabels.benchmarkPoolDisambiguated', {
          slug: 'handbook-bench',
          routerId: '00000002',
        }),
        i18n.t('usage.projectLabels.unattributed'),
      ]);
      expect(breakdownLists(renderer, i18n.t('usage.topUsers'))).toHaveLength(expectsUsers ? 1 : 0);
      unmount();
    }
  );

  it('uses server-resolved org-wide user labels and falls back to the raw ID', async () => {
    const labeledMember = '00000000-0000-4000-8000-000000000003';
    const unlabeledMember = '00000000-0000-4000-8000-000000000004';
    usage.users = [
      { key: labeledMember, label: 'ada@example.com', value: 5, percentage: 50 },
      { key: unlabeledMember, label: '', value: 5, percentage: 50 },
    ];
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageContent, { scope: ORG_WIDE_SCOPE })
    );

    const users = breakdownList(renderer, i18n.t('usage.topUsers'));
    expect((users.props.entries as { label: string }[]).map(entry => entry.label)).toEqual([
      'ada@example.com',
      unlabeledMember,
    ]);
    unmount();
  });

  it('gates the Top Projects retry spinner on dashboard fetching only', async () => {
    usage.projects = undefined;
    usage.projectBreakdownError = FIXTURE_ERROR;
    usage.isFetching = true;
    usage.dashboardFetching = false;

    const unrelatedFetch = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    expect(
      breakdownList(unrelatedFetch.renderer, i18n.t('usage.topProjects')).props.isRetrying
    ).toBe(false);
    unrelatedFetch.unmount();

    usage.dashboardFetching = true;
    const dashboardFetch = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    expect(
      breakdownList(dashboardFetch.renderer, i18n.t('usage.topProjects')).props.isRetrying
    ).toBe(true);
    dashboardFetch.unmount();
  });

  it('renders independent Top Projects states without hiding Top Models and Top Features', async () => {
    usage.projects = undefined;
    usage.projectBreakdownError = null;
    const loadingUi = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const loadingList = breakdownList(loadingUi.renderer, i18n.t('usage.topProjects'));
    expect(loadingList.props.isLoading).toBe(true);
    expect(breakdownLists(loadingUi.renderer, i18n.t('usage.topModels'))).toHaveLength(1);
    expect(breakdownLists(loadingUi.renderer, i18n.t('usage.topFeatures'))).toHaveLength(1);
    loadingUi.unmount();

    usage.projects = [];
    const emptyUi = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const emptyList = breakdownList(emptyUi.renderer, i18n.t('usage.topProjects'));
    expect(emptyList.props.isLoading).toBe(false);
    expect(emptyList.props.entries).toEqual([]);
    expect(emptyList.props.emptyTitle).toBe(i18n.t('usage.topProjectsEmpty'));
    expect(breakdownLists(emptyUi.renderer, i18n.t('usage.topModels'))).toHaveLength(1);
    emptyUi.unmount();

    usage.projects = undefined;
    usage.projectBreakdownError = FIXTURE_ERROR;
    const refetchProjects = vi.fn();
    usage.refetchProjects = refetchProjects;
    const errorUi = await renderWithProviders(
      createElement(UsageContent, { scope: { kind: 'personal' } })
    );
    const errorList = breakdownList(errorUi.renderer, i18n.t('usage.topProjects'));
    expect(errorList.props.error).toBe(FIXTURE_ERROR);
    act(() => {
      (errorList.props.onRetry as () => void)();
    });
    expect(refetchProjects).toHaveBeenCalledTimes(1);
    expect(breakdownLists(errorUi.renderer, i18n.t('usage.topModels'))).toHaveLength(1);
    expect(breakdownLists(errorUi.renderer, i18n.t('usage.topFeatures'))).toHaveLength(1);
    errorUi.unmount();
  });

  it('renders independent Top Users states in org-wide scope', async () => {
    usage.users = undefined;
    usage.usersLoading = true;
    usage.userBreakdownError = null;
    const loadingUi = await renderWithProviders(
      createElement(UsageContent, { scope: ORG_WIDE_SCOPE })
    );
    expect(breakdownList(loadingUi.renderer, i18n.t('usage.topUsers')).props.isLoading).toBe(true);
    loadingUi.unmount();

    usage.users = [];
    usage.usersLoading = false;
    const emptyUi = await renderWithProviders(
      createElement(UsageContent, { scope: ORG_WIDE_SCOPE })
    );
    const emptyList = breakdownList(emptyUi.renderer, i18n.t('usage.topUsers'));
    expect(emptyList.props.emptyTitle).toBe(i18n.t('usage.topUsersEmpty'));
    expect(breakdownLists(emptyUi.renderer, i18n.t('usage.topProjects'))).toHaveLength(1);
    emptyUi.unmount();

    usage.users = undefined;
    usage.userBreakdownError = FIXTURE_ERROR;
    usage.usersFetching = true;
    const refetchUsers = vi.fn();
    usage.refetchUsers = refetchUsers;
    const errorUi = await renderWithProviders(
      createElement(UsageContent, { scope: ORG_WIDE_SCOPE })
    );
    const errorList = breakdownList(errorUi.renderer, i18n.t('usage.topUsers'));
    expect(errorList.props.error).toBe(FIXTURE_ERROR);
    expect(errorList.props.isRetrying).toBe(true);
    act(() => {
      (errorList.props.onRetry as () => void)();
    });
    expect(refetchUsers).toHaveBeenCalledTimes(1);
    errorUi.unmount();
  });
});
