import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { formatCalendarDate, formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

import {
  buildTrendData,
  OTHER_KEY,
  type UsageMetric,
  type UsageTimeseries,
  type UsageTrendCoverage,
  type UsageTrendRange,
} from './usage-trend-data';

const PLOT_HEIGHT = 120;
/**
 * Headroom above the peak and below zero keeps the round stroke and its end
 * caps inside the 100-unit view box, so a peak never overshoots the top
 * gridline it is labelled against.
 */
const PLOT_TOP = 4;
const PLOT_BOTTOM = 97;
const PLOT_MIDDLE = (PLOT_TOP + PLOT_BOTTOM) / 2;
const LTR_DIRECTION = { direction: 'ltr' } as const;
const SERIES_COLORS = [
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

type UsageTrendChartProps = Readonly<{
  data: UsageTimeseries | undefined;
  metric: UsageMetric;
  dateRange: UsageTrendRange;
  coverage?: UsageTrendCoverage | null;
  seriesLabelFor?: (key: string) => string;
  accessibilityLabel: string;
}>;

type PlotPoint = Readonly<{ x: number; y: number }> | null;

function colorForSeries(key: string, index: number): string {
  return key === OTHER_KEY
    ? OTHER_COLOR
    : (SERIES_COLORS[index % SERIES_COLORS.length] ?? OTHER_COLOR);
}

function roundCoordinate(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, '');
}

function buildPath(points: readonly PlotPoint[]): string {
  let path = '';
  let previous: PlotPoint = null;
  for (const point of points) {
    if (point === null) {
      previous = null;
    } else {
      const command = previous === null ? 'M' : 'L';
      path += `${command}${roundCoordinate(point.x)} ${roundCoordinate(point.y)} `;
      previous = point;
    }
  }
  return path.trim();
}

function numericValue(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  // SAFETY: chart rows hold only the datetime string and numeric-or-null series values.
  return value as number;
}

function formatTrendAxisValue(metric: UsageMetric, value: number, locale: string): string {
  switch (metric) {
    case 'cost': {
      return formatUsageCost(value, locale);
    }
    case 'costPerRequest': {
      return formatUsageCostPrecise(value, locale);
    }
    case 'errorRate':
    case 'cacheHitRatio': {
      return `${formatNumber(value * 100, locale, { maximumFractionDigits: 1 })}%`;
    }
    case 'avgLatencyMs':
    case 'avgGenerationTimeMs': {
      return value >= 1000
        ? `${formatNumber(value / 1000, locale, { maximumFractionDigits: 2 })}s`
        : `${formatNumber(Math.round(value), locale)}ms`;
    }
    case 'outputInputRatio': {
      return `${formatNumber(value, locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}x`;
    }
    case 'requests':
    case 'tokens':
    case 'inputTokens':
    case 'outputTokens':
    case 'tokensPerRequest': {
      return formatNumber(value, locale, { notation: 'compact', maximumFractionDigits: 1 });
    }
    default: {
      return formatNumber(value, locale);
    }
  }
}

/**
 * The usage trend chart: one line per series over the selected window, drawn in
 * a fixed 100x100 view box that stretches to the card without a measure pass.
 * Time is chronological on both axes regardless of interface direction, so the
 * plot and its date row stay left-to-right in right-to-left locales.
 */
export function UsageTrendChart({
  data,
  metric,
  dateRange,
  coverage,
  seriesLabelFor,
  accessibilityLabel,
}: UsageTrendChartProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const [hiddenKeys, setHiddenKeys] = useState<readonly string[]>([]);
  const trend = useMemo(
    () => buildTrendData(data, metric, dateRange, coverage),
    [data, metric, dateRange, coverage]
  );
  const count = trend.chartData.length;
  const visibleKeys = trend.seriesKeys.filter(key => !hiddenKeys.includes(key));
  const labelFor = (key: string): string => {
    if (key === OTHER_KEY) {
      return t('agentChat.sessionFilter.platformOther');
    }
    const resolved = seriesLabelFor?.(key) ?? key;
    return resolved === '' ? t('common.unknown') : resolved;
  };

  let peak = 0;
  for (const row of trend.chartData) {
    for (const key of visibleKeys) {
      const value = numericValue(row[key]);
      if (value !== null) {
        peak = Math.max(peak, value);
      }
    }
  }
  const xFor = (index: number): number => {
    if (count <= 1) {
      return 50;
    }
    return (index / (count - 1)) * 100;
  };
  const yFor = (value: number): number =>
    peak > 0 ? PLOT_BOTTOM - (value / peak) * (PLOT_BOTTOM - PLOT_TOP) : PLOT_BOTTOM;
  const pointsFor = (key: string): PlotPoint[] =>
    trend.chartData.map((row, index) => {
      const value = numericValue(row[key]);
      return value === null ? null : { x: xFor(index), y: yFor(value) };
    });

  const first = trend.chartData[0]?.datetime;
  const last = trend.chartData.at(-1)?.datetime;
  const axisValues = [peak, peak / 2, 0];
  // The catalogs use Western digits in their static copy; keep the dynamic date
  // labels consistent with them instead of switching to Arabic-Indic digits.
  const dateLocale = i18n.language.startsWith('ar') ? `${i18n.language}-u-nu-latn` : i18n.language;

  return (
    <View className="gap-2">
      <Card accessible accessibilityRole="image" accessibilityLabel={accessibilityLabel}>
        <View className="flex-row gap-2" style={LTR_DIRECTION}>
          <View
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="justify-between py-1"
          >
            {axisValues.map((value, index) => (
              <Text key={index} variant="caption" {...HIDDEN_LABEL_PROPS}>
                {formatTrendAxisValue(metric, value, i18n.language)}
              </Text>
            ))}
          </View>
          <View className="flex-1">
            <Svg
              width="100%"
              height={PLOT_HEIGHT}
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              accessibilityElementsHidden
              importantForAccessibility="no"
            >
              <Rect x={0} y={PLOT_TOP - 0.2} width={100} height={0.4} fill={colors.ringTrack} />
              <Rect x={0} y={PLOT_MIDDLE - 0.2} width={100} height={0.4} fill={colors.ringTrack} />
              {visibleKeys.map((key, index) => {
                const points = pointsFor(key);
                const path = buildPath(points);
                const color = colorForSeries(key, index);
                return (
                  <Path
                    key={key}
                    d={path}
                    stroke={color}
                    strokeWidth={2}
                    fill="none"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                );
              })}
              {visibleKeys.flatMap((key, index) => {
                const points = pointsFor(key);
                const color = colorForSeries(key, index);
                return points.flatMap((point, pointIndex) => {
                  if (point === null) {
                    return [];
                  }
                  const previous = points[pointIndex - 1];
                  const next = points[pointIndex + 1];
                  const hasPrevious = previous !== undefined && previous !== null;
                  const hasNext = next !== undefined && next !== null;
                  if (hasPrevious || hasNext) {
                    return [];
                  }
                  return [
                    <Circle
                      key={`${key}-dot-${pointIndex}`}
                      cx={point.x}
                      cy={point.y}
                      r={2}
                      fill={color}
                    />,
                  ];
                });
              })}
              <Rect x={0} y={PLOT_BOTTOM - 0.2} width={100} height={0.4} fill={colors.ringTrack} />
            </Svg>
          </View>
        </View>
      </Card>
      {first !== undefined && (
        <View className="flex-row justify-between" style={LTR_DIRECTION}>
          <Text variant="caption">{formatCalendarDate(first.slice(0, 10), dateLocale)}</Text>
          {last !== undefined && last !== first && (
            <Text variant="caption">{formatCalendarDate(last.slice(0, 10), dateLocale)}</Text>
          )}
        </View>
      )}
      {trend.seriesKeys.length > 1 && (
        <View className="flex-row flex-wrap gap-2" accessibilityLabel={t('usage.trend.legend')}>
          {trend.seriesKeys.map((key, index) => {
            const visible = !hiddenKeys.includes(key);
            const label = labelFor(key);
            return (
              <Button
                key={key}
                variant="outline"
                size="sm"
                testID={`usage-trend-legend-${key}`}
                accessibilityLabel={label}
                accessibilityState={{ selected: visible }}
                onPress={() => {
                  setHiddenKeys(current =>
                    current.includes(key)
                      ? current.filter(candidate => candidate !== key)
                      : [...current, key]
                  );
                }}
              >
                <Svg width={8} height={8}>
                  <Circle cx={4} cy={4} r={4} fill={colorForSeries(key, index)} />
                </Svg>
                <Text variant="caption">{label}</Text>
              </Button>
            );
          })}
        </View>
      )}
    </View>
  );
}
