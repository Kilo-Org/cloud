import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { Card } from '@/components/ui/card';
import { GitPullRequest, Info, Users } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type CodeReviewAnalyticsPlatform } from '@kilocode/app-shared/code-review';

type AnalyticsDashboard =
  inferRouterOutputs<MobileRouter>['codeReviews']['analytics']['getDashboard'];
type RepositoryRow = AnalyticsDashboard['repositories'][number];
type ContributorRow = AnalyticsDashboard['contributors']['rows'][number];

type AnalyticsTablesProps = Readonly<{
  platform: CodeReviewAnalyticsPlatform;
  repositories: RepositoryRow[];
  contributors: AnalyticsDashboard['contributors'];
}>;

type Metric = Readonly<{ label: string; value: string }>;

function sortRepositories(rows: RepositoryRow[]): RepositoryRow[] {
  return [...rows].sort((left, right) => {
    const byImpact = right.estimatedImpactPoints - left.estimatedImpactPoints;
    if (byImpact !== 0) {
      return byImpact;
    }
    return left.repository.localeCompare(right.repository);
  });
}

function sortContributors(rows: ContributorRow[]): ContributorRow[] {
  return [...rows].sort((left, right) => {
    if (left.limitedData !== right.limitedData) {
      return left.limitedData ? 1 : -1;
    }
    const byImpact = right.estimatedImpactPoints - left.estimatedImpactPoints;
    if (byImpact !== 0) {
      return byImpact;
    }
    return left.contributorKey.localeCompare(right.contributorKey);
  });
}

function MetricGrid({ rows }: Readonly<{ rows: readonly (readonly Metric[])[] }>) {
  return (
    <View className="gap-3 pt-2">
      {rows.map(row => (
        <View key={row[0]?.label ?? ''} className="flex-row items-end gap-3">
          {row.map(metric => (
            <View key={metric.label} className="min-w-0 flex-1 justify-end gap-0.5">
              <Text variant="caption" numberOfLines={2}>
                {metric.label}
              </Text>
              <Text className="text-base font-semibold tabular-nums leading-tight">
                {metric.value}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function AnalyticsBadge({ label }: Readonly<{ label: string }>) {
  return (
    <View className="rounded-full border border-border bg-hair-soft px-2 py-0.5">
      <Text variant="caption">{label}</Text>
    </View>
  );
}

export function AnalyticsTables({ platform, repositories, contributors }: AnalyticsTablesProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const number = (value: number) => formatNumber(value, i18n.language);
  const sortedRepositories = useMemo(() => sortRepositories(repositories), [repositories]);
  const sortedContributors = useMemo(
    () => sortContributors(contributors.rows),
    [contributors.rows]
  );
  const trackedChangesLabel =
    platform === 'github'
      ? t('codeReviewer.analytics.trackedPrs')
      : t('codeReviewer.analytics.trackedMrs');
  const showLeaderboard = platform === 'github' && contributors.capability === 'available';

  return (
    <View className="gap-6">
      <Section label={t('common.repositories')}>
        <RowGroup leadingTile>
          {sortedRepositories.map(repository => (
            <RowFrame
              key={repository.repository}
              icon={GitPullRequest}
              title={repository.repository}
              className="py-2"
              footer={
                <MetricGrid
                  rows={[
                    [
                      {
                        label: trackedChangesLabel,
                        value: number(repository.trackedPrsOrMrs),
                      },
                      {
                        label: t('codeReviewer.analytics.impactPoints'),
                        value: number(repository.estimatedImpactPoints),
                      },
                      {
                        label: t('codeReviewer.analytics.highImpactChanges'),
                        value: number(repository.highImpactChanges),
                      },
                    ],
                    [
                      {
                        label: t('common.critical'),
                        value: number(repository.criticalFindings),
                      },
                      {
                        label: t('codeReviewer.gateThreshold.warning'),
                        value: number(repository.warningFindings),
                      },
                      {
                        label: t('agentChat.suggestion.title'),
                        value: number(repository.suggestionFindings),
                      },
                    ],
                  ]}
                />
              }
            />
          ))}
        </RowGroup>
      </Section>

      {showLeaderboard ? (
        <Section label={t('codeReviewer.analytics.prAuthorLeaderboard')}>
          <Text variant="caption">{t('codeReviewer.analytics.leaderboardDisclaimer')}</Text>
          {sortedContributors.length === 0 ? (
            <Card>
              <EmptyState
                placement="static"
                align="center"
                icon={Users}
                iconSize={20}
                iconContainerClassName="h-10 w-10 rounded-full border border-border bg-card dark:bg-secondary-fill"
                title={t('codeReviewer.analytics.noContributors')}
                className="py-2"
              />
            </Card>
          ) : (
            <RowGroup leadingTile>
              {sortedContributors.map(contributor => (
                <RowFrame
                  key={contributor.contributorKey}
                  icon={Users}
                  title={contributor.displayName || t('prReview.overview.unknownAuthor')}
                  className="py-2"
                  titleBadge={
                    contributor.limitedData || contributor.limitedIdentity ? (
                      <View className="flex-row flex-wrap items-center gap-1">
                        {contributor.limitedData ? (
                          <AnalyticsBadge label={t('codeReviewer.analytics.limitedData')} />
                        ) : null}
                        {contributor.limitedIdentity ? (
                          <AnalyticsBadge label={t('codeReviewer.analytics.limitedIdentity')} />
                        ) : null}
                      </View>
                    ) : undefined
                  }
                  footer={
                    <MetricGrid
                      rows={[
                        [
                          {
                            label: t('codeReviewer.analytics.prsWithoutCriticalFindings'),
                            value: number(contributor.prsWithoutCriticalFindings),
                          },
                          {
                            label: t('codeReviewer.analytics.trackedPrs'),
                            value: number(contributor.trackedPrs),
                          },
                        ],
                        [
                          {
                            label: t('codeReviewer.analytics.impactPoints'),
                            value: number(contributor.estimatedImpactPoints),
                          },
                          {
                            label: t('codeReviewer.analytics.highImpactPrs'),
                            value: number(contributor.highImpactPrs),
                          },
                        ],
                        [
                          {
                            label: t('common.critical'),
                            value: number(contributor.criticalFindings),
                          },
                          {
                            label: t('codeReviewer.gateThreshold.warning'),
                            value: number(contributor.warningFindings),
                          },
                          {
                            label: t('agentChat.suggestion.title'),
                            value: number(contributor.suggestionFindings),
                          },
                        ],
                      ]}
                    />
                  }
                />
              ))}
            </RowGroup>
          )}
        </Section>
      ) : (
        <Card>
          <View className="flex-row items-start gap-3">
            <Info size={16} color={colors.mutedForeground} />
            <Text variant="muted" className="flex-1">
              {t('codeReviewer.analytics.gitlabAttributionUnavailable')}
            </Text>
          </View>
        </Card>
      )}
    </View>
  );
}
