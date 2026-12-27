/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Card } from '@/components/ui/card';
import { LineChart } from '@/components/ui/icons';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { USAGE_RANGE_OPTIONS, type UsageRange } from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBarChart } from './usage-bar-chart';
import {
  buildUsageChartSeries,
  clampGranularityForRange,
  formatUsageMetric,
  granularityOptionsForRange,
  type UsageGranularity,
  type UsageMetric,
  usageMetricLabelKey,
  type UsageSplitBy,
} from './usage-report-controls.ts';
import {
  type UsageReportControlSheet,
  UsageReportControlsRows,
  UsageReportControlsSheet,
} from './usage-report-controls.tsx';

const STATES = [
  'happy',
  'split',
  'sheet-metric',
  'sheet-granularity',
  'sheet-group',
  'loading',
  'empty',
  'error',
] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_DAY_POINTS = [
  { datetime: '2026-12-20', value: 1_200_000 },
  { datetime: '2026-12-21', value: 2_400_000 },
  { datetime: '2026-12-22', value: 1_800_000 },
  { datetime: '2026-12-23', value: 3_100_000 },
  { datetime: '2026-12-24', value: 2_700_000 },
] as const;

const FIXTURE_SPLIT_POINTS = [
  { datetime: '2026-12-21T00:00:00.000Z', value: 900_000, label: 'Claude Sonnet' },
  { datetime: '2026-12-21T00:00:00.000Z', value: 600_000, label: 'GPT-5' },
  { datetime: '2026-12-22T00:00:00.000Z', value: 1_400_000, label: 'Claude Sonnet' },
  { datetime: '2026-12-22T00:00:00.000Z', value: 800_000, label: 'GPT-5' },
  { datetime: '2026-12-23T00:00:00.000Z', value: 1_100_000, label: 'Claude Sonnet' },
  { datetime: '2026-12-23T00:00:00.000Z', value: 1_300_000, label: 'GPT-5' },
] as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function initialSheet(active: FixtureState): UsageReportControlSheet {
  if (active === 'sheet-metric') {
    return 'metric';
  }
  if (active === 'sheet-granularity') {
    return 'granularity';
  }
  if (active === 'sheet-group') {
    return 'group';
  }
  return null;
}

function fixtureRange(active: FixtureState): UsageRange {
  return active === 'split' || active === 'sheet-granularity' ? '7d' : '30d';
}

function fixtureMetric(active: FixtureState): UsageMetric {
  if (active === 'sheet-metric') {
    return 'tokens';
  }
  if (active === 'split') {
    return 'requests';
  }
  return 'cost';
}

function fixtureGranularity(active: FixtureState): UsageGranularity {
  return active === 'sheet-granularity' || active === 'split' ? 'hour' : 'day';
}

function fixtureSplitBy(active: FixtureState): UsageSplitBy {
  return active === 'split' || active === 'sheet-group' ? 'model' : 'none';
}

/**
 * Development-only renderer for the usage report controls and trend states.
 * Each design-gate link selects one still state (`happy`, `split`,
 * `sheet-metric`, `sheet-granularity`, `sheet-group`, `loading`, `empty`,
 * `error`) without touching a backend.
 */
export function UsageReportControlsFixture({ state }: Readonly<{ state?: string }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const active = normalizeState(state);
  const [range, setRange] = useState<UsageRange>(() => fixtureRange(active));
  const [metric, setMetric] = useState<UsageMetric>(() => fixtureMetric(active));
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    fixtureGranularity(active)
  );
  const [splitBy, setSplitBy] = useState<UsageSplitBy>(() => fixtureSplitBy(active));
  const [openSheet, setOpenSheet] = useState<UsageReportControlSheet>(() => initialSheet(active));
  const granularityOptions = granularityOptionsForRange(range);
  const activeGranularity = granularityOptions.includes(granularity) ? granularity : 'day';
  const splitSeries =
    splitBy === 'none' ? undefined : buildUsageChartSeries(FIXTURE_SPLIT_POINTS, metric);
  const rangeOptions = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const changeRange = (nextRange: UsageRange) => {
    setRange(nextRange);
    setGranularity(current => clampGranularityForRange(nextRange, current));
  };

  let preview: ReactNode = null;
  if (active === 'loading') {
    preview = (
      <Card>
        <View className="h-32 items-center justify-center">
          <ActivityIndicator
            size="large"
            color={colors.primary}
            accessibilityLabel={t('common.loading')}
          />
        </View>
      </Card>
    );
  } else if (active === 'empty') {
    preview = <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" compact />;
  } else if (active === 'error') {
    preview = <QueryError variant="server" onRetry={() => undefined} />;
  } else {
    preview = (
      <UsageBarChart
        points={FIXTURE_DAY_POINTS}
        series={splitSeries}
        accessibilityLabel={t('usage.chartA11y', {
          metric: t(usageMetricLabelKey(metric)),
        })}
        formatValue={value => formatUsageMetric(metric, value, i18n.language)}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <SegmentedControl
            options={rangeOptions}
            value={range}
            onChange={changeRange}
            accessibilityLabel={t('usage.rangePicker')}
          />
          <UsageReportControlsRows
            metric={metric}
            granularity={activeGranularity}
            splitBy={splitBy}
            onOpenSheetChange={setOpenSheet}
          />
          {preview}
        </View>
      </DetailScreenScrollView>
      <UsageReportControlsSheet
        metric={metric}
        onMetricChange={setMetric}
        granularity={activeGranularity}
        onGranularityChange={setGranularity}
        granularityOptions={granularityOptions}
        splitBy={splitBy}
        onSplitByChange={setSplitBy}
        canGroupByUser
        openSheet={openSheet}
        onOpenSheetChange={setOpenSheet}
      />
    </View>
  );
}
