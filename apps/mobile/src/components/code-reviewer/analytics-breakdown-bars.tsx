import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Circle, Rect } from 'react-native-svg';

import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import {
  BAR_HEIGHT,
  barRectX,
  barWidthUnits,
  type DistributionBarItem,
  stackedSegmentLayout,
} from './analytics-breakdown-model';

export type DistributionRow = DistributionBarItem & { label: string; detail?: string };

export type SeverityBarRow = {
  key: string;
  label: string;
  detail?: string;
  total: number;
  critical: number;
  warning: number;
  suggestion: number;
};

function DistributionBar({
  count,
  maxCount,
  colorToken,
}: Readonly<{
  count: number;
  maxCount: number;
  colorToken: DistributionBarItem['colorToken'];
}>) {
  const colors = useThemeColors();
  const width = barWidthUnits(count, maxCount);
  const mirrored = I18nManager.isRTL;

  return (
    <View className="h-2 overflow-hidden rounded-full">
      <Svg
        width="100%"
        height="100%"
        viewBox={`0 0 100 ${BAR_HEIGHT}`}
        preserveAspectRatio="none"
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        <Rect x={0} y={0} width={100} height={BAR_HEIGHT} fill={colors.ringTrack} />
        {width > 0 ? (
          <Rect
            x={barRectX(width, mirrored)}
            y={0}
            width={width}
            height={BAR_HEIGHT}
            fill={colors[colorToken]}
          />
        ) : null}
      </Svg>
    </View>
  );
}

export function DistributionBarList({
  items,
  accessibilityLabel,
}: Readonly<{ items: readonly DistributionRow[]; accessibilityLabel: string }>) {
  const { i18n } = useTranslation();
  const maxCount = Math.max(...items.map(item => item.count), 1);
  const number = (value: number) => formatNumber(value, i18n.language);

  return (
    <View className="gap-3" accessibilityLabel={accessibilityLabel}>
      {items.map(item => (
        <View key={item.key} className="gap-1.5">
          <View className="flex-row items-start justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text>{item.label}</Text>
              {item.detail ? (
                <Text variant="caption" className="tabular-nums">
                  {item.detail}
                </Text>
              ) : null}
            </View>
            <Text className="shrink-0 tabular-nums">{number(item.count)}</Text>
          </View>
          <DistributionBar count={item.count} maxCount={maxCount} colorToken={item.colorToken} />
        </View>
      ))}
    </View>
  );
}

function SeverityBar({ row, maxTotal }: Readonly<{ row: SeverityBarRow; maxTotal: number }>) {
  const colors = useThemeColors();
  const segments = [
    { key: 'critical', count: row.critical },
    { key: 'warning', count: row.warning },
    { key: 'suggestion', count: row.suggestion },
  ] as const;
  const layout = stackedSegmentLayout(segments, maxTotal, I18nManager.isRTL);
  const fills = {
    critical: colors.destructive,
    warning: colors.warn,
    suggestion: colors.good,
  } as const;

  return (
    <View className="h-2 overflow-hidden rounded-full">
      <Svg
        width="100%"
        height="100%"
        viewBox={`0 0 100 ${BAR_HEIGHT}`}
        preserveAspectRatio="none"
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        <Rect x={0} y={0} width={100} height={BAR_HEIGHT} fill={colors.ringTrack} />
        {layout.map(segment => (
          <Rect
            key={segment.key}
            x={segment.x}
            y={0}
            width={segment.width}
            height={BAR_HEIGHT}
            fill={fills[segment.key]}
          />
        ))}
      </Svg>
    </View>
  );
}

export function SeverityBarList({
  rows,
  accessibilityLabel,
}: Readonly<{ rows: readonly SeverityBarRow[]; accessibilityLabel: string }>) {
  const { t, i18n } = useTranslation();
  const maxTotal = Math.max(...rows.map(row => row.total), 1);
  const number = (value: number) => formatNumber(value, i18n.language);

  return (
    <View className="gap-3" accessibilityLabel={accessibilityLabel}>
      {rows.map(row => {
        const severityCounts = [
          { label: t('common.critical'), count: row.critical },
          { label: t('codeReviewer.gateThreshold.warning'), count: row.warning },
          { label: t('agentChat.suggestion.title'), count: row.suggestion },
        ];
        const visibleSummary = severityCounts
          .filter(severity => severity.count > 0)
          .map(severity => `${severity.label} ${number(severity.count)}`)
          .join(' / ');
        const accessibleSummary = [
          row.label,
          row.detail,
          `${t('common.findings')}: ${number(row.total)}`,
          ...severityCounts.map(severity => `${severity.label} ${number(severity.count)}`),
        ]
          .filter((part): part is string => Boolean(part))
          .join(', ');

        return (
          <View key={row.key} className="gap-1.5" accessible accessibilityLabel={accessibleSummary}>
            <View className="flex-row items-start justify-between gap-3">
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1}>{row.label}</Text>
                {row.detail ? (
                  <Text variant="caption" className="tabular-nums">
                    {row.detail}
                  </Text>
                ) : null}
              </View>
              <Text className="shrink-0 tabular-nums">{number(row.total)}</Text>
            </View>
            <SeverityBar row={row} maxTotal={maxTotal} />
            {visibleSummary.length > 0 ? (
              <Text variant="caption" className="tabular-nums">
                {visibleSummary}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function SeverityLegend() {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const entries = [
    { key: 'critical', label: t('common.critical'), fill: colors.destructive },
    { key: 'warning', label: t('codeReviewer.gateThreshold.warning'), fill: colors.warn },
    {
      key: 'suggestion',
      label: t('agentChat.suggestion.title'),
      fill: colors.good,
    },
  ];

  return (
    <View
      className="flex-row flex-wrap items-center gap-3"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {entries.map(entry => (
        <View key={entry.key} className="flex-row items-center gap-1.5">
          <Svg
            width={8}
            height={8}
            viewBox="0 0 8 8"
            accessibilityElementsHidden
            importantForAccessibility="no"
          >
            <Circle cx={4} cy={4} r={4} fill={entry.fill} />
          </Svg>
          <Text variant="caption">{entry.label}</Text>
        </View>
      ))}
    </View>
  );
}
