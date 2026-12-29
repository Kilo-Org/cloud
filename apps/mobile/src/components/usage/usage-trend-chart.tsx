/* eslint-disable max-lines -- the trend chart owns ungrouped bars, grouped lines, markers, legend and four data states. */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Circle, Polyline, Rect } from 'react-native-svg';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { LineChart } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
  type UsageTimeseries,
} from '@/lib/hooks/use-usage-analytics';
import { type UsagePeriod, type UsageWindow } from '@/lib/hooks/usage-window';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';

import { selectUsageErrorView } from './usage-error-view';
import { type UsageDimension, usageDimensionLabelKey } from './usage-filters';
import { UsageBarChart } from './usage-bar-chart';
import {
  buildUsageTrendSeries,
  formatUsageBucketTick,
  formatUsageMetric,
  OTHER_SERIES_KEY,
  UNGROUPED_SERIES_KEY,
  usageMetricLabelKey,
} from './usage-trend';

const PLOT_HEIGHT = 120;
const PLOT_X_PAD = 4;
const PLOT_Y_TOP = 8;
const PLOT_Y_BOTTOM = 90;
const BASELINE_Y = 94;

/** Theme tokens cycled for multi-series lines; every paint comes from the palette. */
const SERIES_COLOR_TOKENS = [
  'primary',
  'info',
  'agentYuki',
  'destructive',
  'agentKilocode',
  'good',
  'agentSky',
  'rowHoney',
  'rowPine',
  'ink2',
] as const satisfies readonly (keyof ThemeColors)[];

type UsageDimensionOrNone = UsageDimension | 'none';

function seriesColor(colors: ThemeColors, index: number, key: string): string {
  if (key === OTHER_SERIES_KEY) {
    return colors.mutedForeground;
  }
  const token = SERIES_COLOR_TOKENS[index % SERIES_COLOR_TOKENS.length] ?? 'primary';
  return colors[token];
}

type UsageTrendChartProps = Readonly<{
  data: UsageTimeseries | undefined;
  metric: UsageMetric;
  costSource: UsageCostSource;
  granularity: UsageGranularity;
  period: UsagePeriod;
  window: UsageWindow | null;
  splitBy: UsageDimensionOrNone;
  seriesLabelFor?: (key: string) => string;
  loading: boolean;
  error: unknown;
  isRetrying?: boolean;
  onRetry?: () => void;
  accessibilityLabel: string;
}>;

/**
 * The usage trend chart. An ungrouped series renders the existing bar chart;
 * grouped series render one line per dimension value, breaking lines at null
 * (no-sample) buckets and drawing markers for isolated points or a single
 * bucket, with an accessible legend naming each series.
 */
export function UsageTrendChart({
  data,
  metric,
  costSource,
  granularity,
  period,
  window,
  splitBy,
  seriesLabelFor,
  loading,
  error,
  isRetrying = false,
  onRetry,
  accessibilityLabel,
}: UsageTrendChartProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const trend = useMemo(
    () => buildUsageTrendSeries(data?.timeseries, metric, window, granularity),
    [data?.timeseries, granularity, metric, window]
  );
  const metricLabel = t(usageMetricLabelKey(metric, costSource));

  if (error !== null && error !== undefined) {
    const view = selectUsageErrorView(error);
    return (
      <QueryError
        variant={view.variant}
        onRetry={view.showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
        placement="top"
      />
    );
  }

  if (loading) {
    return (
      <Card>
        <Skeleton className="h-32 w-full rounded-lg" />
      </Card>
    );
  }

  if (trend.rows.length === 0) {
    return <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" compact />;
  }

  const formatTick = (value: string) =>
    formatUsageBucketTick(value, granularity, period, i18n.language);
  const first = trend.rows[0]?.datetime;
  const last = trend.rows.at(-1)?.datetime;

  if (!trend.isSplit) {
    const points = trend.rows.map(row => ({
      datetime: row.datetime,
      value: row.values[UNGROUPED_SERIES_KEY] ?? 0,
    }));
    return (
      <UsageBarChart
        points={points}
        accessibilityLabel={accessibilityLabel}
        formatTick={formatTick}
      />
    );
  }

  let peak = 0;
  for (const row of trend.rows) {
    for (const key of trend.seriesKeys) {
      const value = row.values[key];
      if (value !== null && value !== undefined) {
        peak = Math.max(peak, value);
      }
    }
  }
  const mirrored = I18nManager.isRTL;
  const pointCount = trend.rows.length;
  const plotWidth = 100 - PLOT_X_PAD * 2;
  const plotHeight = PLOT_Y_BOTTOM - PLOT_Y_TOP;
  const xFor = (index: number) => {
    const x = pointCount <= 1 ? 50 : PLOT_X_PAD + (index / (pointCount - 1)) * plotWidth;
    return mirrored ? 100 - x : x;
  };
  const yFor = (value: number) => {
    if (peak <= 0) {
      return PLOT_Y_BOTTOM;
    }
    const y = PLOT_Y_TOP + (1 - value / peak) * plotHeight;
    return Math.min(PLOT_Y_BOTTOM, Math.max(PLOT_Y_TOP, y));
  };

  const labelFor = (key: string) => {
    if (key === UNGROUPED_SERIES_KEY) {
      return metricLabel;
    }
    if (key === OTHER_SERIES_KEY) {
      return t('usage.trend.other', { total: trend.otherCount });
    }
    const resolved = seriesLabelFor?.(key) ?? key;
    return resolved || t('usage.unattributed');
  };

  const hiddenCount = trend.hasOther ? 0 : trend.otherCount;
  const splitDimension = splitBy === 'none' ? null : t(usageDimensionLabelKey(splitBy));
  const splitLabel =
    splitDimension === null ? null : t('usage.trend.splitBy', { dimension: splitDimension });
  const showingSuffix =
    hiddenCount > 0
      ? ` ${t('usage.trend.showing', {
          shown: trend.seriesKeys.length,
          total: trend.seriesKeys.length + hiddenCount,
        })}`
      : '';
  const splitCaption = splitLabel === null ? null : `${splitLabel}${showingSuffix}`;
  const firstValue = first === undefined ? undefined : formatTick(first);
  const lastValue = last === undefined ? undefined : formatTick(last);

  return (
    <View className="gap-3">
      <View className="flex-row items-center justify-between gap-2">
        {splitCaption === null ? (
          <View className="flex-1" />
        ) : (
          <Text variant="caption" className="flex-1">
            {splitCaption}
          </Text>
        )}
        <Text variant="caption" className="tabular-nums">
          {formatUsageMetric(metric, peak, i18n.language)}
        </Text>
      </View>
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
            {trend.seriesKeys.map((key, seriesIndex) => {
              const color = seriesColor(colors, seriesIndex, key);
              const segments: { x: number; y: number }[][] = [];
              let current: { x: number; y: number }[] = [];
              for (const [index, row] of trend.rows.entries()) {
                const value = row.values[key];
                if (value === null || value === undefined) {
                  if (current.length > 0) {
                    segments.push(current);
                    current = [];
                  }
                } else {
                  current.push({ x: xFor(index), y: yFor(value) });
                }
              }
              if (current.length > 0) {
                segments.push(current);
              }
              return segments.map((segment, segmentIndex) => {
                if (segment.length === 1) {
                  const point = segment[0];
                  if (point === undefined) {
                    return null;
                  }
                  return (
                    <Circle
                      key={`${key}-${segmentIndex}`}
                      cx={point.x}
                      cy={point.y}
                      r={1.8}
                      fill={color}
                    />
                  );
                }
                const points = segment.map(point => `${point.x},${point.y}`).join(' ');
                return (
                  <Polyline
                    key={`${key}-${segmentIndex}`}
                    points={points}
                    fill="none"
                    stroke={color}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                );
              });
            })}
            <Rect
              x={PLOT_X_PAD}
              y={BASELINE_Y}
              width={plotWidth}
              height={0.8}
              fill={colors.ringTrack}
            />
          </Svg>
        </Card>
        {firstValue !== undefined && (
          <View className="flex-row justify-between">
            <Text variant="caption">{firstValue}</Text>
            {lastValue !== undefined && lastValue !== firstValue && (
              <Text variant="caption">{lastValue}</Text>
            )}
          </View>
        )}
      </View>
      <View className="flex-row flex-wrap gap-x-4 gap-y-1">
        {trend.seriesKeys.map((key, seriesIndex) => {
          const label = labelFor(key);
          const color = seriesColor(colors, seriesIndex, key);
          return (
            <View
              key={key}
              accessible
              accessibilityLabel={label}
              className="flex-row items-center gap-1.5"
            >
              <Svg
                width={10}
                height={10}
                viewBox="0 0 10 10"
                accessibilityElementsHidden
                importantForAccessibility="no"
              >
                <Rect x={0} y={0} width={10} height={10} rx={2} fill={color} />
              </Svg>
              <Text variant="caption">{label}</Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}
