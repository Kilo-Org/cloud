/* eslint-disable max-lines -- the adoption report owns its score, timeline, distribution and metric charts */
import { useTranslation } from 'react-i18next';
import { I18nManager, useColorScheme, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { formatCalendarDate, formatNumber } from '@/lib/format';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import {
  type AIAdoptionBucketTone,
  type AIAdoptionDay,
  type AIAdoptionHistogramBucket,
  type AIAdoptionMetric,
} from './ai-adoption-data';

const PLOT_HEIGHT = 168;
const SCORE_BAR_HEIGHT = 10;
const METRIC_MAX = {
  frequency: 40,
  depth: 40,
  coverage: 20,
} satisfies Record<AIAdoptionMetric, number>;

function metricFill(metric: AIAdoptionMetric, colors: ThemeColors): string {
  if (metric === 'frequency') {
    return colors.info;
  }
  if (metric === 'depth') {
    return colors.good;
  }
  return colors.warn;
}

function toneFill(tone: AIAdoptionBucketTone, colors: ThemeColors, isDark: boolean): string {
  switch (tone) {
    case 'danger': {
      return colors.destructive;
    }
    case 'warn': {
      return colors.warn;
    }
    case 'info': {
      return colors.info;
    }
    case 'good': {
      return colors.good;
    }
    case 'positive': {
      // The dark palette's primary is a neon accent; the softer selection tone
      // keeps the top score band distinct from the mint `good` band beside it.
      return isDark ? colors.selection : colors.primary;
    }
    default: {
      return colors.mutedForeground;
    }
  }
}

function mirrorX(left: number, width: number, mirrored: boolean): number {
  return mirrored ? 100 - left - width : left;
}

function metricAxisValues(max: number): readonly number[] {
  return [max, Math.round(max / 2), 0];
}

function distributionAxisValues(peak: number): readonly number[] {
  if (peak <= 0) {
    return [0];
  }
  if (peak === 1) {
    return [1, 0];
  }
  return [peak, peak / 2, 0];
}

function axisDays(days: readonly AIAdoptionDay[]): string[] {
  const candidates = [days[0]?.day, days[Math.floor((days.length - 1) / 2)]?.day, days.at(-1)?.day];
  const result: string[] = [];
  for (const day of candidates) {
    if (day !== undefined && !result.includes(day)) {
      result.push(day);
    }
  }
  return result;
}

const DISTRIBUTION_LEGEND = [
  { tone: 'danger', labelKey: 'usage.aiAdoption.scoreBandVeryLow', swatchClass: 'bg-destructive' },
  { tone: 'warn', labelKey: 'usage.aiAdoption.scoreBandLow', swatchClass: 'bg-warn' },
  { tone: 'info', labelKey: 'usage.aiAdoption.scoreBandModerate', swatchClass: 'bg-info' },
  { tone: 'good', labelKey: 'usage.aiAdoption.scoreBandStrong', swatchClass: 'bg-good' },
  {
    tone: 'positive',
    labelKey: 'usage.aiAdoption.scoreBandHigh',
    swatchClass: 'bg-primary dark:bg-selection',
  },
] as const satisfies readonly {
  tone: AIAdoptionBucketTone;
  labelKey: string;
  swatchClass: string;
}[];

/** The latest score out of 100 as a horizontal bar in the theme's ink. */
export function AIAdoptionScoreProgress({ score }: Readonly<{ score: number | null }>) {
  const colors = useThemeColors();
  const mirrored = I18nManager.isRTL;
  const fillWidth = Math.min(100, Math.max(0, score ?? 0));
  return (
    <Svg
      width="100%"
      height={SCORE_BAR_HEIGHT}
      viewBox="0 0 100 10"
      preserveAspectRatio="none"
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Rect x={0} y={0} width={100} height={10} fill={colors.ringTrack} />
      {fillWidth > 0 && (
        <Rect
          x={mirrorX(0, fillWidth, mirrored)}
          y={0}
          width={fillWidth}
          height={10}
          fill={colors.good}
        />
      )}
    </Svg>
  );
}

type AIAdoptionTimelineChartProps = Readonly<{
  days: readonly AIAdoptionDay[];
  accessibilityLabel: string;
}>;

/** Daily stacked bars: frequency, depth and coverage summing to the day's score. */
export function AIAdoptionTimelineChart({
  days,
  accessibilityLabel,
}: Readonly<AIAdoptionTimelineChartProps>) {
  const colors = useThemeColors();
  const { i18n } = useTranslation();
  const mirrored = I18nManager.isRTL;
  const step = 100 / Math.max(days.length, 1);
  const barWidth = step * 0.64;
  const first = days[0]?.day;
  const last = days.at(-1)?.day;
  return (
    <View className="gap-2">
      <Card accessible accessibilityRole="image" accessibilityLabel={accessibilityLabel}>
        <Svg
          width="100%"
          height={PLOT_HEIGHT}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          {days.map((day, index) => {
            if (day.total === null) {
              return null;
            }
            const left = index * step + (step - barWidth) / 2;
            const x = mirrorX(left, barWidth, mirrored);
            let base = 100;
            const segments: readonly [number, string][] = [
              [day.frequency ?? 0, colors.info],
              [day.depth ?? 0, colors.good],
              [day.coverage ?? 0, colors.warn],
            ];
            return segments.map(([value, fill], segmentIndex) => {
              const height = Math.min(100, Math.max(0, value));
              base -= height;
              if (height <= 0) {
                return null;
              }
              return (
                <Rect
                  key={`${day.day}-${segmentIndex}`}
                  x={x}
                  y={base}
                  width={barWidth}
                  height={height}
                  fill={fill}
                />
              );
            });
          })}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {first !== undefined && (
        <View className="flex-row justify-between">
          <Text variant="caption">{formatCalendarDate(first, i18n.language)}</Text>
          {last !== undefined && last !== first && (
            <Text variant="caption">{formatCalendarDate(last, i18n.language)}</Text>
          )}
        </View>
      )}
    </View>
  );
}

type AIAdoptionDistributionChartProps = Readonly<{
  buckets: readonly AIAdoptionHistogramBucket[];
  accessibilityLabel: string;
}>;

/** Histogram of anonymized user scores in five-point buckets. */
export function AIAdoptionDistributionChart({
  buckets,
  accessibilityLabel,
}: Readonly<AIAdoptionDistributionChartProps>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const isDark = useColorScheme() === 'dark';
  const mirrored = I18nManager.isRTL;
  let peak = 0;
  for (const bucket of buckets) {
    peak = Math.max(peak, bucket.count);
  }
  const step = 100 / Math.max(buckets.length, 1);
  const barWidth = step * 0.7;
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text variant="heading">{t('usage.aiAdoption.scoreDistributionTitle')}</Text>
        <Text variant="muted">{t('usage.aiAdoption.scoreDistributionSubtitle')}</Text>
      </View>
      <Card accessible accessibilityRole="image" accessibilityLabel={accessibilityLabel}>
        <View className="gap-2">
          <Text variant="caption">{t('usage.aiAdoption.axisUsers')}</Text>
          <View className="flex-row gap-2">
            <View className="h-48 justify-between">
              {distributionAxisValues(peak).map(value => (
                <Text key={value} variant="caption">
                  {formatNumber(value, i18n.language, { maximumFractionDigits: 1 })}
                </Text>
              ))}
            </View>
            <View className="flex-1 gap-1">
              <Svg
                width="100%"
                height={PLOT_HEIGHT}
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                accessibilityElementsHidden
                importantForAccessibility="no"
              >
                {buckets.map((bucket, index) => {
                  if (bucket.count <= 0 || peak <= 0) {
                    return null;
                  }
                  const height = Math.max((bucket.count / peak) * 100, 1.5);
                  const left = index * step + (step - barWidth) / 2;
                  return (
                    <Rect
                      key={bucket.min}
                      x={mirrorX(left, barWidth, mirrored)}
                      y={100 - height}
                      width={barWidth}
                      height={height}
                      fill={toneFill(bucket.tone, colors, isDark)}
                    />
                  );
                })}
                <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
              </Svg>
              <View className="flex-row justify-between">
                <Text variant="caption">0</Text>
                <Text variant="caption">50</Text>
                <Text variant="caption">100</Text>
              </View>
            </View>
          </View>
          <Text variant="caption">{t('usage.aiAdoption.axisScore')}</Text>
        </View>
      </Card>
      <View className="flex-row flex-wrap gap-x-3 gap-y-2">
        {DISTRIBUTION_LEGEND.map(item => (
          <View key={item.tone} className="flex-row items-center gap-1.5">
            <View className={cn('h-2.5 w-2.5 rounded-sm', item.swatchClass)} />
            <Text variant="caption">{t(item.labelKey)}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

type AIAdoptionMetricChartProps = Readonly<{
  days: readonly AIAdoptionDay[];
  metric: AIAdoptionMetric;
  accessibilityLabel: string;
}>;

/** A single metric's daily bars for the detail sheet, with gaps left empty. */
export function AIAdoptionMetricChart({
  days,
  metric,
  accessibilityLabel,
}: Readonly<AIAdoptionMetricChartProps>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const mirrored = I18nManager.isRTL;
  const fill = metricFill(metric, colors);
  const step = 100 / Math.max(days.length, 1);
  const barWidth = step * 0.64;
  const max = METRIC_MAX[metric];
  const dates = axisDays(days);
  const hasGap = days.some(day => day[metric] === null);
  return (
    <View className="gap-2">
      <Card accessible accessibilityRole="image" accessibilityLabel={accessibilityLabel}>
        <View className="gap-2">
          <Text variant="caption">{t('usage.aiAdoption.trendAxisScore')}</Text>
          <View className="flex-row gap-2">
            <View className="h-48 justify-between">
              {metricAxisValues(max).map(value => (
                <Text key={value} variant="caption">
                  {value}
                </Text>
              ))}
            </View>
            <View className="flex-1 gap-1">
              <Svg
                width="100%"
                height={PLOT_HEIGHT}
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                accessibilityElementsHidden
                importantForAccessibility="no"
              >
                {days.map((day, index) => {
                  const value = day[metric];
                  if (value === null || value <= 0) {
                    return null;
                  }
                  const height = Math.max(Math.min(100, (value / max) * 100), 1.5);
                  const left = index * step + (step - barWidth) / 2;
                  return (
                    <Rect
                      key={`${day.day}-${metric}`}
                      x={mirrorX(left, barWidth, mirrored)}
                      y={100 - height}
                      width={barWidth}
                      height={height}
                      fill={fill}
                    />
                  );
                })}
                <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
              </Svg>
              <View className="flex-row justify-between">
                {dates.map(day => (
                  <Text key={day} variant="caption">
                    {formatCalendarDate(day, i18n.language)}
                  </Text>
                ))}
              </View>
            </View>
          </View>
        </View>
      </Card>
      {hasGap && <Text variant="caption">{t('usage.aiAdoption.chartGapNote')}</Text>}
    </View>
  );
}
