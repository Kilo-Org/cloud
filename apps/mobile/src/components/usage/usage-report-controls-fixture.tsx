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
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange, type UsageWindow } from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBarChart } from './usage-bar-chart';
import {
  buildUsageTrendChart,
  granularityOptionsForRange,
  splitByOptionsForScope,
  type UsageGranularity,
  usageGranularityLabelKey,
  type UsageMetric,
  usageMetricLabelKey,
  type UsageSplitBy,
  usageTrendSeriesLabel,
} from './usage-report-controls.ts';
import { UsageReportControls } from './usage-report-controls.tsx';

const STATES = [
  'happy',
  'grouped',
  'picker-metric',
  'picker-granularity',
  'picker-split',
  'loading',
  'empty',
  'error',
] as const;
type FixtureState = (typeof STATES)[number];
type FixturePoint = { datetime: string; value: number; label?: string };
type FixtureControlKind = 'metric' | 'granularity' | 'splitBy';

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const ORG_SCOPE: UsageScope = {
  kind: 'organization',
  organizationId: 'org-fixture',
  orgWide: true,
};

const DAILY_WINDOW: UsageWindow = {
  startDate: '2026-12-20T00:00:00.000Z',
  endDate: '2026-12-24T23:59:59.999Z',
};
const HOURLY_WINDOW: UsageWindow = {
  startDate: '2026-12-24T09:00:00.000Z',
  endDate: '2026-12-24T13:00:00.000Z',
};

const DAILY_POINTS: readonly FixturePoint[] = [
  { datetime: '2026-12-20', value: 1_200_000 },
  { datetime: '2026-12-21', value: 2_400_000 },
  { datetime: '2026-12-22', value: 1_800_000 },
  { datetime: '2026-12-23', value: 3_100_000 },
  { datetime: '2026-12-24', value: 2_600_000 },
];

const DAILY_TOKEN_POINTS: readonly FixturePoint[] = [
  { datetime: '2026-12-20', value: 120_000 },
  { datetime: '2026-12-21', value: 240_000 },
  { datetime: '2026-12-22', value: 180_000 },
  { datetime: '2026-12-23', value: 310_000 },
  { datetime: '2026-12-24', value: 260_000 },
];

const GROUPED_POINTS: readonly FixturePoint[] = [
  { datetime: '2026-12-20', value: 320_000, label: 'anthropic/claude-sonnet-4' },
  { datetime: '2026-12-20', value: 180_000, label: 'openai/gpt-5' },
  { datetime: '2026-12-21', value: 410_000, label: 'anthropic/claude-sonnet-4' },
  { datetime: '2026-12-21', value: 220_000, label: 'openai/gpt-5' },
  { datetime: '2026-12-22', value: 260_000, label: 'anthropic/claude-sonnet-4' },
  { datetime: '2026-12-22', value: 300_000, label: 'openai/gpt-5' },
  { datetime: '2026-12-23', value: 520_000, label: 'anthropic/claude-sonnet-4' },
  { datetime: '2026-12-23', value: 190_000, label: 'openai/gpt-5' },
  { datetime: '2026-12-24', value: 380_000, label: 'anthropic/claude-sonnet-4' },
  { datetime: '2026-12-24', value: 240_000, label: 'openai/gpt-5' },
];

const USER_POINTS: readonly FixturePoint[] = [
  { datetime: '2026-12-20', value: 220_000, label: 'Ada Lovelace' },
  { datetime: '2026-12-20', value: 120_000, label: 'Grace Hopper' },
  { datetime: '2026-12-21', value: 310_000, label: 'Ada Lovelace' },
  { datetime: '2026-12-21', value: 160_000, label: 'Grace Hopper' },
  { datetime: '2026-12-22', value: 280_000, label: 'Ada Lovelace' },
  { datetime: '2026-12-22', value: 210_000, label: 'Grace Hopper' },
  { datetime: '2026-12-23', value: 390_000, label: 'Ada Lovelace' },
  { datetime: '2026-12-23', value: 180_000, label: 'Grace Hopper' },
  { datetime: '2026-12-24', value: 340_000, label: 'Ada Lovelace' },
  { datetime: '2026-12-24', value: 200_000, label: 'Grace Hopper' },
];

const HOURLY_POINTS: readonly FixturePoint[] = [
  { datetime: '2026-12-24 09:00:00', value: 12 },
  { datetime: '2026-12-24 10:00:00', value: 28 },
  { datetime: '2026-12-24 11:00:00', value: 19 },
  { datetime: '2026-12-24 12:00:00', value: 34 },
  { datetime: '2026-12-24 13:00:00', value: 23 },
];

type FixtureSettings = {
  scope: UsageScope;
  range: UsageRange;
  metric: UsageMetric;
  granularity: UsageGranularity;
  splitBy: UsageSplitBy;
  points: readonly FixturePoint[];
  window: UsageWindow;
  defaultOpen?: FixtureControlKind;
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureSettings(active: FixtureState): FixtureSettings {
  if (active === 'grouped') {
    return {
      scope: ORG_SCOPE,
      range: '30d',
      metric: 'tokens',
      granularity: 'day',
      splitBy: 'model',
      points: GROUPED_POINTS,
      window: DAILY_WINDOW,
    };
  }
  if (active === 'picker-metric') {
    return {
      scope: PERSONAL_SCOPE,
      range: '30d',
      metric: 'inputTokens',
      granularity: 'day',
      splitBy: 'none',
      points: DAILY_TOKEN_POINTS,
      window: DAILY_WINDOW,
      defaultOpen: 'metric',
    };
  }
  if (active === 'picker-granularity') {
    return {
      scope: PERSONAL_SCOPE,
      range: '7d',
      metric: 'requests',
      granularity: 'hour',
      splitBy: 'none',
      points: HOURLY_POINTS,
      window: HOURLY_WINDOW,
      defaultOpen: 'granularity',
    };
  }
  if (active === 'picker-split') {
    return {
      scope: ORG_SCOPE,
      range: '30d',
      metric: 'tokens',
      granularity: 'day',
      splitBy: 'user',
      points: USER_POINTS,
      window: DAILY_WINDOW,
      defaultOpen: 'splitBy',
    };
  }
  return {
    scope: PERSONAL_SCOPE,
    range: '30d',
    metric: 'cost',
    granularity: 'day',
    splitBy: 'none',
    points: DAILY_POINTS,
    window: DAILY_WINDOW,
  };
}

/**
 * Development-only renderer for the usage report controls and chart states.
 * Each design-gate link selects one fixed state without touching a backend.
 */
export function UsageReportControlsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const settings = fixtureSettings(active);
  const [metric, setMetric] = useState(settings.metric);
  const [granularity, setGranularity] = useState(settings.granularity);
  const [splitBy, setSplitBy] = useState(settings.splitBy);
  const granularityOptions = granularityOptionsForRange(settings.range);
  const splitByOptions = splitByOptionsForScope(settings.scope);
  const chart = buildUsageTrendChart({
    points: settings.points,
    metric,
    granularity,
    splitBy,
    window: settings.window,
  });
  const metricLabel = t(usageMetricLabelKey(metric));
  const chartSeries = chart.series.map(entry => ({
    key: entry.key,
    label: usageTrendSeriesLabel(entry, metricLabel, key => t(key)),
    values: entry.values,
  }));
  const chartAccessibilityLabel =
    granularity === 'day'
      ? t('usage.chartA11y', { metric: metricLabel })
      : t('usage.report.chartA11y', {
          metric: metricLabel,
          granularity: t(usageGranularityLabelKey(granularity)),
        });

  const renderChart = () => {
    if (active === 'loading') {
      return (
        <Card>
          <Skeleton className="h-32 w-full rounded-lg" />
        </Card>
      );
    }
    if (active === 'empty') {
      return (
        <Card>
          <EmptyState
            icon={LineChart}
            title={t('usage.report.chartEmptyTitle')}
            placement="top"
            compact
          />
        </Card>
      );
    }
    if (active === 'error') {
      return (
        <Card>
          <QueryError
            variant="server"
            onRetry={() => undefined}
            isRetrying={false}
            placement="top"
            compact
          />
        </Card>
      );
    }
    return (
      <UsageBarChart
        buckets={chart.buckets}
        series={chartSeries}
        granularity={granularity}
        metric={metric}
        accessibilityLabel={chartAccessibilityLabel}
      />
    );
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <UsageReportControls
            metric={metric}
            onMetricChange={setMetric}
            granularity={granularity}
            granularityOptions={granularityOptions}
            onGranularityChange={setGranularity}
            splitBy={splitBy}
            splitByOptions={splitByOptions}
            onSplitByChange={setSplitBy}
            defaultOpen={settings.defaultOpen}
          />
          {renderChart()}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
