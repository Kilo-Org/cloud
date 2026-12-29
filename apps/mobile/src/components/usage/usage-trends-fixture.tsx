/* eslint-disable max-lines -- the fixture renders every trend control and chart state together. */
/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Clock, Gauge, LineChart, SlidersHorizontal, Wallet } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
  type UsageTimeseries,
} from '@/lib/hooks/use-usage-analytics';
import {
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  USAGE_PERIOD_OPTIONS,
  type UsagePeriod,
  type UsageWindow,
} from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type UsageDimension, usageDimensionLabelKey } from './usage-filters';
import { humanizeDimension } from './usage-format';
import { UsageOptionPicker } from './usage-option-picker';
import { USAGE_TREND_METRICS, usageMetricLabelKey } from './usage-trend';
import { UsageTrendChart } from './usage-trend-chart';

const STATES = ['happy', 'grouped', 'loading', 'empty', 'error', 'sheet-metrics'] as const;
type FixtureState = (typeof STATES)[number];

const WINDOW: UsageWindow = {
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: '2026-12-07T23:59:59.999Z',
};

const HAPPY_SERIES: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-01', value: 4_200_000 },
    { datetime: '2026-12-02', value: 7_800_000 },
    { datetime: '2026-12-04', value: 5_100_000 },
    { datetime: '2026-12-06', value: 9_600_000 },
  ],
};

const GROUPED_SERIES: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-01', value: 2_400_000, label: 'code-review' },
    { datetime: '2026-12-01', value: 1_200_000, label: 'slack' },
    { datetime: '2026-12-02', value: 4_100_000, label: 'code-review' },
    { datetime: '2026-12-02', value: 900_000, label: '' },
    { datetime: '2026-12-04', value: 3_300_000, label: 'slack' },
    { datetime: '2026-12-04', value: 2_600_000, label: '' },
    { datetime: '2026-12-06', value: 6_200_000, label: 'code-review' },
    { datetime: '2026-12-06', value: 1_400_000, label: 'slack' },
  ],
};

const EMPTY_SERIES: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: [],
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const COST_SOURCE_LABEL_KEYS = {
  cost: 'usage.costBasisBilled',
  market: 'usage.costBasisMarket',
} as const satisfies Record<UsageCostSource, string>;

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only renderer for the usage trend controls and chart states.
 * Each design-gate link selects one still state (`happy`, `grouped`,
 * `loading`, `empty`, `error`, `sheet-metrics`) without touching a backend.
 * The happy and metric-sheet states render the full controls above the chart;
 * the grouped, loading, empty and error states render the chart on its own.
 */
export function UsageTrendsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [period, setPeriod] = useState<UsagePeriod>('30d');
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForPeriod('30d')
  );
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [groupBy, setGroupBy] = useState<UsageDimension | 'none'>(
    active === 'grouped' ? 'feature' : 'none'
  );

  const periodOptions = USAGE_PERIOD_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const granularityOptions = granularityOptionsForPeriod(period).map(value => ({
    value,
    label: t(GRANULARITY_LABEL_KEYS[value]),
  }));
  const costSourceOptions = (['cost', 'market'] as const).map(value => ({
    value,
    label: t(COST_SOURCE_LABEL_KEYS[value]),
  }));
  const metricOptions = USAGE_TREND_METRICS.map(value => ({
    value,
    label: t(usageMetricLabelKey(value, costSource)),
  }));
  const groupByOptions: readonly { value: UsageDimension | 'none'; label: string }[] = [
    { value: 'none', label: t('usage.breakdown.columnDate') },
    ...(['feature', 'model', 'mode', 'inferenceProvider', 'project', 'user'] as const).map(
      dimension => ({
        value: dimension,
        label: t(usageDimensionLabelKey(dimension)),
      })
    ),
  ];

  let selectedData: UsageTimeseries | undefined = HAPPY_SERIES;
  if (active === 'grouped') {
    selectedData = GROUPED_SERIES;
  } else if (active === 'empty') {
    selectedData = EMPTY_SERIES;
  } else if (active === 'loading' || active === 'error') {
    selectedData = undefined;
  }
  const splitBy: UsageDimension | 'none' = active === 'grouped' ? 'feature' : 'none';
  const seriesLabelFor =
    splitBy === 'feature'
      ? (key: string) => (key === '' ? t('usage.unattributed') : humanizeDimension(key, 'en'))
      : undefined;
  const showControls = active === 'happy' || active === 'sheet-metrics';

  return (
    <UsageTrendsFixtureScreen
      period={period}
      onPeriodChange={next => {
        setPeriod(next);
        setGranularity(defaultGranularityForPeriod(next));
      }}
      granularity={granularity}
      onGranularityChange={setGranularity}
      costSource={costSource}
      onCostSourceChange={setCostSource}
      metric={metric}
      onMetricChange={setMetric}
      groupBy={groupBy}
      onGroupByChange={setGroupBy}
      periodOptions={periodOptions}
      granularityOptions={granularityOptions}
      costSourceOptions={costSourceOptions}
      metricOptions={metricOptions}
      groupByOptions={groupByOptions}
      openMetricPicker={active === 'sheet-metrics'}
      data={selectedData}
      metricForChart={active === 'grouped' ? 'cost' : metric}
      costSourceForChart={costSource}
      granularityForChart={active === 'grouped' ? 'day' : granularity}
      periodForChart={active === 'grouped' ? '30d' : period}
      splitBy={splitBy}
      seriesLabelFor={seriesLabelFor}
      loading={active === 'loading'}
      error={active === 'error' ? FIXTURE_ERROR : null}
      showControls={showControls}
    />
  );
}

function UsageTrendsFixtureScreen({
  period,
  onPeriodChange,
  granularity,
  onGranularityChange,
  costSource,
  onCostSourceChange,
  metric,
  onMetricChange,
  groupBy,
  onGroupByChange,
  periodOptions,
  granularityOptions,
  costSourceOptions,
  metricOptions,
  groupByOptions,
  openMetricPicker,
  data,
  metricForChart,
  costSourceForChart,
  granularityForChart,
  periodForChart,
  splitBy,
  seriesLabelFor,
  loading,
  error,
  showControls,
}: Readonly<{
  period: UsagePeriod;
  onPeriodChange: (period: UsagePeriod) => void;
  granularity: UsageGranularity;
  onGranularityChange: (granularity: UsageGranularity) => void;
  costSource: UsageCostSource;
  onCostSourceChange: (costSource: UsageCostSource) => void;
  metric: UsageMetric;
  onMetricChange: (metric: UsageMetric) => void;
  groupBy: UsageDimension | 'none';
  onGroupByChange: (groupBy: UsageDimension | 'none') => void;
  periodOptions: readonly { value: UsagePeriod; label: string }[];
  granularityOptions: readonly { value: UsageGranularity; label: string }[];
  costSourceOptions: readonly { value: UsageCostSource; label: string }[];
  metricOptions: readonly { value: UsageMetric; label: string }[];
  groupByOptions: readonly { value: UsageDimension | 'none'; label: string }[];
  openMetricPicker: boolean;
  data: UsageTimeseries | undefined;
  metricForChart: UsageMetric;
  costSourceForChart: UsageCostSource;
  granularityForChart: UsageGranularity;
  periodForChart: UsagePeriod;
  splitBy: UsageDimension | 'none';
  seriesLabelFor?: (key: string) => string;
  loading: boolean;
  error: unknown;
  showControls: boolean;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {showControls && (
          <RowGroup leadingTile>
            <UsageOptionPicker
              icon={Clock}
              title={t('usage.periodPicker')}
              value={period}
              options={periodOptions}
              onChange={onPeriodChange}
              testID="usage-period-picker"
            />
            <UsageOptionPicker
              icon={Gauge}
              title={t('usage.granularityPicker')}
              value={granularity}
              options={granularityOptions}
              onChange={onGranularityChange}
              testID="usage-granularity-picker"
            />
            <UsageOptionPicker
              icon={Wallet}
              title={t('usage.costBasisPicker')}
              value={costSource}
              options={costSourceOptions}
              onChange={onCostSourceChange}
              testID="usage-cost-source-picker"
            />
            <UsageOptionPicker
              icon={LineChart}
              title={t('usage.metricPicker')}
              value={metric}
              options={metricOptions}
              onChange={onMetricChange}
              defaultOpen={openMetricPicker}
              testID="usage-metric-picker"
            />
            <UsageOptionPicker
              icon={SlidersHorizontal}
              title={t('usage.breakdown.groupBy')}
              value={groupBy}
              options={groupByOptions}
              onChange={onGroupByChange}
              testID="usage-group-by-picker"
            />
          </RowGroup>
        )}
        <UsageTrendChart
          data={data}
          metric={metricForChart}
          costSource={costSourceForChart}
          granularity={granularityForChart}
          period={periodForChart}
          window={WINDOW}
          splitBy={splitBy}
          seriesLabelFor={seriesLabelFor}
          loading={loading}
          error={error}
          onRetry={() => undefined}
          accessibilityLabel={t('usage.chartA11y', {
            metric: t(usageMetricLabelKey(metricForChart, costSourceForChart)),
          })}
        />
      </DetailScreenScrollView>
    </View>
  );
}
