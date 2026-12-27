import Svg, { Rect } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { I18nManager, useColorScheme, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';

import {
  formatUsageAxisLabel,
  formatUsageMetricValue,
  OTHER_SERIES_KEY,
  type UsageGranularity,
  type UsageMetric,
  type UsageTrendSeries,
} from './usage-report-controls.ts';

type UsageBarChartPoint = {
  datetime: string;
  value: number;
};

type UsageBarChartProps = {
  /** One legacy single-series point per bucket, oldest first, with the metric's own unit. */
  points?: readonly UsageBarChartPoint[];
  /** Bucket keys for the grouped multi-series form, oldest first. */
  buckets?: readonly string[];
  /** Series values aligned to `buckets`; a null or zero value paints no bar. */
  series?: readonly UsageTrendSeries[];
  granularity?: UsageGranularity;
  metric?: UsageMetric;
  /** Names what the bars measure; the caption under them stays readable without it. */
  accessibilityLabel: string;
};

const PLOT_HEIGHT = 120;
/**
 * A bar whose value rounds to nothing still has to be visible: 1.5 units of the
 * 100-unit plot is about two device pixels at the standard height.
 */
const MIN_VISIBLE_HEIGHT = 1.5;

// Every pair of theme keys stays distinct in both schemes: the dark palette's
// warn/kilocode and good/cloud pairs share a value, so the chart picks the
// distinct semantic and row tokens instead.
const SERIES_COLOR_KEYS: readonly (keyof ThemeColors)[] = [
  'info',
  'good',
  'warn',
  'destructive',
  'agentYuki',
  'agentSky',
  'rowHoney',
  'rowGold',
  'rowSage',
  'rowPine',
];

/**
 * Daily or bucketed bars over the selected window, drawn in a fixed 100x100
 * view box that stretches to the row — no measurement pass, so the chart paints
 * on its first frame and keeps its height through rotation. A single series
 * keeps the original primary/selection fill; a split trend paints grouped bars
 * from the theme palette and names every series in a legend.
 */
export function UsageBarChart({
  points,
  buckets,
  series,
  granularity = 'day',
  metric = 'cost',
  accessibilityLabel,
}: Readonly<UsageBarChartProps>) {
  const colors = useThemeColors();
  // In dark mode the full-chart accent is the softer `--selection` tone, the
  // same swap large accent fills make elsewhere (the device-session badge);
  // light mode stays on `primary`.
  const barFill = useColorScheme() === 'dark' ? colors.selection : colors.primary;
  const { t, i18n } = useTranslation();
  const chartBuckets = buckets ?? points?.map(point => point.datetime) ?? [];
  const chartSeries: readonly UsageTrendSeries[] =
    series !== undefined && series.length > 0
      ? series
      : [{ key: 'value', label: '', values: (points ?? []).map(point => point.value) }];
  const isMultiSeries = chartSeries.length > 1;
  let peak = 0;
  for (const entry of chartSeries) {
    for (const value of entry.values) {
      if (value !== null) {
        peak = Math.max(peak, value);
      }
    }
  }
  const step = 100 / Math.max(chartBuckets.length, 1);
  const groupWidth = step * 0.64;
  const barWidth = isMultiSeries ? groupWidth / chartSeries.length : groupWidth;
  // The date row is a flex row, so a right-to-left layout puts the oldest date
  // on the right. The SVG paints in its own coordinate space and React Native
  // does not mirror it, so the bars are placed on the mirrored axis by hand to
  // stay under their dates.
  const mirrored = I18nManager.isRTL;
  const first = chartBuckets[0];
  const last = chartBuckets.at(-1);
  const colorForSeries = (entry: UsageTrendSeries, index: number): string => {
    if (entry.key === OTHER_SERIES_KEY) {
      return colors.mutedForeground;
    }
    const themeKey = SERIES_COLOR_KEYS[index % SERIES_COLOR_KEYS.length] ?? 'info';
    return colors[themeKey];
  };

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
          {chartBuckets.flatMap((bucket, bucketIndex) =>
            chartSeries.map((entry, seriesIndex) => {
              const value = entry.values[bucketIndex];
              // A zero or absent sample has no bar: a visible stub would claim
              // usage that did not happen.
              if (value === null || value === undefined || value <= 0) {
                return null;
              }
              const height = peak > 0 ? Math.max((value / peak) * 100, MIN_VISIBLE_HEIGHT) : 0;
              const groupLeft = bucketIndex * step + (step - groupWidth) / 2;
              const left = isMultiSeries ? groupLeft + seriesIndex * barWidth : groupLeft;
              return (
                <Rect
                  key={`${entry.key}:${bucket}`}
                  x={mirrored ? 100 - left - barWidth : left}
                  y={100 - height}
                  width={barWidth}
                  height={height}
                  fill={isMultiSeries ? colorForSeries(entry, seriesIndex) : barFill}
                />
              );
            })
          )}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {first !== undefined && (
        <View className="flex-row justify-between">
          <Text variant="caption">{formatUsageAxisLabel(first, granularity, i18n.language)}</Text>
          {last !== undefined && last !== first && (
            <Text variant="caption">{formatUsageAxisLabel(last, granularity, i18n.language)}</Text>
          )}
        </View>
      )}
      {isMultiSeries ? (
        <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
          {chartSeries.map((entry, index) => {
            let seriesPeak = 0;
            for (const value of entry.values) {
              if (value !== null) {
                seriesPeak = Math.max(seriesPeak, value);
              }
            }
            const valueLabel = formatUsageMetricValue(metric, seriesPeak, i18n.language);
            const legendLabel = t('usage.report.legendItem', {
              series: entry.label,
              value: valueLabel,
            });
            return (
              <View
                key={entry.key}
                className="flex-row items-center gap-1.5"
                accessible
                accessibilityRole="text"
                accessibilityLabel={legendLabel}
              >
                <View
                  className="h-2.5 w-2.5 rounded-full"
                  // eslint-disable-next-line react-native/no-inline-styles -- the series color comes from the theme palette
                  style={{ backgroundColor: colorForSeries(entry, index) }}
                />
                <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
                  {entry.label}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
