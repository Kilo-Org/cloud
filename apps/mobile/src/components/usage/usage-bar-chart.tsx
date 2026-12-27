import Svg, { Rect } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { I18nManager, useColorScheme, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { formatCalendarDate } from '@/lib/format';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type UsageChartSeries, type UsageSeriesPoint } from './usage-report-controls.ts';

type UsageBarChartProps = {
  /** One bucket per point, oldest first, with the metric's own unit. */
  points: readonly UsageSeriesPoint[];
  /** Names what the bars measure; the caption under them stays readable without it. */
  accessibilityLabel: string;
  /** Optional split series; when present, bars stack per bucket and a legend lists labels and additive totals. */
  series?: readonly UsageChartSeries[];
  /** Formats an additive series total for the accessible legend. */
  formatValue?: (value: number) => string;
};

const PLOT_HEIGHT = 120;
/**
 * A bar whose value rounds to nothing still has to be visible: 1.5 units of the
 * 100-unit plot is about two device pixels at the standard height.
 */
const MIN_VISIBLE_HEIGHT = 1.5;

const SERIES_STYLES = [
  { themeKey: 'info', swatchClass: 'bg-info' },
  { themeKey: 'good', swatchClass: 'bg-good' },
  { themeKey: 'warn', swatchClass: 'bg-warn' },
  { themeKey: 'destructive', swatchClass: 'bg-destructive' },
  { themeKey: 'agentYuki', swatchClass: 'bg-agent-yuki' },
  { themeKey: 'agentSky', swatchClass: 'bg-agent-sky' },
  { themeKey: 'agentCoral', swatchClass: 'bg-agent-coral' },
  { themeKey: 'rowPine', swatchClass: 'bg-row-pine' },
] as const satisfies readonly { themeKey: keyof ThemeColors; swatchClass: string }[];

function seriesStyleFor(index: number) {
  return SERIES_STYLES[index % SERIES_STYLES.length] ?? SERIES_STYLES[0];
}

function dateLabel(datetime: string, language: string): string {
  return formatCalendarDate(datetime.slice(0, 10), language);
}

function formatSeriesTotal(
  total: number | null,
  formatValue?: (value: number) => string
): string | undefined {
  if (total === null) {
    return undefined;
  }
  return formatValue === undefined ? String(total) : formatValue(total);
}

/**
 * Daily bars over the selected window, drawn in a fixed 100x100 view box that
 * stretches to the row — no measurement pass, so the chart paints on its first
 * frame and keeps its height through rotation. A split series stacks its bars
 * per bucket and adds a legend with each series' label and, for additive
 * metrics, its total.
 */
export function UsageBarChart({
  points,
  accessibilityLabel,
  series,
  formatValue,
}: Readonly<UsageBarChartProps>) {
  const colors = useThemeColors();
  // In dark mode the full-chart accent is the softer `--selection` tone, the
  // same swap large accent fills make elsewhere (the device-session badge);
  // light mode stays on `primary`.
  const barFill = useColorScheme() === 'dark' ? colors.selection : colors.primary;
  const { i18n } = useTranslation();
  const splitSeries = series !== undefined && series.length > 0 ? series : null;
  const datetimes =
    splitSeries === null
      ? points.map(point => point.datetime)
      : [
          ...new Set(splitSeries.flatMap(entry => entry.points.map(point => point.datetime))),
        ].sort();

  let peak = 0;
  if (splitSeries === null) {
    for (const point of points) {
      peak = Math.max(peak, point.value);
    }
  } else {
    for (const datetime of datetimes) {
      let total = 0;
      for (const entry of splitSeries) {
        const value = entry.points.find(point => point.datetime === datetime)?.value ?? 0;
        if (value > 0) {
          total += value;
        }
      }
      peak = Math.max(peak, total);
    }
  }

  const step = 100 / Math.max(datetimes.length, 1);
  const barWidth = step * 0.64;
  // The date row is a flex row, so a right-to-left layout puts the oldest date
  // on the right. The SVG paints in its own coordinate space and React Native
  // does not mirror it, so the bars are placed on the mirrored axis by hand to
  // stay under their dates.
  const mirrored = I18nManager.isRTL;
  const first = datetimes[0];
  const last = datetimes.at(-1);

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
          {splitSeries === null
            ? points.map((point, index) => {
                // A zero has no bar: a visible stub would claim usage that did
                // not happen.
                if (point.value <= 0) {
                  return null;
                }
                const height =
                  peak > 0 ? Math.max((point.value / peak) * 100, MIN_VISIBLE_HEIGHT) : 0;
                const left = index * step + (step - barWidth) / 2;
                return (
                  <Rect
                    key={point.datetime}
                    x={mirrored ? 100 - left - barWidth : left}
                    y={100 - height}
                    width={barWidth}
                    height={height}
                    fill={barFill}
                  />
                );
              })
            : datetimes.map((datetime, index) => {
                const left = index * step + (step - barWidth) / 2;
                const x = mirrored ? 100 - left - barWidth : left;
                let cumulative = 0;
                return splitSeries.map((entry, seriesIndex) => {
                  const value = entry.points.find(point => point.datetime === datetime)?.value ?? 0;
                  if (value <= 0 || peak <= 0) {
                    return null;
                  }
                  const height = (value / peak) * 100;
                  const y = 100 - cumulative - height;
                  cumulative += height;
                  const style = seriesStyleFor(seriesIndex);
                  return (
                    <Rect
                      key={`${datetime}-${entry.key}`}
                      x={x}
                      y={y}
                      width={barWidth}
                      height={height}
                      fill={colors[style.themeKey]}
                    />
                  );
                });
              })}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {first !== undefined && (
        <View className="flex-row justify-between">
          <Text variant="caption">{dateLabel(first, i18n.language)}</Text>
          {last !== undefined && last !== first && (
            <Text variant="caption">{dateLabel(last, i18n.language)}</Text>
          )}
        </View>
      )}
      {splitSeries !== null && (
        <View className="gap-2">
          {splitSeries.map((entry, index) => {
            const style = seriesStyleFor(index);
            const total = formatSeriesTotal(entry.total, formatValue);
            return (
              <View
                key={entry.key}
                className="flex-row items-center gap-2"
                accessible
                accessibilityRole="text"
                accessibilityLabel={joinAccessibleName(
                  total === undefined ? [entry.label] : [entry.label, total]
                )}
              >
                <View className={`h-2 w-2 shrink-0 rounded-full ${style.swatchClass}`} />
                <Text
                  variant="caption"
                  className="flex-1"
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  {...HIDDEN_LABEL_PROPS}
                >
                  {entry.label}
                </Text>
                {total !== undefined && (
                  <Text variant="caption" className="shrink-0 tabular-nums" {...HIDDEN_LABEL_PROPS}>
                    {total}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
