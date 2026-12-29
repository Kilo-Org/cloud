/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { LineChart, Rows3, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { formatCalendarDate } from '@/lib/format';
import {
  type UsageCostSource,
  type UsageMetric,
  type UsageScope,
  useUsageAnalytics,
} from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  USAGE_RANGE_OPTIONS,
  type UsageRange,
} from '@/lib/hooks/usage-window';

import { ComputeChargesSection } from './compute-charges-section';
import { UsageBarChart } from './usage-bar-chart';
import { UsageBreakdownList } from './usage-breakdown-list';
import { selectUsageErrorView } from './usage-error-view';
import { UsageFilterSheet } from './usage-filter-sheet';
import {
  type ActiveUsageFilter,
  addUsageFilter,
  clearUsageFilters,
  clearUsageUserFilters,
  dimensionsForScope,
  EMPTY_USAGE_FILTERS,
  hasActiveUsageFilters,
  removeUsageFilter,
  type UsageDimension,
  type UsageFilterDirection,
  type UsageFilters,
  usageScopeKey,
} from './usage-filters';
import { UsageFiltersBar } from './usage-filters-bar';
import { projectDisplayLabel, projectDisplayLabels } from './usage-project-labels';
import { scopeIncludesUserDimension } from './usage-scope';
import { UsageSummarySkeleton, UsageSummaryTiles } from './usage-summary-tiles';

const VIEW_OPTIONS = [
  { value: 'usage', labelKey: 'usage.title' },
  { value: 'compute', labelKey: 'usage.compute.title' },
] as const;

type UsageView = (typeof VIEW_OPTIONS)[number]['value'];

/**
 * The metric options reuse the labels the rest of the app already gives these
 * three measures, so "Cost" here is the same word the credits card uses.
 */
const METRIC_OPTIONS = [
  { value: 'cost', labelKey: 'common.cost' },
  { value: 'requests', labelKey: 'organization.usageStats.requests' },
  { value: 'tokens', labelKey: 'codeReviewer.reviewDetail.tokens' },
] as const;

const COST_BASIS_OPTIONS = [
  { value: 'cost', labelKey: 'usage.costBasis.billed' },
  { value: 'market', labelKey: 'usage.costBasis.market' },
] as const;

/**
 * The usage screen's body for one scope. Totals, a daily chart and the cost
 * leaders per model, feature and project — plus per user for an org-wide
 * organization scope — so every breakdown web's usage page shows is reachable
 * without its tables or CSV export.
 */
export function UsageContent({
  scope,
  onOpenBreakdown,
}: Readonly<{
  scope: UsageScope;
  onOpenBreakdown?: (selection: { range: UsageRange; filters: UsageFilters }) => void;
}>) {
  const { t, i18n } = useTranslation();
  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [view, setView] = useState<UsageView>('usage');
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [filtersScopeKey, setFiltersScopeKey] = useState(() => usageScopeKey(scope));
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  // A user filter belongs to the org-wide scope that picked it: another org,
  // an org-self view or a personal scope would send server-rejected ids (or
  // the previous org's users), so drop them synchronously on the scope change.
  const scopeKey = usageScopeKey(scope);
  const scopeChanged = filtersScopeKey !== scopeKey;
  if (scopeChanged) {
    setFiltersScopeKey(scopeKey);
    setFilters(current => clearUsageUserFilters(current));
  }
  const allowsUserFilters = dimensionsForScope(scope).includes('user');
  const activeFilters =
    scopeChanged || !allowsUserFilters ? clearUsageUserFilters(filters) : filters;
  const usage = useUsageAnalytics(
    scope,
    range,
    metric,
    activeFilters,
    view === 'usage',
    costSource
  );
  const hasFilters = hasActiveUsageFilters(activeFilters);
  const clearAllFilters = () => {
    setFilters(clearUsageFilters());
  };
  const removeFilter = (filter: ActiveUsageFilter) => {
    setFilters(current =>
      removeUsageFilter(current, filter.dimension, filter.direction, filter.value)
    );
  };
  const addFilter = (dimension: UsageDimension, direction: UsageFilterDirection, value: string) => {
    setFilters(current => addUsageFilter(current, dimension, direction, value));
  };

  const viewOptions = VIEW_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const rangeOptions = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const costBasisOptions = COST_BASIS_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const metricOptions = METRIC_OPTIONS.map(option => ({
    value: option.value,
    label:
      option.value === 'cost' && costSource === 'market'
        ? t('usage.costBasis.estMarketCost')
        : t(option.labelKey),
  }));
  const metricLabel = metricOptions.find(option => option.value === metric)?.label ?? '';

  const summary = usage.summary;
  const empty = summary?.requestCount === 0;
  // No totals at all: the screen has nothing to show but the failure.
  const failed = usage.summaryError !== null && summary === undefined;
  const loading = summary === undefined && !failed;
  // Totals loaded, but a refresh of them failed: keep the numbers and flag them
  // instead of presenting stale data as current.
  const staleTotals = usage.summaryError !== null && summary !== undefined;
  const summaryErrorView = failed || staleTotals ? selectUsageErrorView(usage.summaryError) : null;
  const seriesErrorView =
    usage.seriesError === null ? null : selectUsageErrorView(usage.seriesError);
  const showsUsers = scopeIncludesUserDimension(scope);
  const showActiveUsers =
    scope.kind === 'all-organizations' || (scope.kind === 'organization' && scope.orgWide);
  const projectLabels = useMemo(
    () =>
      projectDisplayLabels(
        (usage.projects ?? []).map(entry => entry.key),
        t('usage.unattributed')
      ),
    [usage.projects, t]
  );
  const showHistoryNotice = usage.historyPartial && !loading && !failed;
  const retryAll = () => {
    usage.refetch();
  };
  const computeContent =
    scope.kind === 'all-organizations' ? (
      <Card>
        <Text variant="muted">{t('usage.compute.selectOneOrg')}</Text>
      </Card>
    ) : (
      <ComputeChargesSection scope={scope} range={range} />
    );

  return (
    <View className="gap-6">
      <View className="gap-2">
        <SegmentedControl
          options={viewOptions}
          value={view}
          onChange={setView}
          accessibilityLabel={t('usage.viewPicker')}
          semantics="tabs"
        />
        <SegmentedControl
          options={rangeOptions}
          value={range}
          onChange={setRange}
          accessibilityLabel={t('usage.rangePicker')}
        />
        {view === 'usage' && (
          <SegmentedControl
            options={costBasisOptions}
            value={costSource}
            onChange={setCostSource}
            accessibilityLabel={t('usage.costBasis.picker')}
          />
        )}
        {view === 'usage' && showHistoryNotice && (
          <Text variant="caption">
            {usage.coverageStart === null
              ? t('usage.historyNotBuiltNotice')
              : t('usage.historyPartialNotice', {
                  date: formatCalendarDate(usage.coverageStart.slice(0, 10), i18n.language),
                })}
          </Text>
        )}
      </View>

      {view === 'compute' ? (
        computeContent
      ) : (
        <>
          <UsageFiltersBar
            scope={scope}
            filters={activeFilters}
            onOpenSheet={() => {
              setFilterSheetOpen(true);
            }}
            onRemoveFilter={removeFilter}
            onClearAll={clearAllFilters}
          />

          {onOpenBreakdown !== undefined && (
            <RowGroup leadingTile>
              <ConfigureRow
                icon={Rows3}
                title={t('usage.breakdown.title')}
                subtitle={t('usage.breakdown.entrySubtitle')}
                hue="sage"
                testID="usage-open-breakdown"
                onPress={() => {
                  onOpenBreakdown({ range, filters: activeFilters });
                }}
              />
            </RowGroup>
          )}

          {summaryErrorView !== null && (
            <QueryError
              variant={summaryErrorView.variant}
              onRetry={summaryErrorView.showRetry ? retryAll : undefined}
              isRetrying={usage.isFetching}
              placement="top"
            />
          )}

          {loading && (
            // The tiles and the chart at their loaded size: each tile card
            // prints the same bars in the same order, and the chart keeps its
            // own frame so the swap to real content cannot move the screen.
            <View className="gap-6">
              <UsageSummarySkeleton showActiveUsers={showActiveUsers} />
              <Card>
                <Skeleton className="h-32 w-full rounded-lg bg-muted-soft" />
              </Card>
            </View>
          )}

          {!loading && !failed && empty && (
            <EmptyState
              icon={LineChart}
              title={t('usage.emptyTitle')}
              placement="top"
              action={
                hasFilters ? (
                  <StateAction
                    label={t('common.clearFilters')}
                    icon={X}
                    onPress={clearAllFilters}
                  />
                ) : undefined
              }
            />
          )}

          {!loading && !failed && summary !== undefined && !empty && (
            <>
              <UsageSummaryTiles
                summary={summary}
                showActiveUsers={showActiveUsers}
                costSource={costSource}
              />

              <View className="gap-3">
                <SegmentedControl
                  options={metricOptions}
                  value={metric}
                  onChange={setMetric}
                  accessibilityLabel={t('usage.metricPicker')}
                />
                {seriesErrorView !== null ? (
                  <QueryError
                    variant={seriesErrorView.variant}
                    onRetry={seriesErrorView.showRetry ? retryAll : undefined}
                    isRetrying={usage.isFetching}
                  />
                ) : (
                  <UsageBarChart
                    points={usage.points ?? []}
                    accessibilityLabel={t('usage.chartA11y', { metric: metricLabel })}
                  />
                )}
              </View>
            </>
          )}

          {!empty && (
            <>
              <UsageBreakdownList
                title={t('usage.topModels')}
                entries={usage.models ?? []}
                loading={usage.isLoading}
                error={usage.modelsError}
                emptyTitle={t('usage.emptyTitle')}
                onRetry={retryAll}
                isRetrying={usage.isFetching}
              />
              <UsageBreakdownList
                title={t('usage.topFeatures')}
                entries={usage.features ?? []}
                humanize
                loading={usage.isLoading}
                error={usage.featuresError}
                emptyTitle={t('usage.emptyTitle')}
                onRetry={retryAll}
                isRetrying={usage.isFetching}
              />
              <UsageBreakdownList
                title={t('usage.topProjects')}
                entries={usage.projects ?? []}
                labelFor={entry =>
                  projectLabels.get(entry.key) ??
                  projectDisplayLabel(entry.key, t('usage.unattributed'))
                }
                loading={usage.isLoading}
                error={usage.projectsError}
                emptyTitle={t('usage.emptyTitle')}
                onRetry={retryAll}
                isRetrying={usage.isFetching}
              />
              {showsUsers && (
                <UsageBreakdownList
                  title={t('usage.topUsers')}
                  entries={usage.users ?? []}
                  loading={usage.isLoading}
                  error={usage.usersError}
                  emptyTitle={t('usage.emptyTitle')}
                  onRetry={retryAll}
                  isRetrying={usage.isFetching}
                />
              )}
            </>
          )}
        </>
      )}
      <UsageFilterSheet
        visible={filterSheetOpen}
        scope={scope}
        range={range}
        filters={activeFilters}
        costSource={costSource}
        onClose={() => {
          setFilterSheetOpen(false);
        }}
        onAddFilter={addFilter}
      />
    </View>
  );
}
