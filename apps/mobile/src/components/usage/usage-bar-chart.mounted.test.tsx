// The chart's bars and its date row must name the same day. The date row is a
// flex row, so a right-to-left layout lays the oldest date at the right; the SVG
// never mirrors, so the bars carry the mirror themselves.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UsageBarChart } from './usage-bar-chart';

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

const themeState = vi.hoisted(() => ({ scheme: 'light' as 'light' | 'dark' }));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
  useColorScheme: () => themeState.scheme,
}));
vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, values?: { total?: number }) =>
      key === 'usage.trend.otherSeries' ? `Other (${values?.total ?? 0})` : key,
  }),
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => value,
  formatClockTime: (date: Date) => `clock:${date.toISOString().slice(11, 16)}`,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primary: '#101010', selection: '#202020', ringTrack: '#909090' }),
}));

const POINTS = [
  { datetime: '2026-11-14', value: 1 },
  { datetime: '2026-11-15', value: 2 },
  { datetime: '2026-11-16', value: 4 },
];
const VIEW_BOX = 100;
const STEP = VIEW_BOX / POINTS.length;
const BAR_WIDTH = STEP * 0.64;

const DEFAULT_MOUNT_PROPS: Omit<Parameters<typeof UsageBarChart>[0], 'accessibilityLabel'> = {
  points: POINTS,
};

async function mount(
  props: Omit<Parameters<typeof UsageBarChart>[0], 'accessibilityLabel'> = DEFAULT_MOUNT_PROPS
): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(() => {
    rendererRef.current = TestRenderer.create(
      createElement(UsageBarChart, { ...props, accessibilityLabel: 'Usage' })
    );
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

function bars(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root
    .findAllByType('Rect')
    .filter(rect => Number(rect.props.width) > 8 && Number(rect.props.width) < VIEW_BOX);
}

describe('UsageBarChart grouped series', () => {
  const SERIES = [
    { key: 'alpha', label: 'Alpha', values: [2, 4] },
    { key: 'beta', label: 'Beta', values: [2, null] },
  ] as const;
  const DATETIMES = ['2026-12-12', '2026-12-13'] as const;

  it('stacks additive grouped bars inside each bucket and shows a legend', async () => {
    const renderer = await mount({
      series: SERIES,
      datetimes: DATETIMES,
      metric: 'cost',
      granularity: 'day',
    });
    const rects = bars(renderer);
    expect(rects).toHaveLength(3);
    // The first bucket stacks its two series at the same x, top of the plot.
    expect(Number(rects[0]?.props.x)).toBeCloseTo(Number(rects[1]?.props.x), 5);
    expect(Number(rects[0]?.props.width)).toBeCloseTo(Number(rects[1]?.props.width), 5);
    expect(Number(rects[0]?.props.y)).toBeCloseTo(50, 5);
    expect(Number(rects[1]?.props.y)).toBeCloseTo(0, 5);
    expect(rects[0]?.props.fill).not.toBe(rects[1]?.props.fill);
    const labels = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(labels).toEqual(expect.arrayContaining(['Alpha', 'Beta']));
  });

  it('places non-additive grouped bars side by side', async () => {
    const renderer = await mount({
      series: SERIES,
      datetimes: DATETIMES,
      metric: 'errorRate',
      granularity: 'day',
    });
    const rects = bars(renderer);
    expect(rects).toHaveLength(3);
    const firstBucket = rects.slice(0, 2);
    expect(Number(firstBucket[1]?.props.x)).toBeGreaterThan(Number(firstBucket[0]?.props.x));
    expect(Number(firstBucket[0]?.props.width)).toBeCloseTo(Number(firstBucket[1]?.props.width), 5);
    expect(Number(firstBucket[0]?.props.width)).toBeLessThan(Number(rects[2]?.props.width) * 2);
  });

  it('shows the Other count in the legend for overflow groups', async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-12',
      label: `model-${index}`,
      value: index + 1,
    }));
    const row: { datetime: string; [key: string]: number | string } = {
      datetime: '2026-12-12',
    };
    for (const point of many) {
      row[point.label] = point.value;
    }
    const renderer = await mount({
      trend: {
        chartData: [row],
        seriesKeys: [
          ...Array.from({ length: 10 }, (_, index) => `model-${11 - index}`),
          '__other__',
        ],
        otherCount: 2,
      },
      metric: 'cost',
      granularity: 'day',
    });
    const labels = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(labels).toContain('Other (2)');
  });

  it('formats hourly axis labels as clock times', async () => {
    const renderer = await mount({
      points: [
        { datetime: '2026-12-12T23:00:00.000Z', value: 1 },
        { datetime: '2026-12-13T00:00:00.000Z', value: 2 },
      ],
      granularity: 'hour',
      period: 'today',
    });
    const labels = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(labels).toContain('clock:23:00');
    expect(labels).toContain('clock:00:00');
    expect(labels).not.toContain('2026-12-12');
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
