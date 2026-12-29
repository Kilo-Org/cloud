/* eslint-disable max-lines -- the chart's stacked-bar, polyline and legend renderers share one SVG frame */
import { type ReactNode, useState } from 'react';
import Svg, { Circle, Polyline, Rect } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { I18nManager, type LayoutChangeEvent, useColorScheme, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { type UsageGranularity, type UsageMetric } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import {
  formatUsageBucketLabel,
  formatUsageMetric,
  isTotalMetric,
  OTHER_SERIES_KEY,
  type UsageTrendData,
} from './usage-trend';

type UsageBarChartProps = Readonly<{
  /** Legacy single-series points; used when `trend` is absent. */
  points?: readonly { datetime: string; value: number }[];
  /** Ranked, gap-filled series from `buildUsageTrendData`. */
  trend?: UsageTrendData;
  metric?: UsageMetric;
  granularity?: UsageGranularity;
  range?: UsageRange;
  /** Resolves a series key to the same label the legend and screen readers announce. */
  seriesLabelFor?: (key: string) => string;
  /** Names what the bars measure; the caption under them stays readable without it. */
  accessibilityLabel: string;
}>;

const PLOT_HEIGHT = 112;
const PLOT_TOP = 8;
const PLOT_BOTTOM_INSET = 8;
const DEFAULT_PLOT_WIDTH = 100;
/**
 * A bar whose value rounds to nothing still has to be visible at the standard
 * plot height; ratios plot as crisp pixel-space polylines and dots.
 */
const MIN_VISIBLE_HEIGHT = 2;
const DOT_RADIUS = 3;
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
const SERIES_SWATCH_CLASSES = [
  'bg-[#3b82f6]',
  'bg-[#10b981]',
  'bg-[#f59e0b]',
  'bg-[#ef4444]',
  'bg-[#8b5cf6]',
  'bg-[#ec4899]',
  'bg-[#14b8a6]',
  'bg-[#f97316]',
  'bg-[#6366f1]',
  'bg-[#84cc16]',
] as const;
const OTHER_SWATCH_CLASS = 'bg-[#6b7280]';

function seriesColor(key: string, index: number): string {
  if (key === OTHER_SERIES_KEY) {
    return OTHER_COLOR;
  }
  return SERIES_COLORS[index % SERIES_COLORS.length] ?? OTHER_COLOR;
}

function seriesSwatchClass(key: string, index: number): string {
  if (key === OTHER_SERIES_KEY) {
    return OTHER_SWATCH_CLASS;
  }
  return SERIES_SWATCH_CLASSES[index % SERIES_SWATCH_CLASSES.length] ?? OTHER_SWATCH_CLASS;
}

function legacyTrend(points: readonly { datetime: string; value: number }[]): UsageTrendData {
  return {
    rows: points.map(point => ({ datetime: point.datetime, values: { value: point.value } })),
    seriesKeys: points.length > 0 ? ['value'] : [],
    otherCount: 0,
  };
}

type PlotFrame = Readonly<{
  width: number;
  height: number;
  top: number;
  bottom: number;
  span: number;
}>;

function plotFrame(width: number, height: number): PlotFrame {
  const top = PLOT_TOP;
  const bottom = Math.max(top + 1, height - PLOT_BOTTOM_INSET);
  return { width, height, top, bottom, span: bottom - top };
}

type PlotGeometry = Readonly<{
  step: number;
  barWidth: number;
  xFor: (index: number, width: number) => number;
  centerX: (index: number) => number;
}>;

function plotGeometry(count: number, plotWidth: number, mirrored: boolean): PlotGeometry {
  const step = plotWidth / Math.max(count, 1);
  const barWidth = step * 0.64;
  const center = (index: number) => index * step + step / 2;
  return {
    step,
    barWidth,
    xFor: (index, width) => {
      const left = index * step + (step - width) / 2;
      return mirrored ? plotWidth - left - width : left;
    },
    centerX: index => (mirrored ? plotWidth - center(index) : center(index)),
  };
}

// eslint-disable-next-line max-params -- the trend, visible keys and chart flags describe one render pass
function seriesPeak(
  trend: UsageTrendData,
  keys: readonly string[],
  additive: boolean,
  unsplit: boolean
): number {
  let peak = 0;
  for (const row of trend.rows) {
    if (!additive) {
      for (const key of keys) {
        const value = row.values[key];
        if (value !== null && value !== undefined && Number.isFinite(value) && value > peak) {
          peak = value;
        }
      }
    } else if (unsplit) {
      const value = row.values.value;
      if (value !== null && value !== undefined && value > peak) {
        peak = value;
      }
    } else {
      let total = 0;
      for (const key of keys) {
        const value = row.values[key];
        if (value !== null && value !== undefined && value > 0) {
          total += value;
        }
      }
      if (total > peak) {
        peak = total;
      }
    }
  }
  return peak;
}

// eslint-disable-next-line max-params -- the trend, geometry, frame, scale and fill describe one bar layer
function buildUnsplitBars(
  trend: UsageTrendData,
  geometry: PlotGeometry,
  frame: PlotFrame,
  peak: number,
  barFill: string
): ReactNode[] {
  const elements: ReactNode[] = [];
  for (const [rowIndex, row] of trend.rows.entries()) {
    const value = row.values.value;
    if (value !== null && value !== undefined && value > 0 && peak > 0) {
      const x = geometry.xFor(rowIndex, geometry.barWidth);
      const height = Math.max((value / peak) * frame.span, MIN_VISIBLE_HEIGHT);
      elements.push(
        <Rect
          key={`${row.datetime}-value`}
          x={x}
          y={frame.bottom - height}
          width={geometry.barWidth}
          height={height}
          fill={barFill}
        />
      );
    }
  }
  return elements;
}

// eslint-disable-next-line max-params -- the trend, keys, geometry and frame describe one stacked bar layer
function buildStackedBars(
  trend: UsageTrendData,
  keys: readonly string[],
  geometry: PlotGeometry,
  frame: PlotFrame,
  peak: number
): ReactNode[] {
  const elements: ReactNode[] = [];
  for (const [rowIndex, row] of trend.rows.entries()) {
    const x = geometry.xFor(rowIndex, geometry.barWidth);
    let cumulative = 0;
    for (const key of keys) {
      const value = row.values[key];
      if (value !== null && value !== undefined && value > 0 && peak > 0) {
        const seriesIndex = trend.seriesKeys.indexOf(key);
        const desired = Math.max((value / peak) * frame.span, MIN_VISIBLE_HEIGHT);
        const height = Math.min(desired, Math.max(0, frame.span - cumulative));
        if (height > 0) {
          const y = frame.bottom - cumulative - height;
          cumulative += height;
          elements.push(
            <Rect
              key={`${row.datetime}-${key}`}
              x={x}
              y={y}
              width={geometry.barWidth}
              height={height}
              fill={seriesColor(key, seriesIndex)}
            />
          );
        }
      }
    }
  }
  return elements;
}

// eslint-disable-next-line max-params -- the trend, keys, geometry, frame and fill describe one bar layer
function buildBars(
  trend: UsageTrendData,
  keys: readonly string[],
  geometry: PlotGeometry,
  frame: PlotFrame,
  peak: number,
  unsplit: boolean,
  barFill: string
): ReactNode[] {
  if (unsplit) {
    return buildUnsplitBars(trend, geometry, frame, peak, barFill);
  }
  return buildStackedBars(trend, keys, geometry, frame, peak);
}

// eslint-disable-next-line max-params -- the trend, keys, geometry and frame describe one polyline layer
function buildLines(
  trend: UsageTrendData,
  keys: readonly string[],
  geometry: PlotGeometry,
  frame: PlotFrame,
  peak: number
): ReactNode[] {
  const elements: ReactNode[] = [];
  for (const key of keys) {
    const seriesIndex = trend.seriesKeys.indexOf(key);
    const color = seriesColor(key, seriesIndex);
    let run: { x: number; y: number }[] = [];
    let runStart = 0;
    const flush = () => {
      if (run.length === 1) {
        const point = run[0];
        if (point) {
          elements.push(
            <Circle
              key={`${key}-dot-${runStart}`}
              cx={point.x}
              cy={point.y}
              r={DOT_RADIUS}
              fill={color}
            />
          );
        }
      } else if (run.length > 1) {
        elements.push(
          <Polyline
            key={`${key}-line-${runStart}`}
            points={run.map(point => `${point.x},${point.y}`).join(' ')}
            fill="none"
            stroke={color}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      }
      run = [];
    };
    for (const [rowIndex, row] of trend.rows.entries()) {
      const value = row.values[key];
      if (value === null || value === undefined || !Number.isFinite(value)) {
        flush();
      } else {
        if (run.length === 0) {
          runStart = rowIndex;
        }
        const ratio = peak > 0 ? Math.min(Math.max(value / peak, 0), 1) : 0;
        run.push({ x: geometry.centerX(rowIndex), y: frame.bottom - ratio * frame.span });
      }
    }
    flush();
  }
  return elements;
}

/**
 * Period-aware bars and trend lines over the selected window, drawn in a
 * measured pixel-space view box so markers stay circular and strokes stay
 * crisp at any width. The axis uses the metric's own unit and the chart keeps
 * its height through rotation.
 *
 * Unsplit additive metrics keep the primary/selection bars; grouped additive
 * metrics stack bars by series; rates and averages draw polylines with isolated
 * dots instead of adding incomparable ratios together.
 */
export function UsageBarChart({
  points,
  trend,
  metric,
  granularity = 'day',
  range,
  seriesLabelFor,
  accessibilityLabel,
}: UsageBarChartProps) {
  const colors = useThemeColors();
  // In dark mode the full-chart accent is the softer `--selection` tone, the
  // same swap large accent fills make elsewhere (the device-session badge);
  // light mode stays on `primary`.
  const barFill = useColorScheme() === 'dark' ? colors.selection : colors.primary;
  const { t, i18n } = useTranslation();
  const [hiddenSeries, setHiddenSeries] = useState<ReadonlySet<string>>(() => new Set());
  const [plotSize, setPlotSize] = useState({ width: DEFAULT_PLOT_WIDTH, height: PLOT_HEIGHT });
  const resolvedTrend = trend ?? legacyTrend(points ?? []);
  const additive = trend === undefined ? true : isTotalMetric(metric ?? 'cost');
  const unsplit =
    trend === undefined ||
    (resolvedTrend.seriesKeys.length === 1 && resolvedTrend.seriesKeys[0] === 'value');
  const visibleSeries = unsplit
    ? resolvedTrend.seriesKeys
    : resolvedTrend.seriesKeys.filter(key => !hiddenSeries.has(key));
  const mirrored = I18nManager.isRTL;
  const frame = plotFrame(plotSize.width, plotSize.height);
  const geometry = plotGeometry(resolvedTrend.rows.length, plotSize.width, mirrored);
  const peak = seriesPeak(resolvedTrend, visibleSeries, additive, unsplit);
  const metricKey: UsageMetric = metric ?? 'cost';
  const axisLabels =
    peak > 0
      ? [peak, peak / 2, 0].map(value => formatUsageMetric(metricKey, value, i18n.language))
      : ['', '', formatUsageMetric(metricKey, 0, i18n.language)];
  const gridLineYs = [frame.top, frame.top + frame.span / 2, frame.bottom];
  const rows = resolvedTrend.rows;
  let tickIndices: number[] = [];
  if (rows.length > 0 && rows.length <= 2) {
    tickIndices = rows.map((_, index) => index);
  } else if (rows.length > 2) {
    tickIndices = [0, Math.floor((rows.length - 1) / 2), rows.length - 1];
  }
  const showLegend = !unsplit && resolvedTrend.seriesKeys.length > 0;

  const handlePlotLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    setPlotSize(current =>
      Math.abs(current.width - width) <= 0.5 && Math.abs(current.height - height) <= 0.5
        ? current
        : { width, height }
    );
  };

  const toggleSeries = (key: string) => {
    setHiddenSeries(current => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const labelFor = (key: string): string => {
    const resolved = seriesLabelFor?.(key);
    if (resolved !== undefined && resolved !== '') {
      return resolved;
    }
    if (key === OTHER_SERIES_KEY) {
      return t('usage.seriesOther', { count: resolvedTrend.otherCount });
    }
    return key;
  };

  return (
    <View className="gap-2">
      <Card
        accessible
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel}
        accessibilityValue={
          peak > 0
            ? {
                text: formatUsageMetric(metricKey, peak, i18n.language),
              }
            : undefined
        }
      >
        <View className="flex-row gap-2">
          <View
            className="h-32 w-14 items-end justify-between"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
          >
            {axisLabels.map((label, index) => (
              <Text key={`axis-${index}`} variant="caption" numberOfLines={1}>
                {label}
              </Text>
            ))}
          </View>
          <View className="flex-1 gap-1">
            <View className="h-32" onLayout={handlePlotLayout}>
              <Svg
                width="100%"
                height={frame.height}
                viewBox={`0 0 ${frame.width} ${frame.height}`}
                preserveAspectRatio="xMidYMid meet"
                accessibilityElementsHidden
                importantForAccessibility="no"
              >
                {gridLineYs.map((y, index) => (
                  <Rect
                    key={`grid-${index}`}
                    x={0}
                    y={y - 0.5}
                    width={frame.width}
                    height={1}
                    fill={colors.ringTrack}
                    fillOpacity={index === gridLineYs.length - 1 ? 1 : 0.35}
                  />
                ))}
                {additive
                  ? buildBars(resolvedTrend, visibleSeries, geometry, frame, peak, unsplit, barFill)
                  : buildLines(resolvedTrend, visibleSeries, geometry, frame, peak)}
              </Svg>
            </View>
            {tickIndices.length > 0 && (
              <View className="flex-row justify-between gap-2">
                {tickIndices.map(index => {
                  const row = rows[index];
                  if (row === undefined) {
                    return null;
                  }
                  return (
                    <Text key={`tick-${index}`} variant="caption" numberOfLines={1}>
                      {formatUsageBucketLabel(row.datetime, granularity, range, i18n.language)}
                    </Text>
                  );
                })}
              </View>
            )}
          </View>
        </View>
      </Card>
      {showLegend && (
        <View
          className="flex-row flex-wrap items-center gap-x-3 gap-y-1"
          accessibilityLabel={t('usage.legendA11y')}
        >
          {resolvedTrend.seriesKeys.map((key, index) => {
            const hidden = hiddenSeries.has(key);
            const label = labelFor(key);
            return (
              <Button
                key={key}
                variant="ghost"
                size="sm"
                accessibilityLabel={label}
                accessibilityState={{ selected: !hidden }}
                className="px-1"
                onPress={() => {
                  toggleSeries(key);
                }}
              >
                <View
                  className={cn(
                    'h-2.5 w-2.5 rounded-full',
                    seriesSwatchClass(key, index),
                    hidden && 'opacity-40'
                  )}
                />
                <Text variant="caption" className={cn(hidden && 'line-through')}>
                  {label}
                </Text>
              </Button>
            );
          })}
        </View>
      )}
    </View>
  );
}
