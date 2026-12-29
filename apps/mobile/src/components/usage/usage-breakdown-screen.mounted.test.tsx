/* eslint-disable max-lines -- screen states, sorting, grouping, export and organization scope contracts share one suite */
import { type ComponentProps, createElement, type ReactNode, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import {
  addUsageFilter,
  clearUsageFilters,
  clearUsageUserFilters,
} from '@/components/usage/usage-filters';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import {
  OrganizationUsageBreakdownScreen,
  PersonalUsageBreakdownScreen,
  UsageBreakdownView,
} from './usage-breakdown-screen';
import { type UsageBreakdownDimension, type UsageBreakdownParams } from './usage-table';

const tableState = vi.hoisted(() => ({
  rows: undefined as readonly UsageTableRow[] | undefined,
  error: null as unknown,
  isFetching: false,
  coverageStart: null as string | null,
  historyPartial: false,
  truncated: false,
  refetch: vi.fn(),
  calls: [] as unknown[][],
}));

vi.mock('@/lib/hooks/use-usage-analytics', () => ({
  useUsageTable: (...args: unknown[]) => {
    tableState.calls.push(args);
    return {
      data: undefined,
      rows: tableState.rows,
      error: tableState.error,
      isFetching: tableState.isFetching,
      coverageStart: tableState.coverageStart,
      historyPartial: tableState.historyPartial,
      truncated: tableState.truncated,
      refetch: tableState.refetch,
    };
  },
}));

const orgState = vi.hoisted(() => {
  const state: {
    role: string;
    organizationId: string | null;
    org: {
      organizationId: string;
      organizationName?: string;
      inheritedChildren?: {
        organizationId: string;
        organizationName: string;
        role: string;
      }[];
    } | null;
  } = {
    role: 'owner',
    organizationId: 'org-1',
    org: { organizationId: 'org-1' },
  };
  return state;
});

const personalOrganizations = vi.hoisted(() => ({
  data: [] as { organizationId: string; organizationName: string }[] | undefined,
  isLoading: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn<() => void>(),
}));

const orgWithMembersCalls = vi.hoisted(() => [] as (string | null)[]);

vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: personalOrganizations.data,
    isLoading: personalOrganizations.isLoading,
    isError: personalOrganizations.isError,
    isFetching: personalOrganizations.isFetching,
    refetch: personalOrganizations.refetch,
  }),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) => role === 'owner' || role === 'billing_manager',
  useOrgBoundary: () => ({
    organizationId: orgState.organizationId,
    role: orgState.role,
    org: orgState.org,
    isResolving: false,
    contextOrganizationId: orgState.organizationId,
    orgs: orgState.org === null ? [] : [orgState.org],
    isLoading: false,
  }),
  useOrgWithMembers: (organizationId: string | null) => {
    orgWithMembersCalls.push(organizationId);
    return { data: undefined, isPending: false };
  },
}));

vi.mock('@/lib/hooks/use-org-deep-link-selection', () => ({
  useOrgDeepLinkSelection: () => undefined,
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Download: 'Download',
  Plus: 'Plus',
  Rows3: 'Rows3',
  X: 'X',
}));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: ({ first, last }: { first: boolean; last: boolean }) => {
    if (first) {
      return last ? 'only' : 'first';
    }
    return last ? 'last' : 'middle';
  },
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SegmentedControl: 'SegmentedControl',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#111111',
    mutedForeground: '#888888',
    selectionForeground: '#ffffff',
    destructive: '#cc0000',
    secondaryForeground: '#222222',
  }),
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 48,
  useSideInsetMarginStyle: () => ({ marginLeft: 12, marginRight: 12 }),
  useSideInsetStyle: () => ({ paddingLeft: 12, paddingRight: 12 }),
}));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: String,
}));
vi.mock('@/components/usage/usage-format', () => ({
  formatUsageCost: (value: number) => `$${value / 1_000_000}`,
}));
vi.mock('@/lib/share-remote-file', () => ({
  getShareFailureKind: (error: unknown) =>
    (error as { reason?: string } | undefined)?.reason === 'sharing-unavailable'
      ? 'sharing-unavailable'
      : 'general',
}));

const exportState = vi.hoisted(() => ({
  exportUsageTableCsv: vi.fn((_args: unknown): Promise<'cancelled' | undefined> =>
    Promise.resolve(undefined)
  ),
}));
vi.mock('@/components/usage/usage-csv-export', () => ({
  exportUsageTableCsv: exportState.exportUsageTableCsv,
}));

const toastState = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('sonner-native', () => ({
  toast: { success: toastState.success, error: toastState.error },
}));
vi.mock('@/lib/organization-navigation', () => ({
  ORGANIZATION_HUB_PATH: '/(app)/(tabs)/(3_profile)/organization',
}));
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  type FlashListMockProps = {
    data: readonly unknown[];
    renderItem: (info: { item: unknown; index: number }) => ReactNode;
    ListFooterComponent?: ReactNode;
  };
  function FlashListMock(props: FlashListMockProps) {
    return React.createElement(
      'FlashList',
      props,
      props.data.map((item, index) =>
        React.createElement('View', { key: index }, props.renderItem({ item, index }))
      ),
      props.ListFooterComponent
    );
  }
  return { FlashList: React.forwardRef(FlashListMock) };
});

const OLDER: UsageTableRow = {
  datetime: '2026-12-17T00:00:00.000Z',
  dimensions: { model: 'alpha-model' },
  costMicrodollars: 500_000,
  requestCount: 5,
  inputTokens: 4_000,
  outputTokens: 800,
  cacheWriteTokens: 0,
  cacheHitTokens: 0,
  errorCount: 0,
};

const NEWER: UsageTableRow = {
  datetime: '2026-12-18T00:00:00.000Z',
  dimensions: { model: 'beta-model' },
  costMicrodollars: 9_000_000,
  requestCount: 30,
  inputTokens: 500,
  outputTokens: 100,
  cacheWriteTokens: 0,
  cacheHitTokens: 0,
  errorCount: 0,
};

const ROWS: readonly UsageTableRow[] = [OLDER, NEWER];
const INITIAL: UsageBreakdownParams = {
  range: '30d',
  dimension: 'model',
  filters: clearUsageFilters(),
};

type ViewProps = ComponentProps<typeof UsageBreakdownView>;

function viewProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    scope: { kind: 'personal' },
    title: i18n.t('usage.breakdown.title'),
    range: '30d',
    onRangeChange: vi.fn<() => void>(),
    dimension: 'model',
    onDimensionChange: vi.fn<() => void>(),
    rows: ROWS,
    error: null,
    isFetching: false,
    onRetry: vi.fn<() => void>(),
    onExport: vi.fn<() => void>(),
    ...overrides,
  };
}

const type = (name: string) => (node: { type: unknown }) => Object.is(node.type, name);

function exportButton(renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']) {
  const header = renderer.root.find(type('ScreenHeader'));
  const element = header.props.headerRight as { props: Record<string, unknown> };
  return element.props;
}

beforeEach(() => {
  tableState.rows = undefined;
  tableState.error = null;
  tableState.isFetching = false;
  tableState.coverageStart = null;
  tableState.historyPartial = false;
  tableState.truncated = false;
  tableState.refetch.mockReset();
  tableState.calls = [];
  orgState.role = 'owner';
  orgState.organizationId = 'org-1';
  orgState.org = { organizationId: 'org-1' };
  personalOrganizations.data = [];
  personalOrganizations.isLoading = false;
  personalOrganizations.isError = false;
  personalOrganizations.isFetching = false;
  personalOrganizations.refetch.mockReset();
  orgWithMembersCalls.length = 0;
  exportState.exportUsageTableCsv.mockReset();
  exportState.exportUsageTableCsv.mockResolvedValue(undefined);
  toastState.success.mockReset();
  toastState.error.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('UsageBreakdownView states', () => {
  it('renders row skeletons while loading and disables export', async () => {
    const ui = await renderWithProviders(
      createElement(UsageBreakdownView, viewProps({ rows: undefined }))
    );
    expect(ui.renderer.root.findAll(type('RowSkeleton'))).toHaveLength(5);
    expect(ui.renderer.root.findAll(type('FlashList'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('EmptyState'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    expect(exportButton(ui.renderer).disabled).toBe(true);
    ui.unmount();
  });

  it('shows the empty state for an empty table', async () => {
    const ui = await renderWithProviders(
      createElement(UsageBreakdownView, viewProps({ rows: [] }))
    );
    expect(ui.renderer.root.findAll(type('EmptyState'))).toHaveLength(1);
    expect(ui.renderer.root.findAll(type('FlashList'))).toHaveLength(0);
    expect(exportButton(ui.renderer).disabled).toBe(true);
    ui.unmount();
  });

  it('shows a retryable query error instead of rows', async () => {
    const onRetry = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({
          rows: undefined,
          error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } },
          onRetry,
        })
      )
    );
    const error = ui.renderer.root.find(type('QueryError'));
    expect(error.props.variant).toBe('server');
    expect(error.props.onRetry).toBe(onRetry);
    expect(ui.renderer.root.findAll(type('RowSkeleton'))).toHaveLength(0);
    expect(exportButton(ui.renderer).disabled).toBe(true);
    ui.unmount();
  });
});

describe('UsageBreakdownView sorting and grouping', () => {
  it('sorts rows newest-first by default, immutably, and re-sorts by cost', async () => {
    const ui = await renderWithProviders(createElement(UsageBreakdownView, viewProps()));
    const titles = () =>
      ui.renderer.root.findAll(type('RowFrame')).map(frame => frame.props.title as string);
    expect(titles()).toEqual(['beta-model', 'alpha-model']);
    expect(exportButton(ui.renderer).disabled).toBe(false);

    const costSort = ui.renderer.root.find(
      node => Object.is(node.type, 'Button') && node.props.testID === 'usage-breakdown-sort-cost'
    );
    act(() => {
      (costSort.props.onPress as () => void)();
    });
    expect(titles()).toEqual(['alpha-model', 'beta-model']);

    act(() => {
      (costSort.props.onPress as () => void)();
    });
    expect(titles()).toEqual(['beta-model', 'alpha-model']);
    ui.unmount();
  });

  it('resets a dimension sort when grouping switches to none', async () => {
    function Harness() {
      const [dimension, setDimension] = useState<UsageBreakdownDimension>('model');
      return createElement(
        UsageBreakdownView,
        viewProps({ dimension, onDimensionChange: setDimension })
      );
    }
    const ui = await renderWithProviders(createElement(Harness));
    const titles = () =>
      ui.renderer.root.findAll(type('RowFrame')).map(frame => frame.props.title as string);
    const dimensionSort = ui.renderer.root.find(
      node =>
        Object.is(node.type, 'Button') && node.props.testID === 'usage-breakdown-sort-dimension'
    );
    act(() => {
      (dimensionSort.props.onPress as () => void)();
    });
    expect(titles()).toEqual(['alpha-model', 'beta-model']);

    const noneChip = ui.renderer.root.find(
      node =>
        Object.is(node.type, 'FilterChip') && node.props.testID === 'usage-breakdown-group-none'
    );
    act(() => {
      (noneChip.props.onPress as () => void)();
    });
    expect(ui.renderer.root.findAll(type('Button')).map(node => node.props.testID)).not.toContain(
      'usage-breakdown-sort-dimension'
    );
    expect(titles()).toEqual(['date:2026-12-18', 'date:2026-12-17']);
    ui.unmount();
  });

  it('sorts the dimension column by the labels the rows display', async () => {
    const userRows = [
      { ...OLDER, dimensions: { user: 'user-b' } },
      { ...NEWER, dimensions: { user: 'user-a' } },
    ];
    const ui = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({
          scope: { kind: 'organization', organizationId: 'org-1', orgWide: true },
          dimension: 'user',
          rows: userRows,
          userLabels: new Map([
            ['user-b', 'ada@example.com'],
            ['user-a', 'zoe@example.com'],
          ]),
        })
      )
    );
    const titles = () =>
      ui.renderer.root.findAll(type('RowFrame')).map(frame => frame.props.title as string);
    const dimensionSort = ui.renderer.root.find(
      node =>
        Object.is(node.type, 'Button') && node.props.testID === 'usage-breakdown-sort-dimension'
    );
    act(() => {
      (dimensionSort.props.onPress as () => void)();
    });
    expect(titles()).toEqual(['ada@example.com', 'zoe@example.com']);
    ui.unmount();
  });

  it('calls the export handler when pressed', async () => {
    const onExport = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(UsageBreakdownView, viewProps({ onExport }))
    );
    const button = exportButton(ui.renderer);
    expect(button.accessibilityLabel).toBe(i18n.t('usage.breakdown.exportA11y'));
    act(() => {
      (button.onPress as () => void)();
    });
    expect(onExport).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('surfaces history and truncation notices for unbuilt or capped data', async () => {
    const partial = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({
          rows: [],
          historyPartial: true,
          coverageStart: '2026-11-10T14:00:00.000Z',
          truncated: true,
        })
      )
    );
    const partialText = partial.renderer.root
      .findAll(type('Text'))
      .map(node => node.props.children);
    expect(partialText).toContain(
      i18n.t('usage.historyPartialNotice', { date: 'date:2026-11-10' })
    );
    expect(partialText).toContain(i18n.t('common.truncated'));
    partial.unmount();

    const failed = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({
          error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } },
          truncated: true,
        })
      )
    );
    const failedText = failed.renderer.root.findAll(type('Text')).map(node => node.props.children);
    expect(failedText).not.toContain(i18n.t('common.truncated'));
    failed.unmount();

    const notBuilt = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({ rows: [], historyPartial: true, coverageStart: null })
      )
    );
    const notBuiltText = notBuilt.renderer.root
      .findAll(type('Text'))
      .map(node => node.props.children);
    expect(notBuiltText).toContain(i18n.t('usage.historyNotBuiltNotice'));
    notBuilt.unmount();
  });

  it('announces the group-by chips as a tablist', async () => {
    const ui = await renderWithProviders(createElement(UsageBreakdownView, viewProps()));
    const groupScroller = ui.renderer.root
      .findAll(type('ScrollView'))
      .find(
        node =>
          node.props.accessibilityRole === 'tablist' &&
          node.props.accessibilityLabel === i18n.t('usage.breakdown.groupBy')
      );
    expect(groupScroller?.props.accessibilityLabel).toBe(i18n.t('usage.breakdown.groupBy'));
    const chips = ui.renderer.root.findAll(type('FilterChip'));
    for (const chip of chips) {
      const chipProps = chip.props as {
        accessibilityState?: { selected?: unknown };
        role?: unknown;
      };
      expect(typeof chipProps.accessibilityState?.selected).toBe('boolean');
      expect(chipProps.role).toBe('button');
    }
    ui.unmount();
  });

  it('reserves bottom and side safe areas around the table and controls', async () => {
    const ui = await renderWithProviders(createElement(UsageBreakdownView, viewProps()));
    const list = ui.renderer.root.find(type('FlashList'));
    const listProps = list.props as {
      style: unknown;
      ListFooterComponent?: { props: { style: unknown } };
    };
    expect(listProps.style).toEqual([{ flex: 1 }, { marginLeft: 12, marginRight: 12 }]);
    expect(listProps.ListFooterComponent?.props.style).toEqual({ height: 48 });
    expect(
      ui.renderer.root
        .findAll(type('View'))
        .some(
          node =>
            (node.props.style as { paddingLeft?: number; paddingRight?: number } | undefined)
              ?.paddingLeft === 12 &&
            (node.props.style as { paddingLeft?: number; paddingRight?: number } | undefined)
              ?.paddingRight === 12
        )
    ).toBe(true);
    ui.unmount();
  });
});

describe('UsageBreakdownScreen connected export and scope', () => {
  it('preserves personal membership, all-usage and removed selections', async () => {
    personalOrganizations.data = [{ organizationId: 'org-1', organizationName: 'Acme' }];
    const initial: UsageBreakdownParams = {
      range: '30d',
      dimension: 'model',
      filters: clearUsageFilters(),
      scope: 'org-1',
    };
    const membership = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-1',
    });
    membership.unmount();

    tableState.calls = [];
    const allUsage = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, {
        initial: { ...initial, scope: 'all-usage' },
      })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({ kind: 'personal', includeOrgs: true });
    allUsage.unmount();

    tableState.calls = [];
    const removed = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, {
        initial: { ...initial, scope: 'org-removed' },
      })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({ kind: 'personal' });
    removed.unmount();
  });

  it('gates deep-linked organization scopes on the membership list settling', async () => {
    const initial: UsageBreakdownParams = {
      range: '30d',
      dimension: 'model',
      filters: clearUsageFilters(),
      scope: 'org-1',
    };
    personalOrganizations.data = undefined;
    personalOrganizations.isLoading = true;
    const pending = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls).toHaveLength(0);
    expect(pending.renderer.root.findAll(type('ActivityIndicator'))).toHaveLength(1);
    expect(pending.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    pending.unmount();

    personalOrganizations.isLoading = false;
    personalOrganizations.isError = true;
    personalOrganizations.isFetching = true;
    const failed = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls).toHaveLength(0);
    const error = failed.renderer.root.find(type('QueryError'));
    expect(error.props.title).toBe(i18n.t('organization.boundary.loadErrorTitle'));
    expect(error.props.message).toBe(i18n.t('organization.boundary.loadErrorMessage'));
    expect(error.props.isRetrying).toBe(true);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(personalOrganizations.refetch).toHaveBeenCalledTimes(1);
    failed.unmount();

    personalOrganizations.isError = false;
    personalOrganizations.isFetching = false;
    personalOrganizations.data = [{ organizationId: 'org-1', organizationName: 'Acme' }];
    const loaded = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-1',
    });
    loaded.unmount();
  });

  it('loads all-usage breakdown without waiting for memberships to settle', async () => {
    const initial: UsageBreakdownParams = {
      range: '30d',
      dimension: 'model',
      filters: clearUsageFilters(),
      scope: 'all-usage',
    };

    personalOrganizations.data = undefined;
    personalOrganizations.isLoading = true;
    const pending = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({ kind: 'personal', includeOrgs: true });
    expect(pending.renderer.root.findAll(type('ActivityIndicator'))).toHaveLength(0);
    expect(pending.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    pending.unmount();

    tableState.calls = [];
    personalOrganizations.isLoading = false;
    personalOrganizations.isError = true;
    personalOrganizations.isFetching = true;
    const failed = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({ kind: 'personal', includeOrgs: true });
    expect(personalOrganizations.refetch).not.toHaveBeenCalled();
    expect(failed.renderer.root.findAll(type('ActivityIndicator'))).toHaveLength(0);
    expect(failed.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    failed.unmount();
  });

  it('prefers cached memberships when a background membership refetch fails', async () => {
    const initial: UsageBreakdownParams = {
      range: '30d',
      dimension: 'model',
      filters: clearUsageFilters(),
      scope: 'org-1',
    };
    personalOrganizations.data = [{ organizationId: 'org-1', organizationName: 'Acme' }];
    personalOrganizations.isError = true;
    personalOrganizations.isFetching = true;
    const cached = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(cached.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-1',
    });
    cached.unmount();
  });

  it('resolves admin organization, child and all-organizations breakdown scopes', async () => {
    tableState.rows = ROWS;
    orgState.role = 'owner';
    orgState.organizationId = 'org-1';
    orgState.org = {
      organizationId: 'org-1',
      organizationName: 'Acme',
      inheritedChildren: [
        { organizationId: 'org-child', organizationName: 'Acme Child', role: 'owner' },
      ],
    };
    const base: UsageBreakdownParams = {
      range: '30d',
      dimension: 'model',
      filters: clearUsageFilters(),
    };

    const self = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial: { ...base, scope: 'self' } })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: false,
    });
    self.unmount();

    tableState.calls = [];
    const child = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, {
        initial: { ...base, scope: 'org-child' },
      })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'organization',
      organizationId: 'org-child',
      orgWide: true,
    });
    child.unmount();

    tableState.calls = [];
    const unknown = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, {
        initial: { ...base, scope: 'org-unknown' },
      })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: true,
    });
    unknown.unmount();

    tableState.calls = [];
    orgWithMembersCalls.length = 0;
    const userFilters = addUsageFilter(clearUsageFilters(), 'user', 'include', 'user-a');
    const allOrganizations = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, {
        initial: {
          range: '30d',
          dimension: 'user',
          filters: userFilters,
          scope: 'all-orgs',
        },
      })
    );
    expect(tableState.calls.at(-1)?.[0]).toEqual({
      kind: 'all-organizations',
      organizationIds: ['org-1', 'org-child'],
    });
    expect(tableState.calls.at(-1)?.[2]).toBe('none');
    expect(tableState.calls.at(-1)?.[3]).toEqual(clearUsageUserFilters(userFilters));
    expect(orgWithMembersCalls.every(id => id === null)).toBe(true);
    expect(
      allOrganizations.renderer.root.findAll(
        node =>
          Object.is(node.type, 'FilterChip') && node.props.testID === 'usage-breakdown-group-user'
      )
    ).toHaveLength(0);
    allOrganizations.unmount();
  });

  it('clamps non-admin all-organizations and child requests to self in the page organization', async () => {
    tableState.rows = ROWS;
    orgState.role = 'member';
    orgState.organizationId = 'org-1';
    orgState.org = {
      organizationId: 'org-1',
      organizationName: 'Acme',
      inheritedChildren: [
        { organizationId: 'org-child', organizationName: 'Acme Child', role: 'owner' },
      ],
    };
    const filters = addUsageFilter(clearUsageFilters(), 'user', 'include', 'user-a');
    const assertClampedScope = async (scope: string) => {
      tableState.calls = [];
      orgWithMembersCalls.length = 0;
      const ui = await renderWithProviders(
        createElement(OrganizationUsageBreakdownScreen, {
          initial: { range: '30d', dimension: 'user', filters, scope },
        })
      );
      expect(tableState.calls.at(-1)?.[0]).toEqual({
        kind: 'organization',
        organizationId: 'org-1',
        orgWide: false,
      });
      expect(tableState.calls.at(-1)?.[2]).toBe('none');
      const lastFilters = tableState.calls.at(-1)?.[3] as { userIds: string[] } | undefined;
      expect(lastFilters?.userIds).toEqual([]);
      expect(orgWithMembersCalls.every(id => id === null)).toBe(true);
      ui.unmount();
    };
    await assertClampedScope('all-orgs');
    await assertClampedScope('org-child');
  });

  it('forwards the preserved range and dimension filters to the query and range control', async () => {
    const filters = addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model');
    const initial: UsageBreakdownParams = { range: '7d', dimension: 'none', filters };
    const ui = await renderWithProviders(createElement(PersonalUsageBreakdownScreen, { initial }));
    expect(tableState.calls.at(-1)).toEqual([{ kind: 'personal' }, '7d', 'none', filters]);
    const rangeChip = ui.renderer.root.find(
      node => Object.is(node.type, 'FilterChip') && node.props.testID === 'usage-range-90d'
    );
    act(() => {
      (rangeChip.props.onPress as () => void)();
    });
    expect(tableState.calls.at(-1)).toEqual([{ kind: 'personal' }, '90d', 'none', filters]);
    const periodChips = ui.renderer.root.findAll(
      node =>
        Object.is(node.type, 'FilterChip') && String(node.props.testID).startsWith('usage-range-')
    );
    expect(periodChips.map(chip => chip.props.testID)).toEqual([
      'usage-range-today',
      'usage-range-yesterday',
      'usage-range-7d',
      'usage-range-30d',
      'usage-range-90d',
      'usage-range-1y',
    ]);
    ui.unmount();
  });

  it('shows inherited active filters and clears them', async () => {
    tableState.rows = ROWS;
    const filters = addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model');
    const initial: UsageBreakdownParams = { range: '30d', dimension: 'model', filters };
    const ui = await renderWithProviders(createElement(PersonalUsageBreakdownScreen, { initial }));
    expect(
      ui.renderer.root.find(
        node =>
          Object.is(node.type, 'Button') &&
          node.props.testID === 'usage-filter-chip-model-include-acme/model'
      )
    ).toBeDefined();
    expect(tableState.calls.at(-1)?.[3]).toEqual(filters);
    const clear = ui.renderer.root.find(
      node => Object.is(node.type, 'Button') && node.props.testID === 'usage-clear-filters'
    );
    act(() => {
      (clear.props.onPress as () => void)();
    });
    expect(tableState.calls.at(-1)?.[3]).toEqual(clearUsageFilters());
    ui.unmount();
  });

  it('removes one active filter chip without clearing the others', async () => {
    tableState.rows = ROWS;
    const filters = addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model'),
      'model',
      'include',
      'beta/model'
    );
    const initial: UsageBreakdownParams = { range: '30d', dimension: 'model', filters };
    const ui = await renderWithProviders(createElement(PersonalUsageBreakdownScreen, { initial }));
    const chip = ui.renderer.root.find(
      node =>
        Object.is(node.type, 'Button') &&
        node.props.testID === 'usage-filter-chip-model-include-acme/model'
    );
    act(() => {
      (chip.props.onPress as () => void)();
    });
    expect(tableState.calls.at(-1)?.[3]).toEqual(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'beta/model')
    );
    ui.unmount();
  });

  it('loads member labels for an org-wide user filter outside the user grouping', async () => {
    tableState.rows = ROWS;
    const filters = addUsageFilter(clearUsageFilters(), 'user', 'include', 'user-a');
    const initial: UsageBreakdownParams = { range: '30d', dimension: 'model', filters };
    const ui = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial })
    );
    expect(orgWithMembersCalls.at(-1)).toBe('org-1');
    expect(tableState.calls.at(-1)?.[3]).toEqual(filters);
    ui.unmount();
  });

  it('guards against concurrent exports and settles on success', async () => {
    tableState.rows = ROWS;
    let resolveExport: () => void = () => undefined;
    exportState.exportUsageTableCsv.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          resolveExport = () => {
            resolve(undefined);
          };
        })
    );
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    const first = exportButton(ui.renderer);
    await act(async () => {
      (first.onPress as () => void)();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);

    const second = exportButton(ui.renderer);
    await act(async () => {
      (second.onPress as () => void)();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);
    expect(exportState.exportUsageTableCsv.mock.calls[0]?.[0]).toMatchObject({
      rows: ROWS,
      groupBy: ['model'],
      granularity: 'day',
      range: '30d',
    });

    await act(async () => {
      resolveExport();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => toastState.success.mock.calls.length === 1);
    expect(toastState.success).toHaveBeenCalledWith(i18n.t('usage.breakdown.exportSuccess'));
    ui.unmount();
  });

  it('settles without a toast when an account change cancels the export', async () => {
    tableState.rows = ROWS;
    exportState.exportUsageTableCsv.mockResolvedValueOnce('cancelled');
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);
    expect(toastState.success).not.toHaveBeenCalled();
    expect(toastState.error).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('surfaces localized toast feedback and settles on failure', async () => {
    tableState.rows = ROWS;
    exportState.exportUsageTableCsv.mockRejectedValueOnce(new Error('boom'));
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => toastState.error.mock.calls.length === 1);
    expect(toastState.error).toHaveBeenCalledWith(i18n.t('usage.breakdown.exportFailed'));

    exportState.exportUsageTableCsv.mockResolvedValueOnce(undefined);
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => toastState.success.mock.calls.length === 1);
    ui.unmount();
  });

  it('uses the unavailable copy for a device without sharing', async () => {
    tableState.rows = ROWS;
    exportState.exportUsageTableCsv.mockRejectedValueOnce({ reason: 'sharing-unavailable' });
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => toastState.error.mock.calls.length === 1);
    expect(toastState.error).toHaveBeenCalledWith(i18n.t('usage.breakdown.exportUnavailable'));
    ui.unmount();
  });

  it('suppresses the success toast when the export resolves after the screen unmounts', async () => {
    tableState.rows = ROWS;
    let resolveExport: () => void = () => undefined;
    exportState.exportUsageTableCsv.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          resolveExport = () => {
            resolve(undefined);
          };
        })
    );
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);
    ui.unmount();
    await act(async () => {
      resolveExport();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toastState.success).not.toHaveBeenCalled();
    expect(toastState.error).not.toHaveBeenCalled();
  });

  it('suppresses the error toast when the export rejects after the screen unmounts', async () => {
    tableState.rows = ROWS;
    let rejectExport: (error: Error) => void = () => undefined;
    exportState.exportUsageTableCsv.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          rejectExport = error => {
            reject(error);
          };
        })
    );
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);
    ui.unmount();
    await act(async () => {
      rejectExport(new Error('boom'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toastState.error).not.toHaveBeenCalled();
    expect(toastState.success).not.toHaveBeenCalled();
  });

  it('suppresses the sharing-unavailable error toast when it rejects after unmount', async () => {
    tableState.rows = ROWS;
    let rejectExport: (error: Error) => void = () => undefined;
    exportState.exportUsageTableCsv.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          rejectExport = error => {
            reject(error);
          };
        })
    );
    const ui = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial: INITIAL })
    );
    await act(async () => {
      (exportButton(ui.renderer).onPress as () => void)();
      await Promise.resolve();
    });
    expect(exportState.exportUsageTableCsv).toHaveBeenCalledTimes(1);
    ui.unmount();
    await act(async () => {
      rejectExport(
        Object.assign(new Error('sharing-unavailable'), { reason: 'sharing-unavailable' })
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toastState.error).not.toHaveBeenCalled();
    expect(toastState.success).not.toHaveBeenCalled();
  });

  it('only offers the user grouping to an organization-wide reader', async () => {
    tableState.rows = [];
    const initial: UsageBreakdownParams = {
      range: '30d',
      dimension: 'none',
      filters: clearUsageFilters(),
    };
    orgState.role = 'member';
    const member = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial })
    );
    const memberChips = member.renderer.root
      .findAll(type('FilterChip'))
      .map(node => node.props.testID as string);
    expect(memberChips).not.toContain('usage-breakdown-group-user');
    member.unmount();

    orgState.role = 'owner';
    const owner = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial })
    );
    const ownerChips = owner.renderer.root
      .findAll(type('FilterChip'))
      .map(node => node.props.testID as string);
    expect(ownerChips).toContain('usage-breakdown-group-user');
    owner.unmount();
  });

  it('clears prior organization user filters synchronously when switching org-wide scopes', async () => {
    tableState.rows = ROWS;
    const filters = addUsageFilter(
      addUsageFilter(
        addUsageFilter(clearUsageFilters(), 'user', 'include', 'user-1'),
        'user',
        'exclude',
        'user-2'
      ),
      'model',
      'include',
      'acme/model'
    );
    const initial: UsageBreakdownParams = { range: '30d', dimension: 'model', filters };
    const ui = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)).toEqual([
      { kind: 'organization', organizationId: 'org-1', orgWide: true },
      '30d',
      'model',
      filters,
    ]);
    expect(orgWithMembersCalls.at(-1)).toBe('org-1');

    const tableCallCount = tableState.calls.length;
    const memberCallCount = orgWithMembersCalls.length;
    orgState.organizationId = 'org-2';
    orgState.org = { organizationId: 'org-2' };
    act(() => {
      ui.renderer.update(
        createElement(
          QueryClientProvider,
          { client: ui.queryClient },
          createElement(OrganizationUsageBreakdownScreen, { initial })
        )
      );
    });

    const expectedFilters = clearUsageUserFilters(filters);
    const transitionCalls = tableState.calls.slice(tableCallCount);
    expect(transitionCalls.length).toBeGreaterThan(0);
    for (const call of transitionCalls) {
      expect(call).toEqual([
        { kind: 'organization', organizationId: 'org-2', orgWide: true },
        '30d',
        'model',
        expectedFilters,
      ]);
    }
    const transitionMemberCalls = orgWithMembersCalls.slice(memberCallCount);
    expect(transitionMemberCalls.length).toBeGreaterThan(0);
    expect(transitionMemberCalls).not.toContain('org-2');
    expect(transitionMemberCalls).not.toContain('org-1');
    ui.unmount();
  });

  it('strips deep-linked user filters, clamps grouping, and skips member fetches for restricted scopes', async () => {
    tableState.rows = ROWS;
    const filters = addUsageFilter(
      addUsageFilter(
        addUsageFilter(clearUsageFilters(), 'user', 'include', 'user-1'),
        'user',
        'exclude',
        'user-2'
      ),
      'model',
      'include',
      'acme/model'
    );
    const initial: UsageBreakdownParams = { range: '30d', dimension: 'user', filters };
    const expectedFilters = clearUsageUserFilters(filters);

    orgState.role = 'member';
    const member = await renderWithProviders(
      createElement(OrganizationUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)).toEqual([
      { kind: 'organization', organizationId: 'org-1', orgWide: false },
      '30d',
      'none',
      expectedFilters,
    ]);
    expect(orgWithMembersCalls.every(id => id === null)).toBe(true);
    expect(orgWithMembersCalls.length).toBeGreaterThan(0);
    member.unmount();

    tableState.calls = [];
    orgWithMembersCalls.length = 0;
    const personal = await renderWithProviders(
      createElement(PersonalUsageBreakdownScreen, { initial })
    );
    expect(tableState.calls.at(-1)).toEqual([{ kind: 'personal' }, '30d', 'none', expectedFilters]);
    expect(orgWithMembersCalls.every(id => id === null)).toBe(true);
    expect(orgWithMembersCalls.length).toBeGreaterThan(0);
    personal.unmount();
  });
});

describe('UsageBreakdownView terminal errors', () => {
  it('renders terminal errors without retry, overrides stale rows, disables export, and suppresses notices', async () => {
    const ui = await renderWithProviders(
      createElement(
        UsageBreakdownView,
        viewProps({
          rows: ROWS,
          error: { data: { code: 'BAD_REQUEST', message: 'invalid input' } },
          isFetching: true,
          historyPartial: true,
          coverageStart: '2026-11-10T14:00:00.000Z',
          truncated: true,
        })
      )
    );
    const error = ui.renderer.root.find(type('QueryError'));
    expect(error.props.variant).toBe('not-found');
    expect(error.props.onRetry).toBeUndefined();
    expect(ui.renderer.root.findAll(type('FlashList'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('RowFrame'))).toHaveLength(0);
    expect(exportButton(ui.renderer).disabled).toBe(true);
    const text = ui.renderer.root.findAll(type('Text')).map(node => node.props.children);
    expect(text).not.toContain(i18n.t('usage.historyPartialNotice', { date: 'date:2026-11-10' }));
    expect(text).not.toContain(i18n.t('common.truncated'));
    ui.unmount();
  });
});
