/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useColorScheme, View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { LineChart, RotateCcw } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  defaultGranularityForRange,
  type UsageGranularity,
  type UsageRange,
} from '@/lib/hooks/usage-window';

import { UsageBarChart } from './usage-bar-chart';
import { UsageGranularityPicker, UsagePeriodPicker } from './usage-period-picker';

const STATES = ['happy-hour', 'happy-day', 'happy-month', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

type FixturePoint = { datetime: string; value: number };
type FixtureInitialState = { range: UsageRange; granularity: UsageGranularity };

const HOUR_MS = 60 * 60 * 1000;

const CHART_A11Y_KEYS = {
  hour: 'usage.chartA11yHour',
  day: 'usage.chartA11y',
  week: 'usage.chartA11yWeek',
  month: 'usage.chartA11yMonth',
} satisfies Record<UsageGranularity, string>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy-hour';
}

function initialState(active: FixtureState): FixtureInitialState {
  if (active === 'happy-day' || active === 'empty') {
    return { range: '30d', granularity: 'day' };
  }
  if (active === 'happy-month') {
    return { range: '1y', granularity: 'month' };
  }
  return { range: '7d', granularity: 'hour' };
}

function hourlyPoints(): FixturePoint[] {
  const start = Date.UTC(2026, 10, 11);
  return Array.from({ length: 24 }, (_, index) => ({
    datetime: new Date(start + index * HOUR_MS).toISOString(),
    value: ((index * 7) % 11) + 1,
  }));
}

function dailyPoints(): FixturePoint[] {
  const start = Date.UTC(2026, 9, 14);
  return Array.from({ length: 30 }, (_, index) => ({
    datetime: new Date(start + index * 24 * HOUR_MS).toISOString().slice(0, 10),
    value: ((index * 5) % 13) + 1,
  }));
}

function weeklyPoints(): FixturePoint[] {
  const start = Date.UTC(2026, 9, 5);
  return Array.from({ length: 6 }, (_, index) => ({
    datetime: new Date(start + index * 7 * 24 * HOUR_MS).toISOString().slice(0, 10),
    value: ((index * 3) % 9) + 2,
  }));
}

function monthlyPoints(): FixturePoint[] {
  return Array.from({ length: 13 }, (_, index) => ({
    datetime: new Date(Date.UTC(2025, 10 + index, 1)).toISOString().slice(0, 10),
    value: ((index * 4) % 10) + 2,
  }));
}

function fixturePoints(granularity: UsageGranularity): FixturePoint[] {
  if (granularity === 'hour') {
    return hourlyPoints();
  }
  if (granularity === 'day') {
    return dailyPoints();
  }
  if (granularity === 'week') {
    return weeklyPoints();
  }
  return monthlyPoints();
}

/**
 * The error state's retry action matches the selected period chip's accent in
 * both schemes: light's brand olive, and dark's lifted `--selection` olive
 * instead of the bright `--primary` yellow.
 */
function FixtureRetryAction() {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const dark = useColorScheme() === 'dark';
  return (
    <Button
      size="sm"
      className={`${STATE_ACTION_CLASS} bg-primary dark:bg-selection`}
      accessibilityLabel={t('common.retry')}
      onPress={() => undefined}
    >
      <RotateCcw size={16} color={dark ? colors.selectionForeground : colors.primaryForeground} />
      <Text className="text-primary-foreground dark:text-selection-foreground">
        {t('common.retry')}
      </Text>
    </Button>
  );
}

/**
 * Development-only renderer for the usage period and granularity controls.
 * Each design-gate link selects one fixed window, granularity or screen state
 * (`happy-hour`, `happy-day`, `happy-month`, `loading`, `empty`, `error`)
 * without touching a backend.
 */
export function UsagePeriodFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const initial = initialState(active);
  const [range, setRange] = useState<UsageRange>(initial.range);
  const [granularity, setGranularity] = useState<UsageGranularity>(initial.granularity);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <View className="gap-2">
            <UsagePeriodPicker
              range={range}
              onChange={next => {
                setRange(next);
                setGranularity(defaultGranularityForRange(next));
              }}
            />
            <UsageGranularityPicker
              range={range}
              granularity={granularity}
              onChange={setGranularity}
            />
          </View>
          {active === 'loading' && (
            <View className="gap-2">
              <Card>
                <Skeleton className="h-32 w-full rounded-lg" />
              </Card>
              <View className="flex-row justify-between">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-3 w-16" />
              </View>
            </View>
          )}
          {active === 'empty' && (
            <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" />
          )}
          {active === 'error' && (
            <QueryError variant="server" placement="top" action={<FixtureRetryAction />} />
          )}
          {active !== 'loading' && active !== 'empty' && active !== 'error' && (
            <UsageBarChart
              points={fixturePoints(granularity)}
              accessibilityLabel={t(CHART_A11Y_KEYS[granularity], {
                metric: t('common.cost'),
              })}
            />
          )}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
