import { parseTimestamp } from '@kilocode/app-shared/utils';
import Svg, { Rect } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { I18nManager, useColorScheme, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { formatCalendarDate, formatDate } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { hasRtlScript } from '@/lib/rtl-text';

type UsageBarChartProps = {
  /** One bucket per point, oldest first, with the metric's own unit. */
  points: readonly { datetime: string; value: number }[];
  /** Names what the bars measure; the caption under them stays readable without it. */
  accessibilityLabel: string;
};

const PLOT_HEIGHT = 120;
const DATE_ONLY_BUCKET = /^\d{4}-\d{2}-\d{2}$/;

function axisLabel(datetime: string, locale: string): string {
  if (DATE_ONLY_BUCKET.test(datetime)) {
    return formatCalendarDate(datetime, locale);
  }
  const iso = datetime.includes(' ') ? `${datetime.replace(' ', 'T')}Z` : datetime;
  return formatDate(parseTimestamp(iso), locale, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
  });
}

/**
 * Right-to-left scripts draw shorter and lighter at the caption size than the
 * Latin dates beside them on the gate device, so those labels take the next
 * size step and the foreground ink. Latin labels keep the caption treatment.
 */
function axisLabelClassName(label: string): string | undefined {
  return hasRtlScript(label) ? 'text-sm text-foreground' : undefined;
}

/**
 * A bar whose value rounds to nothing still has to be visible: 1.5 units of the
 * 100-unit plot is about two device pixels at the standard height.
 */
const MIN_VISIBLE_HEIGHT = 1.5;

/**
 * Daily bars over the selected window, drawn in a fixed 100x100 view box that
 * stretches to the row — no measurement pass, so the chart paints on its first
 * frame and keeps its height through rotation.
 */
export function UsageBarChart({ points, accessibilityLabel }: Readonly<UsageBarChartProps>) {
  const colors = useThemeColors();
  // In dark mode the full-chart accent is the softer `--selection` tone, the
  // same swap large accent fills make elsewhere (the device-session badge);
  // light mode stays on `primary`.
  const barFill = useColorScheme() === 'dark' ? colors.selection : colors.primary;
  const { i18n } = useTranslation();
  let peak = 0;
  for (const point of points) {
    peak = Math.max(peak, point.value);
  }
  const step = 100 / Math.max(points.length, 1);
  const barWidth = step * 0.64;
  // The date row is a flex row, so a right-to-left layout puts the oldest date
  // on the right. The SVG paints in its own coordinate space and React Native
  // does not mirror it, so the bars are placed on the mirrored axis by hand to
  // stay under their dates.
  const mirrored = I18nManager.isRTL;
  const first = points[0]?.datetime;
  const last = points.at(-1)?.datetime;
  const firstLabel = first === undefined ? undefined : axisLabel(first, i18n.language);
  const lastLabel =
    last === undefined || last === first ? undefined : axisLabel(last, i18n.language);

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
          {points.map((point, index) => {
            // A zero has no bar: a visible stub would claim usage that did not
            // happen.
            if (point.value <= 0) {
              return null;
            }
            const height = peak > 0 ? Math.max((point.value / peak) * 100, MIN_VISIBLE_HEIGHT) : 0;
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
          })}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {firstLabel !== undefined && (
        <View className="flex-row justify-between">
          <Text variant="caption" className={axisLabelClassName(firstLabel)}>
            {firstLabel}
          </Text>
          {lastLabel !== undefined && (
            <Text variant="caption" className={axisLabelClassName(lastLabel)}>
              {lastLabel}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}
