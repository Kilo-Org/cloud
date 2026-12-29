/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Card } from '@/components/ui/card';
import { Clock, Gauge, LineChart, Rows3, Wallet } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { type UsageMetric } from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  USAGE_RANGE_OPTIONS,
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
  usageRangeWindow,
} from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type UsageDimension } from './usage-filters';
import { UsageOptionPicker } from './usage-option-picker';
import { UsageTrendChart } from './usage-trend-chart';
import { type UsageTimeseries } from './usage-trend-data';

const STATES = ['happy', 'grouped', 'empty', 'loading', 'error', 'sheet'] as const;
type FixtureState = (typeof STATES)[number];

const DAYS = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'] as const;

const HAPPY_SERIES: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: DAYS.map((datetime, index) => ({
    datetime,
    value: [1_200_000, 2_400_000, 1_800_000, 3_100_000][index] ?? 0,
  })),
};

const GROUPED_SERIES: UsageTimeseries = {
  effectiveGranularity: 'day',
  timeseries: DAYS.flatMap((datetime, index) => [
    {
      datetime,
      label: 'anthropic/claude-sonnet-4',
      value: [600_000, 1_100_000, 800_000, 1_400_000][index] ?? 0,
    },
    {
      datetime,
      label: 'openai/gpt-5',
      value: [400_000, 900_000, 700_000, 1_200_000][index] ?? 0,
    },
    {
      datetime,
      label: 'google/gemini-2.5-pro',
      value: [200_000, 400_000, 300_000, 500_000][index] ?? 0,
    },
  ]),
};

const EMPTY_SERIES: UsageTimeseries = { effectiveGranularity: 'day', timeseries: [] };

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureSeries(active: FixtureState): UsageTimeseries {
  if (active === 'grouped') {
    return GROUPED_SERIES;
  }
  if (active === 'empty') {
    return EMPTY_SERIES;
  }
  return HAPPY_SERIES;
}

function fixtureGroupBy(active: FixtureState): UsageDimension | 'none' {
  return active === 'grouped' ? 'model' : 'none';
}

/**
 * Development-only renderer for the usage trends dashboard. Each design-gate
 * link selects one still state (`happy`, `grouped`, `empty`, `loading`,
 * `error`, `sheet`) without touching a backend.
 */
export function UsageTrendsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForPeriod(DEFAULT_USAGE_RANGE)
  );
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [groupBy, setGroupBy] = useState<UsageDimension | 'none'>(() => fixtureGroupBy(active));
  const data = fixtureSeries(active);
  const dateRange = usageRangeWindow(range);
  const rangeOptions = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const granularityOptions = granularityOptionsForPeriod(range).map(option => ({
    value: option,
    label: t(GRANULARITY_LABEL_KEYS[option]),
  }));
  const metricOptions: readonly { value: UsageMetric; label: string }[] = [
    { value: 'cost', label: t('common.cost') },
    { value: 'requests', label: t('organization.usageStats.requests') },
    { value: 'tokens', label: t('codeReviewer.reviewDetail.tokens') },
  ];
  const groupOptions: readonly {
    value: UsageDimension | 'none';
    label: string;
  }[] = [
    { value: 'none', label: t('usage.breakdown.columnDate') },
    { value: 'model', label: t('common.model') },
  ];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            className="grow-0"
            contentContainerClassName="items-center gap-2"
            testID="usage-trends-controls"
          >
            <UsageOptionPicker
              compact
              icon={Clock}
              title={t('usage.periodPicker')}
              value={range}
              options={rangeOptions}
              onChange={nextRange => {
                setRange(nextRange);
                setGranularity(defaultGranularityForPeriod(nextRange));
              }}
              defaultOpen={active === 'sheet'}
              testID="usage-trends-period-picker"
            />
            <UsageOptionPicker
              compact
              icon={Gauge}
              title={t('usage.granularity.title')}
              value={granularity}
              options={granularityOptions}
              onChange={setGranularity}
              testID="usage-trends-granularity-picker"
            />
            <UsageOptionPicker
              compact
              icon={LineChart}
              title={t('usage.metricPicker')}
              value={metric}
              options={metricOptions}
              onChange={setMetric}
              testID="usage-trends-metric-picker"
            />
            <UsageOptionPicker
              compact
              icon={Rows3}
              title={t('usage.breakdown.groupBy')}
              value={groupBy}
              options={groupOptions}
              onChange={setGroupBy}
              testID="usage-trends-group-by-picker"
            />
            <UsageOptionPicker
              compact
              icon={Wallet}
              title={t('usage.costBasis.title')}
              value={costSource}
              options={[
                { value: 'cost', label: t('usage.costBasis.cost') },
                { value: 'market', label: t('usage.costBasis.market') },
              ]}
              onChange={setCostSource}
              testID="usage-trends-cost-basis-picker"
            />
          </ScrollView>
          {active === 'loading' && (
            <Card padding="none">
              <Skeleton className="h-44 w-full rounded-xl" />
            </Card>
          )}
          {active === 'error' && (
            <QueryError
              variant="server"
              onRetry={() => undefined}
              isRetrying={false}
              placement="top"
              compact
            />
          )}
          {active === 'empty' && (
            <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" />
          )}
          {active !== 'loading' && active !== 'error' && active !== 'empty' && (
            <UsageTrendChart
              data={data}
              metric={metric}
              dateRange={dateRange}
              seriesLabelFor={groupBy === 'none' ? undefined : key => key}
              accessibilityLabel={t('usage.chartA11y', {
                metric: t('common.cost'),
                granularity: t(GRANULARITY_LABEL_KEYS[granularity]),
              })}
            />
          )}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
