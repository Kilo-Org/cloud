/* eslint-disable max-lines -- loading, empty, error, unavailable, timeline, distribution and sheet states share one suite */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type AIAdoptionTimeseries } from './ai-adoption-data';
import { AIAdoptionSection, AIAdoptionView } from './ai-adoption-section';

const hook = vi.hoisted(() => ({
  result: {
    data: undefined as unknown,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
  calls: [] as unknown[][],
}));

vi.mock('@/lib/hooks/use-ai-adoption', () => ({
  useAIAdoption: (...args: unknown[]) => {
    hook.calls.push(args);
    return hook.result;
  },
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SegmentedControl: 'SegmentedControl',
  SEGMENTED_FRAME_HEIGHT_CLASS: '',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({
  AlertTriangle: 'AlertTriangle',
  Layers: 'Layers',
  LineChart: 'LineChart',
  Minus: 'Minus',
  RotateCcw: 'RotateCcw',
  Target: 'Target',
  TrendingDown: 'TrendingDown',
  TrendingUp: 'TrendingUp',
  Users: 'Users',
  Zap: 'Zap',
}));
vi.mock('@/lib/format', () => ({
  UNMEASURED_VALUE: '—',
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: (value: number, _locale: string, options?: Intl.NumberFormatOptions) =>
    new Intl.NumberFormat('en', options).format(value),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: '#cc0000',
    warn: '#aa7700',
    info: '#1155cc',
    good: '#228855',
    primary: '#445500',
    mutedForeground: '#888888',
    ringTrack: '#dddddd',
  }),
}));

function point(
  day: string,
  ...[frequency, depth, coverage]: [number | null, number | null, number | null]
): AIAdoptionTimeseries['timeseries'][number] {
  return { datetime: `${day}T00:00:00.000Z`, frequency, depth, coverage };
}

function makeTimeseries(overrides: Partial<AIAdoptionTimeseries> = {}): AIAdoptionTimeseries {
  return {
    timeseries: [point('2026-12-01', 28, 30, 12), point('2026-12-02', 38, 40, 20)],
    weeklyTrends: null,
    userScores: [],
    isNewOrganization: false,
    unavailable: false,
    ...overrides,
  };
}

function seededWeek(): AIAdoptionTimeseries {
  return makeTimeseries({
    timeseries: [
      point('2026-12-01', 10, 10, 5),
      point('2026-12-02', 12, 12, 6),
      point('2026-12-03', 14, 14, 7),
      point('2026-12-04', 16, 16, 8),
      point('2026-12-05', 18, 18, 9),
      point('2026-12-06', 20, 20, 10),
      point('2026-12-07', 28, 30, 12),
      point('2026-12-08', null, null, null),
    ],
    weeklyTrends: {
      frequency: { change: 8.2, trend: 'up' },
      depth: { change: 2.4, trend: 'up' },
      coverage: { change: 0.4, trend: 'neutral' },
      total: { change: -1.5, trend: 'down' },
    },
  });
}

function texts(renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']) {
  return renderer.root.findAllByType('Text').map(node => node.props.children);
}

function renderSection() {
  return renderWithProviders(
    createElement(AIAdoptionSection, { organizationId: 'org-1', range: '30d' })
  );
}

beforeEach(() => {
  hook.calls = [];
  hook.result = {
    data: undefined,
    error: null,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('AIAdoptionSection states', () => {
  it('shows keeping-geometry skeletons while the first read is pending', async () => {
    const ui = await renderSection();

    expect(hook.calls).toEqual([['org-1', '30d']]);
    expect(ui.renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(ui.renderer.root.findAllByType('SectionHeaderSkeleton')).toHaveLength(1);
    expect(ui.renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    expect(ui.renderer.root.findAllByType('QueryError')).toHaveLength(0);
    ui.unmount();
  });

  it('maps retryable and terminal read failures to QueryError with the right retry behavior', async () => {
    hook.result.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } };
    const retryable = await renderSection();
    const retryError = retryable.renderer.root.findAllByType('QueryError')[0];
    expect(retryError?.props.variant).toBe('server');
    expect(retryError?.props.onRetry).toBe(hook.result.refetch);
    retryable.unmount();

    hook.result.error = { data: { code: 'FORBIDDEN', message: 'denied' } };
    const terminal = await renderSection();
    const terminalError = terminal.renderer.root.findAllByType('QueryError')[0];
    expect(terminalError?.props.variant).toBe('permission');
    expect(terminalError?.props.onRetry).toBeUndefined();
    terminal.unmount();
  });

  it('shows an unavailable state whose retry action calls the query again', async () => {
    hook.result.data = makeTimeseries({ unavailable: true, timeseries: [], userScores: [] });
    const ui = await renderSection();

    const empty = ui.renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('usage.aiAdoption.unavailableTitle'));
    const action = empty?.props.action as
      | { props: { label: string; onPress: () => void } }
      | undefined;
    expect(action?.props.label).toBe(i18n.t('common.retry'));
    expect(ui.renderer.root.findAllByType('QueryError')).toHaveLength(0);
    act(() => {
      action?.props.onPress();
    });
    expect(hook.result.refetch).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('shows the new-organization state before any report data exists', async () => {
    hook.result.data = makeTimeseries({
      timeseries: [],
      userScores: [],
      isNewOrganization: true,
    });
    const ui = await renderSection();

    const empty = ui.renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('usage.aiAdoption.newOrgTitle'));
    expect(ui.renderer.root.findAllByType('SegmentedControl')).toHaveLength(0);
    ui.unmount();
  });

  it('shows a no-activity state for a range of null-score days', async () => {
    hook.result.data = makeTimeseries({
      timeseries: [point('2026-12-01', null, null, null)],
    });
    const ui = await renderSection();

    const empty = ui.renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('usage.aiAdoption.noActivityTitle'));
    ui.unmount();
  });

  it('keeps the latest scored day when trailing days have no activity', async () => {
    hook.result.data = makeTimeseries({
      timeseries: [
        point('2026-12-01', 20, 20, 10),
        point('2026-12-02', 28, 30, 12),
        point('2026-12-03', null, null, null),
      ],
    });
    const ui = await renderSection();

    expect(texts(ui.renderer)).toContain('70%');
    expect(ui.renderer.root.findAllByType('Svg').length).toBeGreaterThan(0);
    expect(ui.renderer.root.findAllByType('Rect').length).toBeGreaterThan(0);
    ui.unmount();
  });

  it('keeps loaded data visible when a refresh fails and offers a retry', async () => {
    hook.result.data = makeTimeseries();
    hook.result.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'refresh failed' } };
    const ui = await renderSection();

    const queryError = ui.renderer.root.findAllByType('QueryError')[0];
    expect(queryError?.props.variant).toBe('server');
    expect(queryError?.props.onRetry).toBe(hook.result.refetch);
    expect(texts(ui.renderer)).toContain('98%');
    expect(ui.renderer.root.findAllByType('Svg').length).toBeGreaterThan(0);
    ui.unmount();
  });
});

describe('AIAdoptionSection timeline and detail sheet', () => {
  it('shows weekly trend tiles and opens the metric detail sheet with a close header', async () => {
    hook.result.data = seededWeek();
    const ui = await renderSection();

    const trendSection = ui.renderer.root.findAllByType('Section')[0];
    expect(trendSection?.props.label).toBe(i18n.t('usage.aiAdoption.weeklyTrends'));
    const pressables = ui.renderer.root.findAllByType('Pressable');
    expect(pressables).toHaveLength(3);
    const frequencyOpenLabel = i18n.t('usage.aiAdoption.openMetric', {
      metric: i18n.t('usage.aiAdoption.frequency'),
    });
    const frequencyTile = pressables.find(
      node =>
        typeof node.props.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.startsWith(frequencyOpenLabel)
    );
    if (frequencyTile === undefined) {
      throw new Error('frequency tile not found');
    }
    expect(frequencyTile.props.accessibilityLabel).toContain('+8.2%');
    expect(frequencyTile.props.accessibilityLabel).not.toContain('↑');
    expect(frequencyTile.props.accessibilityLabel).not.toContain('score over time');
    expect(frequencyTile.props.accessibilityHint).toBe(
      i18n.t('usage.aiAdoption.frequencyDescription')
    );
    const totalTile = ui.renderer.root
      .findAllByType('View')
      .find(
        node =>
          typeof node.props.accessibilityLabel === 'string' &&
          node.props.accessibilityLabel.startsWith(i18n.t('usage.aiAdoption.total'))
      );
    expect(totalTile?.props.accessibilityLabel).toContain('-1.5%');
    expect(totalTile?.props.accessibilityLabel).not.toContain('↓');
    expect(totalTile?.props.accessibilityHint).toBe(i18n.t('usage.aiAdoption.totalDescription'));
    act(() => {
      (frequencyTile.props.onPress as () => void)();
    });

    const sheet = ui.renderer.root.findAllByType('Sheet')[0];
    expect(sheet?.props.visible).toBe(true);
    expect(sheet?.props.dismissGestures).toBe(false);
    const header = ui.renderer.root.findAllByType('SheetHeader')[0];
    expect(header?.props.title).toBe(i18n.t('usage.aiAdoption.metric.frequency.title'));
    expect(header?.props.variant).toBe('close');
    expect(header?.props.topInset).toBe('never');
    expect(header?.props.underHandle).toBe(true);
    expect(ui.renderer.root.findAllByType('ScrollView').length).toBeGreaterThan(0);
    const expectedTrendLabel = i18n.t('usage.aiAdoption.metricTrendA11y', {
      metric: i18n.t('usage.aiAdoption.frequency'),
    });
    const trendChart = ui.renderer.root
      .findAllByType('Card')
      .find(node => node.props.accessibilityLabel === expectedTrendLabel);
    expect(trendChart).toBeDefined();
    ui.unmount();
  });
});

describe('AIAdoptionSection distribution', () => {
  it('lists anonymized user scores in descending order without mutating cached data', async () => {
    const userScores = [
      { frequency: 10, depth: 10, coverage: 5, total: 25 },
      { frequency: 28, depth: 30, coverage: 12, total: 70 },
    ];
    const data = makeTimeseries({ userScores });
    const ui = await renderWithProviders(
      createElement(AIAdoptionView, {
        data,
        error: null,
        isFetching: false,
        onRetry: vi.fn<() => void>(),
        initialTab: 'distribution',
      })
    );

    const rows = ui.renderer.root.findAllByType('RowFrame');
    expect(rows.map(row => row.props.title)).toEqual([
      i18n.t('usage.aiAdoption.userLabel', { index: 1 }),
      i18n.t('usage.aiAdoption.userLabel', { index: 2 }),
    ]);
    expect(rows[0]?.props.trailing).toEqual({ kind: 'value', text: '70%', face: 'numeric' });
    expect(userScores.map(score => score.total)).toEqual([25, 70]);
    const distributionCard = ui.renderer.root
      .findAllByType('Card')
      .find(node => node.props.accessibilityLabel === i18n.t('usage.aiAdoption.distributionA11y'));
    expect(distributionCard).toBeDefined();
    expect(texts(ui.renderer)).toContain(i18n.t('usage.aiAdoption.scoreDistributionTitle'));
    expect(texts(ui.renderer)).toContain(i18n.t('usage.aiAdoption.axisUsers'));
    expect(texts(ui.renderer)).toContain(i18n.t('usage.aiAdoption.axisScore'));
    expect(texts(ui.renderer)).toContain(i18n.t('usage.aiAdoption.scoreBandHigh'));
    expect(rows[0]?.props.accessibilityLabel).toContain('Frequency 28');
    expect(rows[0]?.props.accessibilityLabel).toContain('Depth 30');
    expect(rows[0]?.props.accessibilityLabel).toContain('Coverage 12');
    ui.unmount();
  });

  it('uses the exact half tick for an odd histogram peak', async () => {
    const data = makeTimeseries({
      userScores: [
        { frequency: 1, depth: 1, coverage: 1, total: 10 },
        { frequency: 1, depth: 1, coverage: 2, total: 12 },
        { frequency: 1, depth: 1, coverage: 3, total: 14 },
        { frequency: 2, depth: 2, coverage: 2, total: 20 },
      ],
    });
    const ui = await renderWithProviders(
      createElement(AIAdoptionView, {
        data,
        error: null,
        isFetching: false,
        onRetry: vi.fn<() => void>(),
        initialTab: 'distribution',
      })
    );

    expect(texts(ui.renderer)).toEqual(expect.arrayContaining(['3', '1.5', '0']));
    ui.unmount();
  });
});
