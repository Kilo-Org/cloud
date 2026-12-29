import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';

import {
  DistributionBarList,
  type DistributionRow,
  SeverityBarList,
  type SeverityBarRow,
  SeverityLegend,
} from './analytics-breakdown-bars';
import {
  type AnalyticsBreakdownData,
  buildChangeTypeItems,
  buildComplexityItems,
  buildImpactItems,
  type DistributionBarItem,
  findingCategoryLabelKey,
  formatReviewModelName,
  securityClassLabelKey,
} from './analytics-breakdown-model';

function ReviewModelSection({
  modelBreakdown,
}: Readonly<{ modelBreakdown: AnalyticsBreakdownData['modelBreakdown'] }>) {
  const { t, i18n } = useTranslation();
  const number = (value: number) => formatNumber(value, i18n.language);

  if (modelBreakdown.length === 0) {
    return null;
  }

  const soleModel = modelBreakdown[0];
  if (modelBreakdown.length === 1 && soleModel) {
    return (
      <Text variant="muted">
        {t('codeReviewer.analytics.reviewModelLine', {
          model:
            formatReviewModelName(soleModel.model) ??
            t('codeReviewer.analytics.modelMetadataUnavailable'),
        })}
      </Text>
    );
  }

  const modelRows: SeverityBarRow[] = modelBreakdown.map((row, index) => ({
    key: `${row.model ?? 'model-metadata-unavailable'}-${index}`,
    label: formatReviewModelName(row.model) ?? t('codeReviewer.analytics.modelMetadataUnavailable'),
    detail: t('codeReviewer.analytics.reviewCount', {
      count: row.trackedReviews,
      displayCount: number(row.trackedReviews),
    }),
    total: row.totalFindings,
    critical: row.criticalFindings,
    warning: row.warningFindings,
    suggestion: row.suggestionFindings,
  }));

  return (
    <Section label={t('codeReviewer.analytics.findingsByModel')}>
      <Text variant="muted">{t('codeReviewer.analytics.findingsByModelDescription')}</Text>
      <SeverityLegend />
      <Card>
        <Text variant="heading">{t('codeReviewer.analytics.reviewerModels')}</Text>
        <SeverityBarList
          rows={modelRows}
          accessibilityLabel={t('codeReviewer.analytics.reviewerModelsDistributionLabel')}
        />
      </Card>
    </Section>
  );
}

export function AnalyticsBreakdowns({
  impactBreakdown,
  modelBreakdown,
  findingBreakdown,
  securityBreakdown,
}: Readonly<AnalyticsBreakdownData>) {
  const { t, i18n } = useTranslation();
  const number = (value: number) => formatNumber(value, i18n.language);

  const withLowConfidenceDetail = (items: readonly DistributionBarItem[]): DistributionRow[] =>
    items.map(item => ({
      ...item,
      label: t(item.labelKey),
      detail:
        item.lowConfidenceCount > 0
          ? t('codeReviewer.analytics.lowConfidence', {
              count: item.lowConfidenceCount,
              displayCount: number(item.lowConfidenceCount),
            })
          : undefined,
    }));

  const impactRows = withLowConfidenceDetail(buildImpactItems(impactBreakdown));
  const complexityRows = withLowConfidenceDetail(buildComplexityItems(impactBreakdown));
  const changeTypeRows = withLowConfidenceDetail(buildChangeTypeItems(impactBreakdown));

  const findingRows: SeverityBarRow[] = findingBreakdown.map(row => ({
    key: row.value,
    label: t(findingCategoryLabelKey(row.value)),
    total: row.total,
    critical: row.critical,
    warning: row.warning,
    suggestion: row.suggestion,
  }));

  const securityRows: SeverityBarRow[] = securityBreakdown.map(row => ({
    key: row.value,
    label: t(securityClassLabelKey(row.value)),
    total: row.total,
    critical: row.critical,
    warning: row.warning,
    suggestion: row.suggestion,
  }));

  return (
    <View className="gap-6">
      <Section label={t('codeReviewer.analytics.changeProfile')}>
        <Text variant="muted">{t('codeReviewer.analytics.changeProfileDescription')}</Text>
        <Card>
          <Text variant="heading">{t('codeReviewer.analytics.impactTitle')}</Text>
          <DistributionBarList
            items={impactRows}
            accessibilityLabel={t('codeReviewer.analytics.impactDistributionLabel')}
          />
        </Card>
        <Card>
          <Text variant="heading">{t('codeReviewer.analytics.complexityTitle')}</Text>
          <DistributionBarList
            items={complexityRows}
            accessibilityLabel={t('codeReviewer.analytics.complexityDistributionLabel')}
          />
        </Card>
        <Card>
          <Text variant="heading">{t('codeReviewer.analytics.changeTypeTitle')}</Text>
          {changeTypeRows.length > 0 ? (
            <DistributionBarList
              items={changeTypeRows}
              accessibilityLabel={t('codeReviewer.analytics.changeTypeDistributionLabel')}
            />
          ) : (
            <Text variant="muted">{t('codeReviewer.analytics.changeTypeEmpty')}</Text>
          )}
        </Card>
      </Section>

      <ReviewModelSection modelBreakdown={modelBreakdown} />

      <Section label={t('codeReviewer.analytics.findingTaxonomy')}>
        <Text variant="muted">{t('codeReviewer.analytics.findingTaxonomyDescription')}</Text>
        <SeverityLegend />
        <Card>
          <Text variant="heading">{t('notifications.categories')}</Text>
          {findingRows.length > 0 ? (
            <SeverityBarList
              rows={findingRows}
              accessibilityLabel={t('codeReviewer.analytics.categoryDistributionLabel')}
            />
          ) : (
            <Text variant="muted">{t('codeReviewer.analytics.categoriesEmpty')}</Text>
          )}
        </Card>
        {securityRows.length > 0 ? (
          <Card>
            <Text variant="heading">{t('codeReviewer.analytics.securityConcernClasses')}</Text>
            <SeverityBarList
              rows={securityRows}
              accessibilityLabel={t('codeReviewer.analytics.securityDistributionLabel')}
            />
          </Card>
        ) : null}
      </Section>
    </View>
  );
}
