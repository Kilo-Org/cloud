import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UsageTrendChart } from './usage-trend-chart';
import { type UsageTimeseries } from './usage-trend-data';

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
}));
vi.mock('react-native-svg', () => ({
  Circle: 'Circle',
  Path: 'Path',
  Rect: 'Rect',
  default: 'Svg',
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => (key === 'agentChat.sessionFilter.platformOther' ? 'Other' : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => value,
  formatNumber: String,
}));
vi.mock('@/components/usage/usage-format', () => ({
  formatUsageCost: (value: number) => `$${value}`,
  formatUsageCostPrecise: (value: number) => `$${value}`,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ ringTrack: '#909090' }),
}));

const RANGE = { startDate: '2026-12-12T00:00:00.000Z', endDate: '2026-12-20T00:00:00.000Z' };

const GROUPED: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-12', label: 'series-a', value: 10 },
    { datetime: '2026-12-12', label: 'series-b', value: 20 },
    { datetime: '2026-12-14', label: 'series-a', value: 30 },
    { datetime: '2026-12-14', label: 'series-b', value: 40 },
  ],
};

const SINGLE_GAP: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [{ datetime: '2026-12-12', value: 10 }],
};

async function mount(
  data: UsageTimeseries,
  seriesLabelFor?: (key: string) => string
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(() => {
    ref.current = TestRenderer.create(
      createElement(UsageTrendChart, {
        data,
        metric: 'cost',
        dateRange: RANGE,
        seriesLabelFor,
        accessibilityLabel: 'Trend',
      })
    );
  });
  if (ref.current === undefined) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function paths(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root.findAllByType('Path').map(path => String(path.props.d));
}

afterEach(() => {
  layoutDirection.isRTL = false;
});

describe('UsageTrendChart', () => {
  it('draws one path per series and gap-fills the empty day with zero', async () => {
    const renderer = await mount(GROUPED);
    const renderedPaths = paths(renderer);
    expect(renderedPaths).toHaveLength(2);
    expect(renderedPaths.every(path => path.split(' ').length >= 6)).toBe(true);
  });

  it('labels the y-axis scale and draws horizontal gridlines', async () => {
    const renderer = await mount(GROUPED);
    const labels = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(labels).toEqual(expect.arrayContaining(['$40', '$20', '$0']));
    expect(renderer.root.findAllByType('Rect')).toHaveLength(3);
  });

  it('keeps the peak below the top gridline so the stroke stays inside the plot', async () => {
    const renderer = await mount(GROUPED);
    const gridlines = renderer.root.findAllByType('Rect');
    const topGridline = gridlines[0]?.props.y as number;
    const ys = paths(renderer).flatMap(path =>
      [...path.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map(match => Number(match[1]))
    );
    expect(ys.length).toBeGreaterThan(0);
    expect(Math.min(...ys)).toBeGreaterThan(topGridline);
  });

  it('keeps chronological time left-to-right in a right-to-left layout', async () => {
    layoutDirection.isRTL = false;
    const leftToRight = await mount(GROUPED);
    const ltrPaths = paths(leftToRight);
    layoutDirection.isRTL = true;
    const rightToLeft = await mount(GROUPED);
    const rtlPaths = paths(rightToLeft);

    expect(ltrPaths.every(path => path.startsWith('M0 '))).toBe(true);
    expect(rtlPaths).toEqual(ltrPaths);
    expect(
      rightToLeft.root
        .findAllByType('View')
        .filter(
          node => (node.props.style as { direction?: string } | undefined)?.direction === 'ltr'
        )
    ).toHaveLength(2);
  });

  it('renders accessible legend buttons with resolved labels and filters a toggled series', async () => {
    const renderer = await mount(GROUPED, key => (key === 'series-a' ? 'Alpha' : 'Beta'));
    const buttons = renderer.root.findAllByType('Button');
    expect(buttons.map(button => button.props.accessibilityLabel)).toEqual(['Beta', 'Alpha']);
    expect(
      buttons.every(
        button =>
          (button.props.accessibilityState as { selected?: boolean } | undefined)?.selected === true
      )
    ).toBe(true);

    act(() => {
      const onPress = buttons[0]?.props.onPress as (() => void) | undefined;
      onPress?.();
    });

    expect(paths(renderer)).toHaveLength(1);
    const after = renderer.root.findAllByType('Button');
    const toggled = after.find(button => button.props.accessibilityLabel === 'Beta');
    expect(
      (toggled?.props.accessibilityState as { selected?: boolean } | undefined)?.selected
    ).toBe(false);
  });

  it('folds overflow series into an accessible Other legend entry', async () => {
    const timeseries = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-12',
      label: `model-${index}`,
      value: index + 1,
    }));
    const renderer = await mount({ effectiveGranularity: 'day', timeseries }, key => key);
    const labels = renderer.root
      .findAllByType('Button')
      .map(button => button.props.accessibilityLabel);
    expect(labels).toHaveLength(11);
    expect(labels).toContain('Other');
  });

  it('draws a marker for an isolated measurement between gaps', async () => {
    const renderer = await mount(SINGLE_GAP);
    expect(paths(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType('Circle')).toHaveLength(1);
  });
});
