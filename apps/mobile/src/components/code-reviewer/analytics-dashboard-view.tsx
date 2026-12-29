import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { AnalyticsSkeleton, MetricCard } from '@/components/code-reviewer/analytics-chrome';
import { AnalyticsBreakdownSections } from '@/components/code-reviewer/analytics-breakdown-sections';
import { AnalyticsRepositoryFilter } from '@/components/code-reviewer/analytics-repository-filter';
import { AnalyticsTablesSections } from '@/components/code-reviewer/analytics-tables-sections';
import { type CodeReviewAnalyticsPlatform } from '@kilocode/app-shared/code-review';
import { Card } from '@/components/ui/card';
import { FileText, GitPullRequest, LineChart } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { reviewerPlatformLabel } from '@/lib/code-reviewer-config';
import { type CodeReviewAnalyticsDashboard } from './analytics-helpers';

type AnalyticsDashboardViewProps = Readonly<{
  dashboard: CodeReviewAnalyticsDashboard | undefined;
  error?: ReactNode;
  isLoading: boolean;
  platform: CodeReviewAnalyticsPlatform;
  repository: string | undefined;
  onRepositoryChange: (repository: string | undefined) => void;
  staleNotice?: ReactNode;
}>;

export function AnalyticsDashboardView({
  dashboard,
  error,
  isLoading,
  platform,
  repository,
  onRepositoryChange,
  staleNotice,
}: AnalyticsDashboardViewProps) {
  const { t, i18n } = useTranslation();

  if (error !== undefined && error !== null) {
    return <>{error}</>;
  }

  if (isLoading || dashboard === undefined) {
    return <AnalyticsSkeleton />;
  }

  const { summary, settings, coverage, repositories, contributors } = dashboard;
  if (!settings.enabled) {
    return (
      <EmptyState
        placement="center"
        inset="none"
        icon={LineChart}
        title={t('codeReviewer.analytics.offTitle', {
          platform: reviewerPlatformLabel(settings.platform),
        })}
        description={t('codeReviewer.analytics.offDescription')}
      />
    );
  }

  const number = (value: number) => formatNumber(value, i18n.language);
  const uncapturedReviews = coverage.missing + coverage.invalid + coverage.omitted;
  const noStructuredResults = coverage.enrolledCompletedReviews > 0 && coverage.captured === 0;

  return (
    <View className="gap-6">
      {staleNotice}
      <AnalyticsRepositoryFilter
        value={repository}
        options={dashboard.repositoryOptions}
        onChange={onRepositoryChange}
      />
      <View className="gap-3">
        <View className="flex-row gap-3">
          <MetricCard
            icon={GitPullRequest}
            label={t('codeReviewer.analytics.trackedReviews')}
            value={number(summary.trackedReviews)}
          />
          <MetricCard
            icon={FileText}
            label={t('codeReviewer.analytics.findingsRaised')}
            value={number(summary.totalFindings)}
          />
        </View>
        <View className="flex-row gap-3">
          <MetricCard
            icon={LineChart}
            label={t('codeReviewer.analytics.highImpactChanges')}
            value={number(summary.highImpactChanges)}
          />
          <MetricCard
            icon={LineChart}
            label={t('codeReviewer.analytics.impactPoints')}
            value={number(summary.estimatedImpactPoints)}
          />
        </View>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.analytics.trackedReviewsCaption')}
        </Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.analytics.trackedReviewsUncounted', {
            count: uncapturedReviews,
            displayCount: number(uncapturedReviews),
            total: coverage.enrolledCompletedReviews,
            displayTotal: number(coverage.enrolledCompletedReviews),
          })}
        </Text>
      </View>

      {noStructuredResults ? (
        <Card>
          <Text variant="heading">{t('codeReviewer.analytics.noStructuredResultsTitle')}</Text>
          <Text variant="muted">{t('codeReviewer.analytics.noStructuredResultsDescription')}</Text>
        </Card>
      ) : (
        <>
          <AnalyticsBreakdownSections
            impactBreakdown={dashboard.impactBreakdown}
            modelBreakdown={dashboard.modelBreakdown}
            findingBreakdown={dashboard.findingBreakdown}
            securityBreakdown={dashboard.securityBreakdown}
          />
          {repositories.length === 0 ? (
            <EmptyState
              placement="static"
              icon={LineChart}
              title={t('codeReviewer.analytics.empty')}
              description={t('codeReviewer.analytics.emptyDescription')}
            />
          ) : (
            <AnalyticsTablesSections
              platform={platform}
              repositories={repositories}
              contributors={contributors}
            />
          )}
        </>
      )}
    </View>
  );
}
