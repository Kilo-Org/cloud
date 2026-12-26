/* eslint-disable max-lines -- the chart owns single-series, stacked, side-by-side and legend rendering */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import Svg, { Rect } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { I18nManager, useColorScheme, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { formatCalendarDate, formatClockTime } from '@/lib/format';
import { type UsageSplitBy } from '@/lib/hooks/use-usage-analytics';
import { type UsageGranularity, type UsageRange } from '@/lib/hooks/usage-window';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type UsageMetric } from './usage-format';
import {
  isAdditiveUsageMetric,
  OTHER_KEY,
  type UsageTrendDatum,
  type UsageTrendSeries,
} from './usage-trend';

type UsageBarPoint = { datetime: string; value: number };

type UsageBarChartSeries = Readonly<{
  key: string;
  label?: string;
  color?: string;
  values: readonly (number | null)[];
}>;

type UsageBarRect = {
  key: string;
  left: number;
  width: number;
  y: number;
  height: number;
  fill: string;
};

type StackedBarsInput = {
  series: readonly UsageBarChartSeries[];
  bucketIndex: number;
  slotStart: number;
  slotWidth: number;
  peak: number;
};

function buildStackedBars({
  series,
  bucketIndex,
  slotStart,
  slotWidth,
  peak,
}: StackedBarsInput): UsageBarRect[] {
  const bars: UsageBarRect[] = [];
  let stackHeight = 0;
  for (const entry of series) {
    const value = entry.values[bucketIndex];
    if (value !== null && value !== undefined && value > 0 && peak > 0) {
      const remaining = 100 - stackHeight;
      const height = Math.min(remaining, Math.max((value / peak) * 100, MIN_VISIBLE_HEIGHT));
      if (height > 0) {
        bars.push({
          key: `${entry.key}:${bucketIndex}`,
          left: slotStart,
          width: slotWidth,
          y: 100 - stackHeight - height,
          height,
          fill: entry.color ?? paletteColor(0, entry.key),
        });
        stackHeight += height;
      }
    }
  }
  return bars;
}

type UsageBarChartProps = {
  /** One bucket per point, oldest first, with the metric's own unit. */
  points?: readonly UsageBarPoint[];
  /** Grouped series aligned with `datetimes`, oldest first. */
  series?: readonly UsageBarChartSeries[];
  datetimes?: readonly string[];
  /** Raw trend rows and keys, for callers that pass the server builder output directly. */
  chartData?: readonly UsageTrendDatum[];
  seriesKeys?: readonly string[];
  /** The built trend result from `buildUsageTrendSeries`. */
  trend?: UsageTrendSeries;
  seriesLabelFor?: (key: string) => string;
  metric?: UsageMetric;
  granularity?: UsageGranularity;
  period?: UsageRange;
  otherCount?: number;
  splitBy?: UsageSplitBy;
  userLabels?: ReadonlyMap<string, string>;
  /** Names what the bars measure; the caption under them stays readable without it. */
  accessibilityLabel: string;
};

const PLOT_HEIGHT = 120;
/**
 * A bar whose value rounds to nothing still has to be visible: 1.5 units of the
 * 100-unit plot is about two device pixels at the standard height.
 */
const MIN_VISIBLE_HEIGHT = 1.5;

const PALETTE = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#6366f1',
  '#84cc16',
] as const;
const OTHER_COLOR = '#6b7280';

function paletteColor(index: number, key: string): string {
  if (key === OTHER_KEY) {
    return OTHER_COLOR;
  }
  return PALETTE[index % PALETTE.length] ?? '#3b82f6';
}

function humanizeKey(value: string, locale: string): string {
  if (value === '') {
    return value;
  }
  return value
    .replaceAll(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(word => word.charAt(0).toLocaleUpperCase(locale) + word.slice(1).toLocaleLowerCase(locale))
    .join(' ');
}

// eslint-disable-next-line max-params -- datetime, granularity, period and locale are independent formatting inputs
function axisLabel(
  datetime: string,
  granularity: UsageGranularity | undefined,
  period: UsageRange | undefined,
  locale: string
): string {
  if (granularity === 'hour') {
    const date = new Date(datetime);
    if (!Number.isNaN(date.getTime())) {
      const clock = formatClockTime(date, locale, 'UTC');
      if (period === 'today' || period === 'yesterday') {
        return clock;
      }
      return `${formatCalendarDate(datetime.slice(0, 10), locale)} ${clock}`;
    }
    return datetime;
  }
  return formatCalendarDate(datetime.includes('T') ? datetime.slice(0, 10) : datetime, locale);
}

/**
 * Bars over the selected window, drawn in a fixed 100x100 view box that
 * stretches to the row — no measurement pass, so the chart paints on its first
 * frame and keeps its height through rotation. Additive grouped series stack
 * inside each bucket; non-additive grouped series sit side by side.
 */
export function UsageBarChart({
  points,
  series,
  datetimes,
  chartData,
  seriesKeys,
  trend,
  seriesLabelFor,
  metric,
  granularity,
  period,
  otherCount,
  splitBy,
  userLabels,
  accessibilityLabel,
}: Readonly<UsageBarChartProps>) {
  const colors = useThemeColors();
  // In dark mode the full-chart accent is the softer `--selection` tone, the
  // same swap large accent fills make elsewhere (the device-session badge);
  // light mode stays on `primary`.
  const barFill = useColorScheme() === 'dark' ? colors.selection : colors.primary;
  const { t, i18n } = useTranslation();
  const locale = i18n.language;

  const groupedResult =
    trend ??
    (chartData !== undefined || seriesKeys !== undefined
      ? {
          chartData: chartData ?? [],
          seriesKeys: seriesKeys ?? [],
          otherCount: otherCount ?? 0,
        }
      : undefined);
  const legacySingleSeries = series === undefined && groupedResult === undefined;

  const labelForKey = (key: string, count: number): string => {
    if (key === OTHER_KEY) {
      return t('usage.trend.otherSeries', { total: count });
    }
    if (seriesLabelFor !== undefined) {
      const resolved = seriesLabelFor(key);
      if (resolved !== '') {
        return resolved;
      }
    }
    if (splitBy === 'feature' || splitBy === 'mode') {
      return humanizeKey(key, locale);
    }
    if (splitBy === 'inferenceProvider') {
      return inferenceProviderName(key);
    }
    if (splitBy === 'user') {
      return userLabels?.get(key) ?? key;
    }
    return key || '—';
  };

  let resolvedDatetimes: readonly string[] = [];
  let resolvedSeries: UsageBarChartSeries[] = [];
  if (legacySingleSeries && points !== undefined) {
    resolvedDatetimes = points.map(point => point.datetime);
    resolvedSeries = [
      {
        key: 'value',
        color: barFill,
        values: points.map(point => point.value),
      },
    ];
  } else if (series !== undefined) {
    resolvedDatetimes =
      datetimes ??
      groupedResult?.chartData.map(row => row.datetime) ??
      points?.map(point => point.datetime) ??
      [];
    resolvedSeries = series.map((entry, index) => ({
      key: entry.key,
      label: entry.label ?? labelForKey(entry.key, otherCount ?? 0),
      color: entry.color ?? paletteColor(index, entry.key),
      values: entry.values,
    }));
  } else if (groupedResult !== undefined) {
    resolvedDatetimes = datetimes ?? groupedResult.chartData.map(row => row.datetime);
    resolvedSeries = groupedResult.seriesKeys.map((key, index) => ({
      key,
      label: labelForKey(key, groupedResult.otherCount),
      color: paletteColor(index, key),
      values: groupedResult.chartData.map(row => {
        const value = row[key];
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- trend rows carry a string datetime beside numeric bucket values
        return typeof value === 'number' ? value : null;
      }),
    }));
  }

  const bucketCount = resolvedDatetimes.length;
  const seriesCount = resolvedSeries.length;
  const additive = isAdditiveUsageMetric(metric ?? 'cost');
  const stacked = !legacySingleSeries && additive && seriesCount > 1;
  const step = 100 / Math.max(bucketCount, 1);
  const slotWidth = step * 0.64;
  const sideBySideWidth = seriesCount > 0 ? slotWidth / seriesCount : slotWidth;

  let peak = 0;
  if (stacked) {
    for (let bucketIndex = 0; bucketIndex < bucketCount; bucketIndex += 1) {
      let total = 0;
      for (const entry of resolvedSeries) {
        const value = entry.values[bucketIndex] ?? 0;
        if (value > 0) {
          total += value;
        }
      }
      peak = Math.max(peak, total);
    }
  } else {
    for (const entry of resolvedSeries) {
      for (const value of entry.values) {
        if (value !== null && value > peak) {
          peak = value;
        }
      }
    }
  }

  // The date row is a flex row, so a right-to-left layout puts the oldest date
  // on the right. The SVG paints in its own coordinate space and React Native
  // does not mirror it, so the bars are placed on the mirrored axis by hand to
  // stay under their dates.
  const mirrored = I18nManager.isRTL;
  const first = resolvedDatetimes[0];
  const last = resolvedDatetimes.at(-1);

  const bars: UsageBarRect[] = [];
  for (let bucketIndex = 0; bucketIndex < bucketCount; bucketIndex += 1) {
    const slotStart = bucketIndex * step + (step - slotWidth) / 2;
    if (stacked) {
      bars.push(
        ...buildStackedBars({
          series: resolvedSeries,
          bucketIndex,
          slotStart,
          slotWidth,
          peak,
        })
      );
    } else {
      for (let seriesIndex = 0; seriesIndex < seriesCount; seriesIndex += 1) {
        const entry = resolvedSeries[seriesIndex];
        const value = entry?.values[bucketIndex];
        if (entry !== undefined && value !== null && value !== undefined && value > 0 && peak > 0) {
          const width = legacySingleSeries ? slotWidth : sideBySideWidth;
          const left = legacySingleSeries ? slotStart : slotStart + seriesIndex * sideBySideWidth;
          const height = Math.max((value / peak) * 100, MIN_VISIBLE_HEIGHT);
          bars.push({
            key: `${entry.key}:${bucketIndex}`,
            left,
            width,
            y: 100 - height,
            height,
            fill: entry.color ?? barFill,
          });
        }
      }
    }
  }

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
          {bars.map(bar => (
            <Rect
              key={bar.key}
              x={mirrored ? 100 - bar.left - bar.width : bar.left}
              y={bar.y}
              width={bar.width}
              height={bar.height}
              fill={bar.fill}
            />
          ))}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {first != null && (
        <View className="flex-row justify-between">
          <Text variant="caption">{axisLabel(first, granularity, period, locale)}</Text>
          {last != null && last !== first && (
            <Text variant="caption">{axisLabel(last, granularity, period, locale)}</Text>
          )}
        </View>
      )}
      {!legacySingleSeries && seriesCount > 1 && (
        <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          {resolvedSeries.map((entry, index) => (
            <View key={entry.key} className="flex-row items-center gap-1">
              <Svg
                width={8}
                height={8}
                viewBox="0 0 8 8"
                accessibilityElementsHidden
                importantForAccessibility="no"
              >
                <Rect width={8} height={8} fill={entry.color ?? paletteColor(index, entry.key)} />
              </Svg>
              <Text variant="caption">
                {entry.label ??
                  labelForKey(entry.key, otherCount ?? groupedResult?.otherCount ?? 0)}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
