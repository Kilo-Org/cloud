// The chart's bars and its date row must name the same day. The date row is a
// flex row, so a right-to-left layout lays the oldest date at the right; the SVG
// never mirrors, so the bars carry the mirror themselves.

import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UsageBarChart } from './usage-bar-chart';
import { buildUsageTrendData, OTHER_SERIES_KEY, type UsageTimeseriesData } from './usage-trend';

type UsageBarChartProps = ComponentProps<typeof UsageBarChart>;

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

const themeState = vi.hoisted(() => ({ scheme: 'light' as 'light' | 'dark' }));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
  useColorScheme: () => themeState.scheme,
}));
vi.mock('react-native-svg', () => ({
  Circle: 'Circle',
  Polyline: 'Polyline',
  Rect: 'Rect',
  default: 'Svg',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => value,
  formatDate: (value: Date) => value.toISOString(),
  formatNumber: String,
  formatPrefixedMoney: (value: number) => `$${value}`,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primary: '#101010',
    selection: '#202020',
    ringTrack: '#909090',
    foreground: '#111111',
  }),
}));

const POINTS = [
  { datetime: '2026-11-14', value: 1 },
  { datetime: '2026-11-15', value: 2 },
  { datetime: '2026-11-16', value: 4 },
];
const VIEW_BOX = 100;
const STEP = VIEW_BOX / POINTS.length;
const BAR_WIDTH = STEP * 0.64;

const DEFAULT_PROPS: UsageBarChartProps = { points: POINTS, accessibilityLabel: 'Usage' };

async function mount(props: UsageBarChartProps = DEFAULT_PROPS) {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(() => {
    rendererRef.current = TestRenderer.create(createElement(UsageBarChart, props));
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/** Every painted bar's x, oldest first; the full-width baseline is not a bar. */
function xs(renderer: TestRenderer.ReactTestRenderer): number[] {
  return renderer.root
    .findAllByType('Rect')
    .filter(rect => Number(rect.props.width) < VIEW_BOX)
    .map(rect => Number(rect.props.x));
}

afterEach(() => {
  layoutDirection.isRTL = false;
  themeState.scheme = 'light';
});

/** Every bar's fill; the full-width baseline is not a bar. */
function barFills(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Rect')
    .filter(rect => Number(rect.props.width) < VIEW_BOX)
    .map(rect => String(rect.props.fill));
}

describe('UsageBarChart bar color', () => {
  it('paints the bars with the primary token in light mode', async () => {
    themeState.scheme = 'light';

    expect(barFills(await mount())).toEqual(['#101010', '#101010', '#101010']);
  });

  it('paints the bars with the selection token in dark mode', async () => {
    themeState.scheme = 'dark';

    expect(barFills(await mount())).toEqual(['#202020', '#202020', '#202020']);
  });
});

describe('UsageBarChart bar direction', () => {
  it('puts the oldest bar at the left edge in a left-to-right layout', async () => {
    layoutDirection.isRTL = false;
    const [first, , last] = xs(await mount());

    expect(first).toBeCloseTo((STEP - BAR_WIDTH) / 2, 5);
    expect(last).toBeCloseTo(VIEW_BOX - STEP + (STEP - BAR_WIDTH) / 2, 5);
  });

  it('puts the oldest bar at the right edge in a right-to-left layout', async () => {
    layoutDirection.isRTL = true;
    const [first, , last] = xs(await mount());

    expect(first).toBeCloseTo(VIEW_BOX - STEP + (STEP - BAR_WIDTH) / 2, 5);
    expect(last).toBeCloseTo((STEP - BAR_WIDTH) / 2, 5);
  });

  it('mirrors every bar across the plot and keeps it inside the view box', async () => {
    layoutDirection.isRTL = false;
    const leftToRight = xs(await mount());
    layoutDirection.isRTL = true;
    const rightToLeft = xs(await mount());

    expect(rightToLeft).toHaveLength(leftToRight.length);
    for (const [index, x] of leftToRight.entries()) {
      expect(rightToLeft[index]).toBeCloseTo(VIEW_BOX - x - BAR_WIDTH, 5);
      expect(rightToLeft[index]).toBeGreaterThanOrEqual(0);
      expect((rightToLeft[index] ?? 0) + BAR_WIDTH).toBeLessThanOrEqual(VIEW_BOX);
    }
  });
});

describe('UsageBarChart grouped series', () => {
  const GROUPED_DATA: UsageTimeseriesData = {
    effectiveGranularity: 'day',
    timeseries: [
      { datetime: '2026-11-14', value: 2, label: 'model-a' },
      { datetime: '2026-11-14', value: 3, label: 'model-b' },
      { datetime: '2026-11-15', value: 4, label: 'model-a' },
    ],
  };
  const WINDOW = {
    startDate: '2026-11-14T00:00:00.000Z',
    endDate: '2026-11-15T23:59:59.999Z',
  };
  const TREND = buildUsageTrendData(GROUPED_DATA, 'cost', WINDOW, 'day');
  const GROUPED_BAR_WIDTH = (VIEW_BOX / TREND.rows.length) * 0.64;
  const labelFor = (key: string) => (key === OTHER_SERIES_KEY ? 'Other' : key);

  it('stacks additive bars per bucket and mirrors them in RTL', async () => {
    layoutDirection.isRTL = false;
    const resolved = await mount({
      trend: TREND,
      metric: 'cost',
      granularity: 'day',
      seriesLabelFor: labelFor,
      accessibilityLabel: 'Cost',
    });
    expect(barFills(resolved)).toEqual(['#3b82f6', '#10b981', '#3b82f6']);
    const leftToRight = xs(resolved);
    // Both series in the first bucket share one x and stack vertically.
    expect(leftToRight[0]).toBeCloseTo(leftToRight[1] ?? 0, 5);
    expect(leftToRight[0]).toBeLessThan(leftToRight[2] ?? 0);

    layoutDirection.isRTL = true;
    const mirrored = await mount({
      trend: TREND,
      metric: 'cost',
      granularity: 'day',
      seriesLabelFor: labelFor,
      accessibilityLabel: 'Cost',
    });
    const rightToLeft = xs(mirrored);
    for (const [index, x] of leftToRight.entries()) {
      expect(rightToLeft[index]).toBeCloseTo(VIEW_BOX - x - GROUPED_BAR_WIDTH, 5);
    }
  });

  it('draws ratio series as polylines with isolated dots and no bars', async () => {
    const ratioData: UsageTimeseriesData = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-11-14', value: 0.1, label: 'model-a' },
        { datetime: '2026-11-14', value: 0.2, label: 'model-b' },
        { datetime: '2026-11-15', value: 0.2, label: 'model-a' },
        { datetime: '2026-11-16', value: 0.4, label: 'model-b' },
        { datetime: '2026-11-17', value: 0.3, label: 'model-a' },
        { datetime: '2026-11-17', value: 0.5, label: 'model-b' },
      ],
    };
    const trend = buildUsageTrendData(
      ratioData,
      'errorRate',
      { startDate: '2026-11-14T00:00:00.000Z', endDate: '2026-11-17T23:59:59.999Z' },
      'day'
    );
    const renderer = await mount({
      trend,
      metric: 'errorRate',
      granularity: 'day',
      seriesLabelFor: labelFor,
      accessibilityLabel: 'Error rate',
    });

    expect(barFills(renderer)).toEqual([]);
    expect(renderer.root.findAllByType('Polyline').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('Circle').length).toBeGreaterThan(0);
  });

  it('keeps ratio markers inside the plot and draws the Y-axis scale', async () => {
    const ratioData: UsageTimeseriesData = {
      effectiveGranularity: 'day',
      timeseries: [
        { datetime: '2026-11-14', value: 0.1, label: 'model-a' },
        { datetime: '2026-11-14', value: 0.5, label: 'model-b' },
        { datetime: '2026-11-15', value: 0.2, label: 'model-a' },
      ],
    };
    const trend = buildUsageTrendData(
      ratioData,
      'errorRate',
      { startDate: '2026-11-14T00:00:00.000Z', endDate: '2026-11-15T23:59:59.999Z' },
      'day'
    );
    const renderer = await mount({
      trend,
      metric: 'errorRate',
      granularity: 'day',
      seriesLabelFor: labelFor,
      accessibilityLabel: 'Error rate',
    });

    const circles = renderer.root.findAllByType('Circle');
    expect(circles.length).toBeGreaterThan(0);
    for (const circle of circles) {
      const cy = Number(circle.props.cy);
      const r = Number(circle.props.r);
      expect(cy - r).toBeGreaterThanOrEqual(0);
      expect(cy + r).toBeLessThanOrEqual(112);
    }
    const gridlines = renderer.root
      .findAllByType('Rect')
      .filter(rect => Number(rect.props.width) === VIEW_BOX);
    expect(gridlines.length).toBeGreaterThanOrEqual(3);
    const axisTexts = renderer.root.findAllByType('Text');
    expect(axisTexts.length).toBeGreaterThan(3);
  });

  it('renders an accessible toggleable legend that hides a series', async () => {
    const renderer = await mount({
      trend: TREND,
      metric: 'cost',
      granularity: 'day',
      seriesLabelFor: labelFor,
      accessibilityLabel: 'Cost',
    });
    const legendButtons = renderer.root
      .findAllByType('Button')
      .filter(button => button.props.accessibilityLabel !== undefined);
    expect(legendButtons.map(button => button.props.accessibilityLabel)).toEqual([
      'model-a',
      'model-b',
    ]);
    expect(
      renderer.root.findAllByType('Rect').filter(r => Number(r.props.width) < VIEW_BOX)
    ).toHaveLength(3);

    act(() => {
      (legendButtons[0]?.props.onPress as (() => void) | undefined)?.();
    });
    expect(
      renderer.root.findAllByType('Rect').filter(r => Number(r.props.width) < VIEW_BOX)
    ).toHaveLength(1);
    expect(renderer.root.findAllByType('Button')[0]?.props.accessibilityState).toEqual({
      selected: false,
    });
  });
});
