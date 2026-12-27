import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { UsageBarChart } from './usage-bar-chart';
import {
  type UsageGranularity,
  type UsageMetric,
  type UsageSplitBy,
} from './usage-report-controls.ts';
import { UsageReportControls } from './usage-report-controls.tsx';

const deviceState = vi.hoisted(() => ({
  isRTL: false,
  scheme: 'light' as 'light' | 'dark',
}));

const haptics = vi.hoisted(() => ({ selectionHaptic: vi.fn() }));

const palette = {
  primary: '#101010',
  selection: '#202020',
  ringTrack: '#909090',
  mutedForeground: '#707070',
  info: '#1111ff',
  good: '#118811',
  agentKilocode: '#aa6600',
  agentCoral: '#cc1100',
  agentYuki: '#6633cc',
  agentSky: '#0088cc',
  agentCloud: '#22aa55',
  warn: '#996600',
  rowHoney: '#887700',
  rowPine: '#227722',
};

vi.mock('react-native', () => ({
  I18nManager: deviceState,
  Platform: { OS: 'ios' },
  ScrollView: 'ScrollView',
  View: 'View',
  useColorScheme: () => deviceState.scheme,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));
vi.mock('@/lib/haptics', () => haptics);
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => palette,
}));

type ControlsProps = Parameters<typeof UsageReportControls>[0];

function controlsProps(overrides: Partial<ControlsProps> = {}): ControlsProps {
  return {
    metric: 'cost',
    onMetricChange: vi.fn<(metric: UsageMetric) => void>(),
    granularity: 'day',
    granularityOptions: ['day', 'week', 'month'],
    onGranularityChange: vi.fn<(granularity: UsageGranularity) => void>(),
    splitBy: 'none',
    splitByOptions: ['none', 'feature', 'model', 'mode', 'inferenceProvider', 'project'],
    onSplitByChange: vi.fn<(splitBy: UsageSplitBy) => void>(),
    ...overrides,
  };
}

afterEach(() => {
  deviceState.isRTL = false;
  deviceState.scheme = 'light';
  haptics.selectionHaptic.mockReset();
});

describe('UsageReportControls', () => {
  it('opens the metric sheet with all twelve metrics and selects one', async () => {
    const onMetricChange = vi.fn<(metric: UsageMetric) => void>();
    const ui = await renderWithProviders(
      createElement(UsageReportControls, controlsProps({ onMetricChange }))
    );
    const chips = ui.renderer.root.findAllByType('FilterChip');
    expect(chips.map(chip => chip.props.label)).toEqual([
      `${i18n.t('usage.metricPicker')}: ${i18n.t('common.cost')}`,
      `${i18n.t('usage.report.granularity')}: ${i18n.t('usage.report.granularityDay')}`,
      `${i18n.t('usage.breakdown.groupBy')}: ${i18n.t('usage.breakdown.groupByNone')}`,
    ]);
    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(false);

    const metricChip = ui.renderer.root.findByProps({ testID: 'usage-report-metric' });
    act(() => {
      (metricChip.props.onPress as () => void)();
    });
    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(true);
    expect(ui.renderer.root.findByType('SheetHeader').props.title).toBe(
      i18n.t('usage.metricPicker')
    );
    const rows = ui.renderer.root.findAllByType('RowFrame');
    expect(rows).toHaveLength(12);
    expect(rows.map(row => row.props.title)).toContain(i18n.t('usage.report.metrics.errorRate'));
    const selected = rows.find(row => row.props.testID === 'usage-report-metric-option-cost');
    expect(selected?.props.trailing).toEqual({ kind: 'check', selected: true });

    const errorRate = ui.renderer.root.findByProps({
      testID: 'usage-report-metric-option-errorRate',
    });
    act(() => {
      (errorRate.props.onPress as () => void)();
    });
    expect(onMetricChange).toHaveBeenCalledWith('errorRate');
    expect(haptics.selectionHaptic).toHaveBeenCalledTimes(1);
    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(false);
    ui.unmount();
  });

  it('renders only the supplied granularity options and marks the active one', async () => {
    const onGranularityChange = vi.fn<(granularity: UsageGranularity) => void>();
    const ui = await renderWithProviders(
      createElement(
        UsageReportControls,
        controlsProps({
          granularity: 'hour',
          granularityOptions: ['hour', 'day'],
          onGranularityChange,
        })
      )
    );
    const chip = ui.renderer.root.findByProps({ testID: 'usage-report-granularity' });
    act(() => {
      (chip.props.onPress as () => void)();
    });
    const rows = ui.renderer.root.findAllByType('RowFrame');
    expect(rows.map(row => row.props.title)).toEqual([
      i18n.t('usage.breakdown.columnHour'),
      i18n.t('usage.report.granularityDay'),
    ]);
    expect(rows[0]?.props.trailing).toEqual({ kind: 'check', selected: true });
    const dayRow = ui.renderer.root.findByProps({
      testID: 'usage-report-granularity-option-day',
    });
    act(() => {
      (dayRow.props.onPress as () => void)();
    });
    expect(onGranularityChange).toHaveBeenCalledWith('day');
    ui.unmount();
  });

  it('opens the split-by sheet with scoped options including user for org-wide', async () => {
    const onSplitByChange = vi.fn<(splitBy: UsageSplitBy) => void>();
    const ui = await renderWithProviders(
      createElement(
        UsageReportControls,
        controlsProps({
          splitBy: 'user',
          splitByOptions: [
            'none',
            'feature',
            'model',
            'mode',
            'inferenceProvider',
            'project',
            'user',
          ],
          onSplitByChange,
          defaultOpen: 'splitBy',
        })
      )
    );
    expect(ui.renderer.root.findByType('Sheet').props.visible).toBe(true);
    expect(ui.renderer.root.findByType('SheetHeader').props.title).toBe(
      i18n.t('usage.breakdown.groupBy')
    );
    const rows = ui.renderer.root.findAllByType('RowFrame');
    expect(rows.map(row => row.props.title)).toEqual([
      i18n.t('usage.breakdown.groupByNone'),
      i18n.t('usage.filters.dimensions.feature'),
      i18n.t('common.model'),
      i18n.t('todos.listSettings.mode'),
      i18n.t('agentChat.contextUsage.provider'),
      i18n.t('agentChat.sessionFilter.project'),
      i18n.t('agentChat.messageDetails.roleUser'),
    ]);
    const userRow = ui.renderer.root.findByProps({
      testID: 'usage-report-splitBy-option-user',
    });
    expect(userRow.props.trailing).toEqual({ kind: 'check', selected: true });
    const featureRow = ui.renderer.root.findByProps({
      testID: 'usage-report-splitBy-option-feature',
    });
    act(() => {
      (featureRow.props.onPress as () => void)();
    });
    expect(onSplitByChange).toHaveBeenCalledWith('feature');
    ui.unmount();
  });
});

describe('UsageBarChart multi-series', () => {
  const BUCKETS = ['2026-12-20', '2026-12-21'];
  const SERIES = [
    { key: 'model-a', label: 'Model A', values: [10, 20] },
    { key: 'model-b', label: 'Model B', values: [5, 0] },
  ];

  function bars(renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']) {
    return renderer.root.findAllByType('Rect').filter(rect => Number(rect.props.width) < 100);
  }

  it('paints distinct palette colors and a labeled non-color legend', async () => {
    const ui = await renderWithProviders(
      createElement(UsageBarChart, {
        buckets: BUCKETS,
        series: SERIES,
        metric: 'requests',
        granularity: 'day',
        accessibilityLabel: 'Requests per day',
      })
    );
    const painted = bars(ui.renderer);
    expect(painted).toHaveLength(3);
    expect(new Set(painted.map(rect => rect.props.fill))).toEqual(
      new Set([palette.info, palette.good])
    );

    const text = ui.renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(text).toContain('Model A');
    expect(text).toContain('Model B');
    const legendItems = ui.renderer.root
      .findAllByType('View')
      .filter(node => node.props.accessible === true);
    expect(legendItems).toHaveLength(2);
    expect(legendItems.map(item => item.props.accessibilityLabel)).toEqual([
      i18n.t('usage.report.legendItem', { series: 'Model A', value: '20' }),
      i18n.t('usage.report.legendItem', { series: 'Model B', value: '5' }),
    ]);
    ui.unmount();
  });

  it('mirrors every grouped bar across the plot in right-to-left', async () => {
    deviceState.isRTL = false;
    const ltrUi = await renderWithProviders(
      createElement(UsageBarChart, {
        buckets: BUCKETS,
        series: SERIES,
        metric: 'requests',
        accessibilityLabel: 'Requests per day',
      })
    );
    const leftToRight = bars(ltrUi.renderer).map(rect => ({
      x: Number(rect.props.x),
      width: Number(rect.props.width),
    }));
    ltrUi.unmount();

    deviceState.isRTL = true;
    const rtlUi = await renderWithProviders(
      createElement(UsageBarChart, {
        buckets: BUCKETS,
        series: SERIES,
        metric: 'requests',
        accessibilityLabel: 'Requests per day',
      })
    );
    const rightToLeft = bars(rtlUi.renderer).map(rect => ({
      x: Number(rect.props.x),
      width: Number(rect.props.width),
    }));
    expect(rightToLeft).toHaveLength(leftToRight.length);
    for (const [index, bar] of leftToRight.entries()) {
      expect(rightToLeft[index]?.width).toBeCloseTo(bar.width, 5);
      expect(rightToLeft[index]?.x).toBeCloseTo(100 - bar.x - bar.width, 5);
      expect(rightToLeft[index]?.x).toBeGreaterThanOrEqual(0);
      expect((rightToLeft[index]?.x ?? 0) + bar.width).toBeLessThanOrEqual(100);
    }
    rtlUi.unmount();
  });
});
