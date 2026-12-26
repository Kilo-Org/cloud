/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type UsageScope, type UsageSplitBy } from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForPeriod,
  USAGE_RANGE_OPTIONS,
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
} from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageTrendChartView, UsageTrendControls, UsageTrendPickerSheet } from './usage-content';
import { formatUsageMetric, type UsageMetric, usageMetricLabelKey } from './usage-format';
import { type UsageTrendSeries } from './usage-trend';

const STATES = ['happy', 'grouped', 'controls-sheet', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const ORG_SCOPE: UsageScope = {
  kind: 'organization',
  organizationId: 'org-fixture',
  orgWide: true,
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const HAPPY_TREND: UsageTrendSeries = {
  chartData: [
    { datetime: '2026-12-02', value: 2_100_000 },
    { datetime: '2026-12-03', value: 3_400_000 },
    { datetime: '2026-12-04', value: 2_800_000 },
    { datetime: '2026-12-05', value: 4_600_000 },
  ],
  seriesKeys: ['value'],
  otherCount: 0,
};

const GROUPED_TREND: UsageTrendSeries = {
  chartData: [
    { datetime: '2026-12-02', 'code-review': 900_000, slack: 600_000, cli: 300_000 },
    { datetime: '2026-12-03', 'code-review': 1_400_000, slack: 900_000, cli: 400_000 },
    { datetime: '2026-12-04', 'code-review': 1_100_000, slack: 1_200_000, cli: 500_000 },
  ],
  seriesKeys: ['code-review', 'slack', 'cli'],
  otherCount: 0,
};

const EMPTY_TREND: UsageTrendSeries = { chartData: [], seriesKeys: [], otherCount: 0 };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function initialMetric(active: FixtureState): UsageMetric {
  if (active === 'grouped') {
    return 'cost';
  }
  if (active === 'empty') {
    return 'errorRate';
  }
  return 'cost';
}

function initialSplitBy(active: FixtureState): UsageSplitBy {
  return active === 'grouped' ? 'feature' : 'none';
}

function fixtureTrend(active: FixtureState): UsageTrendSeries {
  if (active === 'grouped') {
    return GROUPED_TREND;
  }
  if (active === 'happy' || active === 'controls-sheet') {
    return HAPPY_TREND;
  }
  return EMPTY_TREND;
}

/**
 * Development-only renderer for the usage trend controls and chart. Each
 * design-gate link selects one still state (`happy`, `grouped`,
 * `controls-sheet`, `loading`, `empty`, `error`) without touching a backend.
 */
export function UsageTrendsFixture({ state }: Readonly<{ state?: string }>) {
  const { t, i18n } = useTranslation();
  const active = normalizeState(state);
  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForPeriod(DEFAULT_USAGE_RANGE)
  );
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>(() => initialMetric(active));
  const [splitBy, setSplitBy] = useState<UsageSplitBy>(() => initialSplitBy(active));
  const [sheetOpen, setSheetOpen] = useState(active === 'controls-sheet');
  const scope = active === 'grouped' ? ORG_SCOPE : PERSONAL_SCOPE;
  const rangeChoices = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
    selected: option.value === range,
    select: () => {
      setRange(option.value);
      setGranularity(defaultGranularityForPeriod(option.value));
    },
  }));
  const trend = fixtureTrend(active);
  const metricLabel = t(usageMetricLabelKey(metric, costSource));
  const sampleValue = trend.chartData.reduce((total, row) => total + Number(row.value ?? 0), 0);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.personalTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <UsageTrendControls
            scope={scope}
            range={range}
            granularity={granularity}
            costSource={costSource}
            metric={metric}
            splitBy={splitBy}
            onRangeChange={nextRange => {
              setRange(nextRange);
              setGranularity(defaultGranularityForPeriod(nextRange));
            }}
            onGranularityChange={setGranularity}
            onCostSourceChange={setCostSource}
            onMetricChange={setMetric}
            onSplitByChange={setSplitBy}
          />
          <UsageTrendChartView
            trend={trend}
            metric={metric}
            granularity={granularity}
            period={range}
            splitBy={splitBy}
            loading={active === 'loading'}
            error={active === 'error' ? FIXTURE_ERROR : null}
            onRetry={() => undefined}
            accessibilityLabel={`${t('usage.chartA11y', { metric: metricLabel })} · ${formatUsageMetric(metric, sampleValue, i18n.language)}`}
          />
        </View>
      </DetailScreenScrollView>
      {active === 'controls-sheet' ? (
        <UsageTrendPickerSheet
          visible={sheetOpen}
          picker="period"
          choices={rangeChoices}
          hasOpened
          onClose={() => {
            setSheetOpen(false);
          }}
          onDismiss={() => {
            setSheetOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
