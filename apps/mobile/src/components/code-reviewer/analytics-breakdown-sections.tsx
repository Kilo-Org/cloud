/* eslint-disable max-lines -- one module keeps the impact, model, and finding-taxonomy breakdowns and their shared bar primitives together. */
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  barWidthPercent,
  type CodeReviewAnalyticsDashboard,
  formatReviewModelName,
  severitySegmentPercents,
} from './analytics-helpers';

type ChangeType = CodeReviewAnalyticsDashboard['impactBreakdown']['changeTypes'][number]['value'];
type ComplexityLevel =
  CodeReviewAnalyticsDashboard['impactBreakdown']['complexity'][number]['value'];
type FindingCategory = CodeReviewAnalyticsDashboard['findingBreakdown'][number]['value'];
type SecurityClass = CodeReviewAnalyticsDashboard['securityBreakdown'][number]['value'];

const CHANGE_TYPE_LABEL_KEYS = {
  bug_fix: 'codeReviewer.analytics.changeTypeBugFix',
  feature: 'usage.filters.dimensions.feature',
  refactor: 'codeReviewer.analytics.changeTypeRefactor',
  maintenance: 'codeReviewer.analytics.changeTypeMaintenance',
  dependency: 'codeReviewer.analytics.changeTypeDependency',
  test: 'codeReviewer.analytics.changeTypeTest',
  documentation: 'codeReviewer.focusArea.documentation',
  mixed: 'codeReviewer.analytics.changeTypeMixed',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<ChangeType, string>;

const LEVEL_LABEL_KEYS = {
  low: 'securityAgent.sla.low',
  medium: 'securityAgent.sla.medium',
  high: 'securityAgent.sla.high',
} as const satisfies Record<ComplexityLevel, string>;

const CATEGORY_LABEL_KEYS = {
  security: 'codeReviewer.focusArea.security',
  correctness: 'codeReviewer.council.specialistName.correctness',
  reliability: 'codeReviewer.analytics.categoryReliability',
  data_integrity: 'codeReviewer.analytics.categoryDataIntegrity',
  performance: 'common.performance',
  compatibility: 'codeReviewer.analytics.categoryCompatibility',
  maintainability: 'codeReviewer.analytics.categoryMaintainability',
  test_quality: 'codeReviewer.analytics.categoryTestQuality',
  documentation: 'codeReviewer.focusArea.documentation',
  accessibility: 'codeReviewer.analytics.categoryAccessibility',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<FindingCategory, string>;

const SECURITY_CLASS_LABEL_KEYS = {
  auth_access: 'codeReviewer.analytics.securityClassAuthAccess',
  injection: 'codeReviewer.analytics.securityClassInjection',
  data_protection: 'codeReviewer.analytics.securityClassDataProtection',
  request_resource_boundary: 'codeReviewer.analytics.securityClassRequestResourceBoundary',
  deserialization_object_integrity:
    'codeReviewer.analytics.securityClassDeserializationObjectIntegrity',
  dependency_supply_chain: 'codeReviewer.analytics.securityClassDependencySupplyChain',
  memory_safety: 'codeReviewer.analytics.securityClassMemorySafety',
  availability: 'codeReviewer.analytics.securityClassAvailability',
  concurrency: 'codeReviewer.analytics.securityClassConcurrency',
  security_configuration: 'codeReviewer.analytics.securityClassSecurityConfiguration',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<SecurityClass, string>;

const IMPACT_ORDER = ['low', 'medium', 'high', 'unclassified'] as const;
const LEVEL_ORDER = ['low', 'medium', 'high'] as const;

function PercentBar({
  percent,
  color,
  trackColor,
}: Readonly<{ percent: number; color: string; trackColor: string }>) {
  const width = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  const x = I18nManager.isRTL ? 100 - width : 0;
  return (
    <Svg
      width="100%"
      height={8}
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Rect x={0} y={0} width={100} height={8} rx={4} fill={trackColor} />
      {width > 0 ? <Rect x={x} y={0} width={width} height={8} rx={4} fill={color} /> : null}
    </Svg>
  );
}

function SeverityBar({
  critical,
  warning,
  suggestion,
  maxTotal,
}: Readonly<{ critical: number; warning: number; suggestion: number; maxTotal: number }>) {
  const colors = useThemeColors();
  const widths = severitySegmentPercents({ critical, warning, suggestion }, maxTotal);
  const segments = [
    { key: 'critical', width: widths.critical, color: colors.destructive },
    { key: 'warning', width: widths.warning, color: colors.warn },
    { key: 'suggestion', width: widths.suggestion, color: colors.info },
  ];
  let offset = 0;
  const positioned = segments
    .map(segment => {
      const start = offset;
      offset += segment.width;
      const x = I18nManager.isRTL ? 100 - start - segment.width : start;
      return { key: segment.key, width: segment.width, color: segment.color, x };
    })
    .filter(segment => segment.width > 0);

  return (
    <Svg
      width="100%"
      height={8}
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Rect x={0} y={0} width={100} height={8} rx={4} fill={colors.ringTrack} />
      {positioned.map(segment => (
        <Rect
          key={segment.key}
          x={segment.x}
          y={0}
          width={segment.width}
          height={8}
          fill={segment.color}
        />
      ))}
    </Svg>
  );
}

function SeverityLegend() {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const items = [
    { key: 'critical', color: colors.destructive, label: t('common.critical') },
    { key: 'warning', color: colors.warn, label: t('codeReviewer.gateThreshold.warning') },
    { key: 'suggestion', color: colors.info, label: t('agentChat.suggestion.title') },
  ];
  return (
    <View className="flex-row flex-wrap items-center gap-3">
      {items.map(item => (
        <View key={item.key} className="flex-row items-center gap-1.5">
          <Svg
            width={8}
            height={8}
            viewBox="0 0 8 8"
            accessibilityElementsHidden
            importantForAccessibility="no"
          >
            <Rect x={0} y={0} width={8} height={8} rx={4} fill={item.color} />
          </Svg>
          <Text variant="caption">{item.label}</Text>
        </View>
      ))}
    </View>
  );
}

function CardBlock({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return (
    <Card>
      <Text variant="heading">{title}</Text>
      <View className="gap-3">{children}</View>
    </Card>
  );
}

function DistributionRows({
  items,
  label,
  colors,
}: Readonly<{
  items: readonly {
    key: string;
    label: string;
    count: number;
    detail?: string;
    color: string;
  }[];
  label: string;
  colors: ReturnType<typeof useThemeColors>;
}>) {
  const { i18n } = useTranslation();
  const maxCount = Math.max(...items.map(item => item.count), 1);
  return (
    <View className="gap-3" accessibilityRole="list" accessibilityLabel={label}>
      {items.map(item => (
        <View key={item.key} className="gap-1.5">
          <View className="flex-row items-start justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text className="text-sm">{item.label}</Text>
              {item.detail === undefined ? null : <Text variant="caption">{item.detail}</Text>}
            </View>
            <Text className="text-sm tabular-nums">{formatNumber(item.count, i18n.language)}</Text>
          </View>
          <PercentBar
            percent={barWidthPercent(item.count, maxCount)}
            color={item.color}
            trackColor={colors.ringTrack}
          />
        </View>
      ))}
    </View>
  );
}

function SeverityRows<
  Row extends {
    value: string;
    total: number;
    critical: number;
    warning: number;
    suggestion: number;
  },
>({
  rows,
  label,
  labelForRow,
  detailForRow,
}: Readonly<{
  rows: readonly Row[];
  label: string;
  labelForRow: (row: Row) => string;
  detailForRow?: (row: Row) => string | undefined;
}>) {
  const { t, i18n } = useTranslation();
  const maxTotal = Math.max(...rows.map(row => row.total), 1);
  return (
    <View className="gap-3" accessibilityRole="list" accessibilityLabel={label}>
      {rows.map(row => {
        const rowLabel = labelForRow(row);
        const detail = detailForRow?.(row);
        const critical = formatNumber(row.critical, i18n.language);
        const warning = formatNumber(row.warning, i18n.language);
        const suggestion = formatNumber(row.suggestion, i18n.language);
        const spokenSummary = t('codeReviewer.analytics.severityA11y', {
          label: rowLabel,
          total: formatNumber(row.total, i18n.language),
          critical,
          warning,
          suggestion,
        });
        const visibleSummary = t('codeReviewer.analytics.severitySummary', {
          critical,
          warning,
          suggestion,
        });
        return (
          <View key={row.value} className="gap-1.5" accessible accessibilityLabel={spokenSummary}>
            <View className="flex-row items-start justify-between gap-3">
              <View className="min-w-0 flex-1">
                <Text className="text-sm" numberOfLines={1}>
                  {rowLabel}
                </Text>
                {detail === undefined ? null : (
                  <Text variant="caption" className="tabular-nums">
                    {detail}
                  </Text>
                )}
              </View>
              <Text className="text-sm tabular-nums">{formatNumber(row.total, i18n.language)}</Text>
            </View>
            <SeverityBar
              critical={row.critical}
              warning={row.warning}
              suggestion={row.suggestion}
              maxTotal={maxTotal}
            />
            <Text variant="caption" className="tabular-nums">
              {visibleSummary}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

function ChangeProfileSection({
  impactBreakdown,
}: Pick<CodeReviewAnalyticsDashboard, 'impactBreakdown'>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const format = (value: number) => formatNumber(value, i18n.language);
  const impactColors = {
    low: colors.info,
    medium: colors.warn,
    high: colors.destructive,
    unclassified: colors.mutedForeground,
  } as const;
  const impactItems = IMPACT_ORDER.map(value => ({
    key: value,
    label:
      value === 'unclassified'
        ? t('codeReviewer.analytics.unclassifiedImpact')
        : t(LEVEL_LABEL_KEYS[value]),
    count: impactBreakdown.impact[value],
    color: impactColors[value],
  }));
  const complexityByValue = new Map(
    impactBreakdown.complexity.map(row => [row.value, row] as const)
  );
  const complexityItems = LEVEL_ORDER.map(value => {
    const row = complexityByValue.get(value);
    const lowConfidence = row?.lowConfidenceCount ?? 0;
    return {
      key: value,
      label: t(LEVEL_LABEL_KEYS[value]),
      count: row?.count ?? 0,
      detail:
        lowConfidence > 0
          ? t('codeReviewer.analytics.lowConfidenceDetail', { value: format(lowConfidence) })
          : undefined,
      color: colors.primary,
    };
  });
  const changeTypeItems = [...impactBreakdown.changeTypes]
    .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
    .map(row => ({
      key: row.value,
      label: t(CHANGE_TYPE_LABEL_KEYS[row.value]),
      count: row.count,
      detail:
        row.lowConfidenceCount > 0
          ? t('codeReviewer.analytics.lowConfidenceDetail', {
              value: format(row.lowConfidenceCount),
            })
          : undefined,
      color: colors.info,
    }));

  return (
    <Section label={t('codeReviewer.analytics.changeProfile')}>
      <Text variant="caption">{t('codeReviewer.analytics.changeProfileDescription')}</Text>
      <View className="gap-3">
        <CardBlock title={t('codeReviewer.analytics.aiEstimatedImpact')}>
          <DistributionRows
            items={impactItems}
            label={t('codeReviewer.analytics.impactDistributionA11y')}
            colors={colors}
          />
        </CardBlock>
        <CardBlock title={t('codeReviewer.analytics.complexity')}>
          <DistributionRows
            items={complexityItems}
            label={t('codeReviewer.analytics.complexityDistributionA11y')}
            colors={colors}
          />
        </CardBlock>
        <CardBlock title={t('codeReviewer.analytics.changeType')}>
          {changeTypeItems.length > 0 ? (
            <DistributionRows
              items={changeTypeItems}
              label={t('codeReviewer.analytics.changeTypeDistributionA11y')}
              colors={colors}
            />
          ) : (
            <Text variant="caption">{t('codeReviewer.analytics.noChangeTypes')}</Text>
          )}
        </CardBlock>
      </View>
    </Section>
  );
}

function ModelBreakdownSection({
  modelBreakdown,
}: Pick<CodeReviewAnalyticsDashboard, 'modelBreakdown'>) {
  const { t, i18n } = useTranslation();
  if (modelBreakdown.length === 0) {
    return null;
  }
  const unavailable = t('codeReviewer.analytics.modelUnavailable');
  if (modelBreakdown.length === 1) {
    const row = modelBreakdown[0];
    if (row === undefined) {
      return null;
    }
    return (
      <Text variant="muted">
        {t('codeReviewer.analytics.modelSingleLine', {
          model: formatReviewModelName(row.model, unavailable),
        })}
      </Text>
    );
  }
  const rows = modelBreakdown.map((row, index) => ({
    value: `${row.model ?? 'unavailable'}-${index}`,
    model: row.model,
    trackedReviews: row.trackedReviews,
    total: row.totalFindings,
    critical: row.criticalFindings,
    warning: row.warningFindings,
    suggestion: row.suggestionFindings,
  }));
  return (
    <Section label={t('codeReviewer.analytics.findingsByModel')}>
      <Text variant="caption">{t('codeReviewer.analytics.findingsByModelDescription')}</Text>
      <SeverityLegend />
      <Card>
        <Text variant="heading">{t('codeReviewer.analytics.reviewerModels')}</Text>
        <SeverityRows
          rows={rows}
          label={t('codeReviewer.analytics.modelDistributionA11y')}
          labelForRow={row => formatReviewModelName(row.model, unavailable)}
          detailForRow={row =>
            t('codeReviewer.analytics.reviewCount', {
              reviews: formatNumber(row.trackedReviews, i18n.language),
            })
          }
        />
      </Card>
    </Section>
  );
}

function FindingTaxonomySection({
  findingBreakdown,
  securityBreakdown,
}: Pick<CodeReviewAnalyticsDashboard, 'findingBreakdown' | 'securityBreakdown'>) {
  const { t } = useTranslation();
  return (
    <Section label={t('codeReviewer.analytics.findingTaxonomy')}>
      <Text variant="caption">{t('codeReviewer.analytics.findingTaxonomyDescription')}</Text>
      <SeverityLegend />
      <View className="gap-3">
        <Card>
          <Text variant="heading">{t('notifications.categories')}</Text>
          {findingBreakdown.length > 0 ? (
            <SeverityRows
              rows={findingBreakdown}
              label={t('codeReviewer.analytics.findingCategoryDistributionA11y')}
              labelForRow={row => t(CATEGORY_LABEL_KEYS[row.value])}
            />
          ) : (
            <Text variant="caption">{t('codeReviewer.analytics.noFindingsRaised')}</Text>
          )}
        </Card>
        {securityBreakdown.length > 0 ? (
          <Card>
            <Text variant="heading">{t('codeReviewer.analytics.securityConcernClasses')}</Text>
            <SeverityRows
              rows={securityBreakdown}
              label={t('codeReviewer.analytics.securityClassDistributionA11y')}
              labelForRow={row => t(SECURITY_CLASS_LABEL_KEYS[row.value])}
            />
          </Card>
        ) : null}
      </View>
    </Section>
  );
}

export function AnalyticsBreakdownSections({
  impactBreakdown,
  modelBreakdown,
  findingBreakdown,
  securityBreakdown,
}: Pick<
  CodeReviewAnalyticsDashboard,
  'impactBreakdown' | 'modelBreakdown' | 'findingBreakdown' | 'securityBreakdown'
>) {
  return (
    <View className="gap-6">
      <ChangeProfileSection impactBreakdown={impactBreakdown} />
      <ModelBreakdownSection modelBreakdown={modelBreakdown} />
      <FindingTaxonomySection
        findingBreakdown={findingBreakdown}
        securityBreakdown={securityBreakdown}
      />
    </View>
  );
}
