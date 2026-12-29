/* eslint-disable max-lines -- repository metrics and the contributor leaderboard share the sort control and metric-row primitives. */
import { type TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { FieldSelect } from '@/components/ui/field-select';
import { Info } from '@/components/ui/icons';
import { MenuSheet } from '@/components/ui/menu-sheet';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  type CodeReviewAnalyticsContributorRow,
  type CodeReviewAnalyticsDashboard,
  type CodeReviewAnalyticsRepositoryRow,
  type ContributorSortKey,
  nextSortDirection,
  type RepositorySortKey,
  sortContributorRows,
  type SortDirection,
  sortRepositoryRows,
} from './analytics-helpers';

const REPOSITORY_SORT_KEYS = [
  'repository',
  'trackedPrsOrMrs',
  'estimatedImpactPoints',
  'highImpactChanges',
  'criticalFindings',
  'warningFindings',
  'suggestionFindings',
] as const satisfies readonly RepositorySortKey[];

const CONTRIBUTOR_SORT_KEYS = [
  'displayName',
  'prsWithoutCriticalFindings',
  'trackedPrs',
  'estimatedImpactPoints',
  'highImpactPrs',
  'criticalFindings',
  'warningFindings',
  'suggestionFindings',
] as const satisfies readonly ContributorSortKey[];

function trackedChangesLabel(t: TFunction, platform: 'github' | 'gitlab'): string {
  return platform === 'github'
    ? t('codeReviewer.analytics.trackedPrs')
    : t('codeReviewer.analytics.trackedMrs');
}

function repositorySortLabel(
  key: RepositorySortKey,
  t: TFunction,
  platform: 'github' | 'gitlab'
): string {
  switch (key) {
    case 'repository': {
      return t('common.repository');
    }
    case 'trackedPrsOrMrs': {
      return trackedChangesLabel(t, platform);
    }
    case 'estimatedImpactPoints': {
      return t('codeReviewer.analytics.impactPoints');
    }
    case 'highImpactChanges': {
      return t('codeReviewer.analytics.highImpactChanges');
    }
    case 'criticalFindings': {
      return t('codeReviewer.analytics.criticalFindings');
    }
    case 'warningFindings': {
      return t('codeReviewer.analytics.warningFindings');
    }
    case 'suggestionFindings': {
      return t('codeReviewer.analytics.suggestionFindings');
    }
    default: {
      return t('common.repository');
    }
  }
}

function contributorSortLabel(key: ContributorSortKey, t: TFunction): string {
  switch (key) {
    case 'displayName': {
      return t('codeReviewer.analytics.author');
    }
    case 'prsWithoutCriticalFindings': {
      return t('codeReviewer.analytics.prsWithoutCriticalFindings');
    }
    case 'trackedPrs': {
      return t('codeReviewer.analytics.trackedPrs');
    }
    case 'estimatedImpactPoints': {
      return t('codeReviewer.analytics.impactPoints');
    }
    case 'highImpactPrs': {
      return t('codeReviewer.analytics.highImpactPrs');
    }
    case 'criticalFindings': {
      return t('codeReviewer.analytics.criticalFindings');
    }
    case 'warningFindings': {
      return t('codeReviewer.analytics.warningFindings');
    }
    case 'suggestionFindings': {
      return t('codeReviewer.analytics.suggestionFindings');
    }
    default: {
      return t('codeReviewer.analytics.author');
    }
  }
}

function sortValue(label: string, direction: SortDirection, t: TFunction): string {
  return direction === 'ascending'
    ? t('usage.breakdown.sortAscending', { column: label })
    : t('usage.breakdown.sortDescending', { column: label });
}

function MetricLine({ label, value }: Readonly<{ label: string; value: string }>) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text variant="muted" className="min-w-0 flex-1 text-xs">
        {label}
      </Text>
      <Text className="text-sm tabular-nums">{value}</Text>
    </View>
  );
}

function CapabilityBadge({ label }: Readonly<{ label: string }>) {
  return (
    <View className="rounded-full border border-border px-2 py-0.5">
      <Text variant="caption">{label}</Text>
    </View>
  );
}

function RepositoryCard({
  row,
  platform,
}: Readonly<{
  row: CodeReviewAnalyticsRepositoryRow;
  platform: 'github' | 'gitlab';
}>) {
  const { t, i18n } = useTranslation();
  const number = (value: number) => formatNumber(value, i18n.language);
  const totalFindings = row.criticalFindings + row.warningFindings + row.suggestionFindings;
  return (
    <Card>
      <Text variant="heading" numberOfLines={1}>
        {row.repository}
      </Text>
      <Text variant="caption">
        {t('codeReviewer.analytics.repositoryLine', {
          reviews: number(row.trackedPrsOrMrs),
          findings: number(totalFindings),
        })}
      </Text>
      <View className="gap-1.5">
        <MetricLine label={trackedChangesLabel(t, platform)} value={number(row.trackedPrsOrMrs)} />
        <MetricLine
          label={t('codeReviewer.analytics.impactPoints')}
          value={number(row.estimatedImpactPoints)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.highImpactChanges')}
          value={number(row.highImpactChanges)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.criticalFindings')}
          value={number(row.criticalFindings)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.warningFindings')}
          value={number(row.warningFindings)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.suggestionFindings')}
          value={number(row.suggestionFindings)}
        />
      </View>
    </Card>
  );
}

function RepositoryMetricsSection({
  platform,
  repositories,
}: Readonly<{
  platform: 'github' | 'gitlab';
  repositories: readonly CodeReviewAnalyticsRepositoryRow[];
}>) {
  const { t } = useTranslation();
  const [sort, setSort] = useState<{
    key: RepositorySortKey;
    direction: SortDirection;
  }>({ key: 'estimatedImpactPoints', direction: 'descending' });
  const [menuOpen, setMenuOpen] = useState(false);
  const sortedRows = sortRepositoryRows(repositories, sort.key, sort.direction);
  const options = REPOSITORY_SORT_KEYS.map(key => ({
    label: repositorySortLabel(key, t, platform),
    selected: key === sort.key,
  }));

  return (
    <Section label={t('common.repositories')}>
      <Text variant="caption">{t('codeReviewer.analytics.repositoryMetricsDescription')}</Text>
      <FieldSelect
        label={t('securityAgent.filter.sortBy')}
        value={sortValue(repositorySortLabel(sort.key, t, platform), sort.direction, t)}
        onPress={() => {
          setMenuOpen(true);
        }}
      />
      <MenuSheet
        visible={menuOpen}
        title={t('securityAgent.filter.sortBy')}
        options={options}
        cancelLabel={t('common.cancel')}
        onClose={() => {
          setMenuOpen(false);
        }}
        onSelect={index => {
          const key = REPOSITORY_SORT_KEYS[index];
          if (key !== undefined) {
            setSort(current => ({
              key,
              direction: nextSortDirection(
                current,
                key,
                key === 'repository' ? 'ascending' : 'descending'
              ),
            }));
          }
          setMenuOpen(false);
        }}
      />
      <View className="gap-3">
        {sortedRows.map(row => (
          <RepositoryCard key={row.repository} row={row} platform={platform} />
        ))}
      </View>
    </Section>
  );
}

function ContributorCard({ row }: Readonly<{ row: CodeReviewAnalyticsContributorRow }>) {
  const { t, i18n } = useTranslation();
  const number = (value: number) => formatNumber(value, i18n.language);
  const displayName =
    row.displayName.trim().length > 0 ? row.displayName : t('prReview.overview.unknownAuthor');
  return (
    <Card>
      <View className="flex-row flex-wrap items-center gap-2">
        <Text variant="heading" className="min-w-0" numberOfLines={1}>
          {displayName}
        </Text>
        {row.limitedData ? (
          <CapabilityBadge label={t('codeReviewer.analytics.limitedData')} />
        ) : null}
        {row.limitedIdentity ? (
          <CapabilityBadge label={t('codeReviewer.analytics.limitedIdentity')} />
        ) : null}
      </View>
      <View className="gap-1.5">
        <MetricLine
          label={t('codeReviewer.analytics.prsWithoutCriticalFindings')}
          value={number(row.prsWithoutCriticalFindings)}
        />
        <MetricLine label={t('codeReviewer.analytics.trackedPrs')} value={number(row.trackedPrs)} />
        <MetricLine
          label={t('codeReviewer.analytics.impactPoints')}
          value={number(row.estimatedImpactPoints)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.highImpactPrs')}
          value={number(row.highImpactPrs)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.criticalFindings')}
          value={number(row.criticalFindings)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.warningFindings')}
          value={number(row.warningFindings)}
        />
        <MetricLine
          label={t('codeReviewer.analytics.suggestionFindings')}
          value={number(row.suggestionFindings)}
        />
      </View>
    </Card>
  );
}

function ContributorLeaderboardSection({
  platform,
  contributors,
}: Readonly<{
  platform: 'github' | 'gitlab';
  contributors: CodeReviewAnalyticsDashboard['contributors'];
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [sort, setSort] = useState<{
    key: ContributorSortKey;
    direction: SortDirection;
  }>({ key: 'estimatedImpactPoints', direction: 'descending' });
  const [menuOpen, setMenuOpen] = useState(false);

  if (platform === 'gitlab' || contributors.capability !== 'available') {
    return (
      <View className="flex-row items-start gap-2 rounded-lg border border-info-tile-border bg-info-tile-bg px-3 py-2.5">
        <View className="pt-0.5">
          <Info size={16} color={colors.info} />
        </View>
        <Text className="min-w-0 flex-1 text-sm text-foreground">
          {t('codeReviewer.analytics.attributionUnavailable')}
        </Text>
      </View>
    );
  }

  const sortedRows = sortContributorRows(contributors.rows, sort.key, sort.direction);
  const options = CONTRIBUTOR_SORT_KEYS.map(key => ({
    label: contributorSortLabel(key, t),
    selected: key === sort.key,
  }));

  return (
    <Section label={t('codeReviewer.analytics.contributorLeaderboard')}>
      <Text variant="caption">{t('codeReviewer.analytics.contributorLeaderboardDescription')}</Text>
      {sortedRows.length === 0 ? (
        <Text variant="muted">{t('codeReviewer.analytics.noContributorAnalytics')}</Text>
      ) : (
        <>
          <FieldSelect
            label={t('securityAgent.filter.sortBy')}
            value={sortValue(contributorSortLabel(sort.key, t), sort.direction, t)}
            onPress={() => {
              setMenuOpen(true);
            }}
          />
          <MenuSheet
            visible={menuOpen}
            title={t('securityAgent.filter.sortBy')}
            options={options}
            cancelLabel={t('common.cancel')}
            onClose={() => {
              setMenuOpen(false);
            }}
            onSelect={index => {
              const key = CONTRIBUTOR_SORT_KEYS[index];
              if (key !== undefined) {
                setSort(current => ({
                  key,
                  direction: nextSortDirection(
                    current,
                    key,
                    key === 'displayName' ? 'ascending' : 'descending'
                  ),
                }));
              }
              setMenuOpen(false);
            }}
          />
          <View className="gap-3">
            {sortedRows.map(row => (
              <ContributorCard key={row.contributorKey} row={row} />
            ))}
          </View>
        </>
      )}
    </Section>
  );
}

export function AnalyticsTablesSections({
  platform,
  repositories,
  contributors,
}: Readonly<{
  platform: 'github' | 'gitlab';
  repositories: readonly CodeReviewAnalyticsRepositoryRow[];
  contributors: CodeReviewAnalyticsDashboard['contributors'];
}>) {
  return (
    <View className="gap-6">
      {repositories.length > 0 ? (
        <RepositoryMetricsSection platform={platform} repositories={repositories} />
      ) : null}
      <ContributorLeaderboardSection platform={platform} contributors={contributors} />
    </View>
  );
}
