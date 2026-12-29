/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Card } from '@/components/ui/card';
import { LineChart } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
} from '@/lib/hooks/use-usage-analytics';
import {
  clampGranularityToRange,
  defaultGranularityForRange,
  type UsageRange,
} from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBarChart } from './usage-bar-chart';
import { type UsageGroupBy, UsageTrendsControls } from './usage-content';
import { buildUsageTrendData, type UsageTimeseriesData } from './usage-trend';

const STATES = ['happy', 'grouped', 'grouped-ratio', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };
const FIXTURE_WINDOW = {
  startDate: '2026-12-10T00:00:00.000Z',
  endDate: '2026-12-15T23:59:59.999Z',
};
const MODEL_A = 'anthropic/claude-sonnet-4';
const MODEL_B = 'openai/gpt-5';

const HAPPY_DATA: UsageTimeseriesData = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-10', value: 1_200_000 },
    { datetime: '2026-12-12', value: 2_400_000 },
    { datetime: '2026-12-15', value: 1_800_000 },
  ],
};

const GROUPED_DATA: UsageTimeseriesData = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-10', value: 900_000, label: MODEL_A },
    { datetime: '2026-12-10', value: 400_000, label: MODEL_B },
    { datetime: '2026-12-12', value: 1_500_000, label: MODEL_A },
    { datetime: '2026-12-13', value: 700_000, label: MODEL_B },
    { datetime: '2026-12-15', value: 1_100_000, label: MODEL_A },
    { datetime: '2026-12-15', value: 500_000, label: MODEL_B },
  ],
};

const GROUPED_RATIO_DATA: UsageTimeseriesData = {
  effectiveGranularity: 'day',
  timeseries: [
    { datetime: '2026-12-10', value: 0.02, label: MODEL_A },
    { datetime: '2026-12-11', value: 0.035, label: MODEL_A },
    { datetime: '2026-12-12', value: 0.05, label: MODEL_A },
    { datetime: '2026-12-11', value: 0.06, label: MODEL_B },
    { datetime: '2026-12-12', value: 0.04, label: MODEL_B },
    { datetime: '2026-12-13', value: 0.03, label: MODEL_B },
    { datetime: '2026-12-15', value: 0.01, label: MODEL_A },
  ],
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureRange(active: FixtureState): UsageRange {
  return active === 'grouped' || active === 'grouped-ratio' ? '7d' : '30d';
}

function fixtureMetric(active: FixtureState): UsageMetric {
  return active === 'grouped-ratio' ? 'errorRate' : 'cost';
}

function fixtureGroupBy(active: FixtureState): UsageGroupBy {
  return active === 'grouped' || active === 'grouped-ratio' ? 'model' : 'none';
}

function fixtureData(active: FixtureState): UsageTimeseriesData | undefined {
  if (active === 'happy') {
    return HAPPY_DATA;
  }
  if (active === 'grouped') {
    return GROUPED_DATA;
  }
  if (active === 'grouped-ratio') {
    return GROUPED_RATIO_DATA;
  }
  return undefined;
}

/**
 * Development-only renderer for the usage trends controls and chart. Each
 * design-gate link selects one still state without touching a backend.
 */
export function UsageTrendsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [range, setRange] = useState<UsageRange>(() => fixtureRange(active));
  const [granularity, setGranularity] = useState<UsageGranularity>('day');
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>(() => fixtureMetric(active));
  const [groupBy, setGroupBy] = useState<UsageGroupBy>(() => fixtureGroupBy(active));
  const metricLabel =
    metric === 'errorRate' ? t('usage.metrics.errorRate') : t('usage.costBasis.cost');
  const trend = buildUsageTrendData(
    fixtureData(active),
    metric,
    active === 'empty' || active === 'loading' || active === 'error' ? null : FIXTURE_WINDOW,
    granularity
  );
  const loading = active === 'loading';
  const error = active === 'error' ? FIXTURE_ERROR : null;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <UsageTrendsControls
            showUsageControls
            range={range}
            onRangeChange={next => {
              setRange(next);
              setGranularity(defaultGranularityForRange(next));
            }}
            granularity={granularity}
            onGranularityChange={next => {
              setGranularity(clampGranularityToRange(range, next));
            }}
            costSource={costSource}
            onCostSourceChange={setCostSource}
            metric={metric}
            onMetricChange={setMetric}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
            allowsUserGroup
          />
          {loading && (
            <Card>
              <Skeleton className="h-32 w-full rounded-lg bg-muted-soft" />
            </Card>
          )}
          {error !== null && (
            <QueryError
              variant="server"
              title={t('common.failed')}
              onRetry={() => undefined}
              isRetrying={false}
              placement="top"
            />
          )}
          {active === 'empty' && (
            <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" />
          )}
          {(active === 'happy' || active === 'grouped' || active === 'grouped-ratio') && (
            <UsageBarChart
              trend={trend}
              metric={metric}
              granularity={granularity}
              range={range}
              seriesLabelFor={key => key}
              accessibilityLabel={t('usage.chartA11yPeriod', {
                metric: metricLabel,
                granularity: t('usage.granularity.day'),
              })}
            />
          )}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
