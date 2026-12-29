import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type UsageTimeseries } from '@/lib/hooks/use-usage-analytics';
import { act, TestRenderer } from '@/test/renderer';

import { UsageTrendChart } from './usage-trend-chart';

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));
const retry = vi.hoisted(() => vi.fn());

const THEME = {
  primary: '#111111',
  selection: '#222222',
  info: '#333333',
  good: '#444444',
  warn: '#555555',
  destructive: '#666666',
  agentYuki: '#777777',
  agentCloud: '#888888',
  agentCoral: '#999999',
  agentSky: '#aaaaaa',
  agentKilocode: '#bbbbbb',
  rowHoney: '#010101',
  rowPine: '#020202',
  ink2: '#030303',
  rowSage: '#cccccc',
  mutedForeground: '#dddddd',
  ringTrack: '#eeeeee',
} as const;
const THEME_VALUES = new Set<string>(Object.values(THEME));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('react-native-svg', () => ({
  Circle: 'Circle',
  Polyline: 'Polyline',
  Rect: 'Rect',
  default: 'Svg',
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ LineChart: 'LineChart' }));
vi.mock('@/components/usage/usage-bar-chart', () => ({ UsageBarChart: 'UsageBarChart' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => THEME }));

const WINDOW = {
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: '2026-12-03T00:00:00.000Z',
};

function series(
  points: { datetime: string; value: number; label?: string }[],
  granularity: 'hour' | 'day' | 'week' | 'month' = 'day'
): UsageTimeseries {
  return { timeseries: points, effectiveGranularity: granularity };
}

type ChartProps = Parameters<typeof UsageTrendChart>[0];

function mount(overrides: Partial<ChartProps> = {}): TestRenderer.ReactTestRenderer {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  const props: ChartProps = {
    data: series([]),
    metric: 'cost',
    costSource: 'cost',
    granularity: 'day',
    period: '30d',
    window: WINDOW,
    splitBy: 'none',
    loading: false,
    error: null,
    onRetry: () => {
      retry();
    },
    accessibilityLabel: 'Usage trend',
    ...overrides,
  };
  act(() => {
    rendererRef.current = TestRenderer.create(createElement(UsageTrendChart, props));
  });
  const renderer = rendererRef.current;
  if (renderer === undefined) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

afterEach(() => {
  layoutDirection.isRTL = false;
  retry.mockReset();
});

describe('UsageTrendChart states', () => {
  it('keeps the plot frame with a flat skeleton placeholder while loading', () => {
    const renderer = mount({ data: undefined, loading: true });
    expect(renderer.root.findAllByType('Card')).toHaveLength(1);
    const skeletons = renderer.root.findAllByType('Skeleton');
    expect(skeletons).toHaveLength(1);
    expect(String(skeletons[0]?.props.className)).toContain('h-32');
    expect(String(skeletons[0]?.props.className)).toContain('w-full');
    renderer.unmount();
  });

  it('renders the empty state when the series has no buckets', () => {
    const renderer = mount({ data: series([]) });
    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('usage.emptyTitle'));
    expect(empty.props.icon).toBe('LineChart');
    renderer.unmount();
  });

  it('renders the error state and retries', () => {
    const error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'down' } };
    const renderer = mount({ data: undefined, error });
    const view = renderer.root.findByType('QueryError');
    expect(view.props.variant).toBe('server');
    act(() => {
      (view.props.onRetry as () => void)();
    });
    expect(retry).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('renders the bar chart for an ungrouped series', () => {
    const renderer = mount({
      data: series([
        { datetime: '2026-12-01', value: 10 },
        { datetime: '2026-12-02', value: 20 },
      ]),
    });
    const chart = renderer.root.findByType('UsageBarChart');
    expect(chart.props.points).toEqual([
      { datetime: '2026-12-01', value: 10 },
      { datetime: '2026-12-02', value: 20 },
    ]);
    expect(typeof chart.props.formatTick).toBe('function');
    renderer.unmount();
  });
});

describe('UsageTrendChart multi-series rendering', () => {
  it('breaks polyline segments at null gaps and draws circles for isolated points', () => {
    const renderer = mount({
      metric: 'avgLatencyMs',
      splitBy: 'feature',
      data: series([
        { datetime: '2026-12-01', value: 100, label: 'a' },
        { datetime: '2026-12-03', value: 150, label: 'a' },
        { datetime: '2026-12-01', value: 200, label: 'b' },
        { datetime: '2026-12-02', value: 100, label: 'b' },
        { datetime: '2026-12-03', value: 250, label: 'b' },
      ]),
    });

    const polylines = renderer.root.findAllByType('Polyline');
    expect(polylines).toHaveLength(1);
    expect(String(polylines[0]?.props.points).split(' ')).toHaveLength(3);

    const circles = renderer.root.findAllByType('Circle');
    expect(circles.map(circle => Number(circle.props.cx))).toEqual([4, 96]);
    expect(circles.map(circle => Number(circle.props.cy))).toEqual([
      expect.closeTo(57.2, 5),
      expect.closeTo(40.8, 5),
    ]);

    for (const node of [...polylines, ...circles]) {
      const color = String(node.props.stroke ?? node.props.fill);
      expect(THEME_VALUES.has(color)).toBe(true);
    }
    renderer.unmount();
  });

  it('draws single-bucket and isolated single points with circle markers', () => {
    const renderer = mount({
      window: { startDate: '2026-12-02T00:00:00.000Z', endDate: '2026-12-03T00:00:00.000Z' },
      splitBy: 'feature',
      data: series([
        { datetime: '2026-12-02', value: 10, label: 'a' },
        { datetime: '2026-12-02', value: 20, label: 'b' },
      ]),
    });
    expect(renderer.root.findAllByType('Polyline')).toHaveLength(0);
    const circles = renderer.root.findAllByType('Circle');
    expect(circles).toHaveLength(2);
    expect(circles.map(circle => circle.props.cx)).toEqual([50, 50]);
    for (const circle of circles) {
      expect(Number.isFinite(Number(circle.props.cx))).toBe(true);
      expect(Number.isFinite(Number(circle.props.cy))).toBe(true);
    }
    renderer.unmount();
  });

  it('mirrors x coordinates when the layout is right-to-left', () => {
    const data = series([
      { datetime: '2026-12-01', value: 10, label: 'a' },
      { datetime: '2026-12-02', value: 20, label: 'a' },
    ]);
    layoutDirection.isRTL = false;
    const ltr = mount({ splitBy: 'feature', data });
    const ltrPoints = String(ltr.root.findByType('Polyline').props.points).split(' ');
    expect(ltrPoints[0]?.split(',')[0]).toBe('4');
    expect(ltrPoints[1]?.split(',')[0]).toBe('96');
    ltr.unmount();

    layoutDirection.isRTL = true;
    const rtl = mount({ splitBy: 'feature', data });
    const rtlPoints = String(rtl.root.findByType('Polyline').props.points).split(' ');
    expect(rtlPoints[0]?.split(',')[0]).toBe('96');
    expect(rtlPoints[1]?.split(',')[0]).toBe('4');
    rtl.unmount();
  });

  it('renders an accessible legend with resolved labels and theme colors', () => {
    const renderer = mount({
      splitBy: 'feature',
      seriesLabelFor: key => (key === 'a' ? 'Alpha feature' : 'Beta feature'),
      data: series([
        { datetime: '2026-12-01', value: 10, label: 'a' },
        { datetime: '2026-12-01', value: 20, label: 'b' },
      ]),
    });

    const accessibleLabels = renderer.root
      .findAll(
        node => node.props.accessible === true && node.props.accessibilityLabel !== undefined
      )
      .map(node => String(node.props.accessibilityLabel));
    expect(accessibleLabels).toContain('Alpha feature');
    expect(accessibleLabels).toContain('Beta feature');
    expect(renderer.root.findAllByType('Text').map(node => node.props.children)).toEqual(
      expect.arrayContaining(['Alpha feature', 'Beta feature'])
    );
    const fills = renderer.root.findAllByType('Rect').map(rect => String(rect.props.fill));
    expect(fills.length).toBeGreaterThan(0);
    for (const fill of fills) {
      expect(THEME_VALUES.has(fill)).toBe(true);
    }
    renderer.unmount();
  });

  it('folds extra total series into an Other legend entry and caption', () => {
    const points = Array.from({ length: 11 }, (_, index) => ({
      datetime: '2026-12-01',
      value: index + 1,
      label: `feature-${index}`,
    }));
    const renderer = mount({
      splitBy: 'feature',
      data: series(points),
    });
    const legendLabels = renderer.root
      .findAll(
        node => node.props.accessible === true && node.props.accessibilityLabel !== undefined
      )
      .map(node => String(node.props.accessibilityLabel));
    expect(legendLabels).toContain(i18n.t('usage.trend.other', { total: 1 }));
    const caption = renderer.root.findAllByType('Text').map(node => String(node.props.children));
    expect(caption).toContain(i18n.t('usage.trend.splitBy', { dimension: 'Feature' }));
    renderer.unmount();
  });
});
