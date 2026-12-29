/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import {
  Clock,
  Gauge,
  LineChart,
  Rows3,
  SlidersHorizontal,
  Wallet,
  X,
} from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatCalendarDate } from '@/lib/format';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
  type UsageScope,
  useUsageAnalytics,
} from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_PERIOD,
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  resolveGranularityForPeriod,
  toUsageRange,
  USAGE_PERIOD_OPTIONS,
  type UsagePeriod,
  type UsageRange,
} from '@/lib/hooks/usage-window';

import { ComputeChargesSection } from './compute-charges-section';
import { UsageBreakdownList } from './usage-breakdown-list';
import { selectUsageErrorView } from './usage-error-view';
import { UsageFilterSheet } from './usage-filter-sheet';
import {
  type ActiveUsageFilter,
  addUsageFilter,
  buildUsageUserLabelMap,
  clearUsageFilters,
  clearUsageUserFilters,
  dimensionsForScope,
  EMPTY_USAGE_FILTERS,
  hasActiveUsageFilters,
  removeUsageFilter,
  type UsageDimension,
  usageDimensionLabelKey,
  type UsageFilterDirection,
  type UsageFilters,
  usageScopeKey,
} from './usage-filters';
import { UsageFiltersBar } from './usage-filters-bar';
import { humanizeDimension } from './usage-format';
import { UsageOptionPicker } from './usage-option-picker';
import { projectDisplayLabel, projectDisplayLabels } from './usage-project-labels';
import { scopeIncludesUserDimension, singleOrgIdForUserLabels } from './usage-scope';
import { UsageSummarySkeleton, UsageSummaryTiles } from './usage-summary-tiles';
import { USAGE_TREND_METRICS, usageMetricLabelKey } from './usage-trend';
import { UsageTrendChart } from './usage-trend-chart';

const VIEW_OPTIONS = [
  { value: 'usage', labelKey: 'usage.title' },
  { value: 'compute', labelKey: 'usage.compute.title' },
] as const;

type UsageView = (typeof VIEW_OPTIONS)[number]['value'];

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

const COST_SOURCE_LABEL_KEYS = {
  cost: 'usage.costBasisBilled',
  market: 'usage.costBasisMarket',
} as const satisfies Record<UsageCostSource, string>;

/**
 * The usage screen's body for one scope. Totals, a trend chart with period,
 * granularity, cost basis, metric and grouping controls, and the cost leaders
 * per model, feature and project — plus per user for an org-wide organization
 * scope — so every breakdown web's usage page shows is reachable without its
 * tables or CSV export.
 */
export function UsageContent({
  scope,
  onOpenBreakdown,
}: Readonly<{
  scope: UsageScope;
  onOpenBreakdown?: (selection: { range: UsageRange; filters: UsageFilters }) => void;
}>) {
  const { t, i18n } = useTranslation();
  const [period, setPeriod] = useState<UsagePeriod>(DEFAULT_USAGE_PERIOD);
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForPeriod(DEFAULT_USAGE_PERIOD)
  );
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [groupBy, setGroupBy] = useState<UsageDimension | 'none'>('none');
  const [view, setView] = useState<UsageView>('usage');
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [filtersScopeKey, setFiltersScopeKey] = useState(() => usageScopeKey(scope));
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  // A user filter or user grouping belongs to the org-wide scope that picked
  // it: another org, an org-self view or a personal scope would send
  // server-rejected ids (or the previous org's users), so drop them
  // synchronously on the scope change.
  const scopeKey = usageScopeKey(scope);
  const scopeChanged = filtersScopeKey !== scopeKey;
  if (scopeChanged) {
    setFiltersScopeKey(scopeKey);
    setFilters(current => clearUsageUserFilters(current));
  }
  const allowsUserDimension = scopeIncludesUserDimension(scope);
  if (scopeChanged && groupBy === 'user' && !allowsUserDimension) {
    setGroupBy('none');
  }
  const activeGroupBy = groupBy === 'user' && !allowsUserDimension ? 'none' : groupBy;
  const allowsUserFilters = dimensionsForScope(scope).includes('user');
  const activeFilters =
    scopeChanged || !allowsUserFilters ? clearUsageUserFilters(filters) : filters;
  const usage = useUsageAnalytics(scope, period, metric, activeFilters, view === 'usage', {
    granularity,
    costSource,
    splitBy: activeGroupBy,
  });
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
  const changePeriod = (next: UsagePeriod) => {
    setPeriod(next);
    setGranularity(defaultGranularityForPeriod(next));
  };
  const changeGranularity = (next: UsageGranularity) => {
    setGranularity(resolveGranularityForPeriod(period, next));
  };

  const userLabelOrgId = activeGroupBy === 'user' ? singleOrgIdForUserLabels(scope) : null;
  const orgWithMembers = useOrgWithMembers(userLabelOrgId);
  const seriesLabelFor = useMemo(() => {
    if (activeGroupBy === 'none') {
      return undefined;
    }
    const userLabels = new Map(buildUsageUserLabelMap(orgWithMembers.data?.members));
    for (const entry of usage.users ?? []) {
      if (entry.key && entry.label && !userLabels.has(entry.key)) {
        userLabels.set(entry.key, entry.label);
      }
    }
    const projectKeys = new Set<string>();
    for (const entry of usage.projects ?? []) {
      projectKeys.add(entry.key);
    }
    if (activeGroupBy === 'project') {
      for (const point of usage.series?.timeseries ?? []) {
        if (point.label !== undefined) {
          projectKeys.add(point.label);
        }
      }
    }
    const projectLabels = projectDisplayLabels([...projectKeys], t('usage.unattributed'));
    return (key: string) => {
      if (key === '') {
        return t('usage.unattributed');
      }
      switch (activeGroupBy) {
        case 'user': {
          return userLabels.get(key) ?? key;
        }
        case 'project': {
          return projectLabels.get(key) ?? projectDisplayLabel(key, t('usage.unattributed'));
        }
        case 'inferenceProvider': {
          return inferenceProviderName(key);
        }
        case 'feature':
        case 'mode': {
          return humanizeDimension(key, i18n.language);
        }
        case 'model': {
          return key;
        }
        default: {
          return key;
        }
      }
    };
  }, [
    activeGroupBy,
    usage.users,
    usage.projects,
    usage.series,
    orgWithMembers.data,
    t,
    i18n.language,
  ]);

  const viewOptions = VIEW_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const periodOptions = USAGE_PERIOD_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const granularityOptions = granularityOptionsForPeriod(period).map(value => ({
    value,
    label: t(GRANULARITY_LABEL_KEYS[value]),
  }));
  const costSourceOptions = (['cost', 'market'] as const).map(value => ({
    value,
    label: t(COST_SOURCE_LABEL_KEYS[value]),
  }));
  const metricOptions = USAGE_TREND_METRICS.map(value => ({
    value,
    label: t(usageMetricLabelKey(value, costSource)),
  }));
  const groupByOptions: readonly { value: UsageDimension | 'none'; label: string }[] = [
    { value: 'none', label: t('usage.breakdown.columnDate') },
    ...dimensionsForScope(scope).map(dimension => ({
      value: dimension,
      label: t(usageDimensionLabelKey(dimension)),
    })),
  ];
  const metricLabel = t(usageMetricLabelKey(metric, costSource));

  const summary = usage.summary;
  const empty = summary?.requestCount === 0;
  // No totals at all: the screen has nothing to show but the failure.
  const failed = usage.summaryError !== null && summary === undefined;
  const loading = summary === undefined && !failed;
  // Totals loaded, but a refresh of them failed: keep the numbers and flag them
  // instead of presenting stale data as current.
  const staleTotals = usage.summaryError !== null && summary !== undefined;
  const summaryErrorView = failed || staleTotals ? selectUsageErrorView(usage.summaryError) : null;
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
      <ComputeChargesSection scope={scope} range={period} />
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
        <RowGroup leadingTile>
          <UsageOptionPicker
            icon={Clock}
            title={t('usage.periodPicker')}
            value={period}
            options={periodOptions}
            onChange={changePeriod}
            testID="usage-period-picker"
          />
          {view === 'usage' && (
            <>
              <UsageOptionPicker
                icon={Gauge}
                title={t('usage.granularityPicker')}
                value={granularity}
                options={granularityOptions}
                onChange={changeGranularity}
                testID="usage-granularity-picker"
              />
              <UsageOptionPicker
                icon={Wallet}
                title={t('usage.costBasisPicker')}
                value={costSource}
                options={costSourceOptions}
                onChange={setCostSource}
                testID="usage-cost-source-picker"
              />
              <UsageOptionPicker
                icon={LineChart}
                title={t('usage.metricPicker')}
                value={metric}
                options={metricOptions}
                onChange={setMetric}
                testID="usage-metric-picker"
              />
              <UsageOptionPicker
                icon={SlidersHorizontal}
                title={t('usage.breakdown.groupBy')}
                value={activeGroupBy}
                options={groupByOptions}
                onChange={setGroupBy}
                testID="usage-group-by-picker"
              />
            </>
          )}
        </RowGroup>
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
                  onOpenBreakdown({ range: toUsageRange(period), filters: activeFilters });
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
              <Card testID="usage-trend-loading">
                <View className="h-32 flex-row items-end gap-2">
                  <Skeleton className="h-10 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-16 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-24 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-14 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-28 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-20 flex-1 rounded-t-md bg-ring-track" />
                  <Skeleton className="h-12 flex-1 rounded-t-md bg-ring-track" />
                </View>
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
              <UsageSummaryTiles summary={summary} showActiveUsers={showActiveUsers} />

              <View className="gap-3">
                <UsageTrendChart
                  data={usage.series}
                  metric={metric}
                  costSource={costSource}
                  granularity={usage.effectiveGranularity}
                  period={period}
                  window={usage.coveredWindow ?? usage.window}
                  splitBy={activeGroupBy}
                  seriesLabelFor={seriesLabelFor}
                  loading={usage.seriesLoading}
                  error={usage.seriesError}
                  isRetrying={usage.isFetching}
                  onRetry={retryAll}
                  accessibilityLabel={t('usage.chartA11y', { metric: metricLabel })}
                />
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
        range={period}
        granularity={granularity}
        costSource={costSource}
        filters={activeFilters}
        onClose={() => {
          setFilterSheetOpen(false);
        }}
        onAddFilter={addFilter}
      />
    </View>
  );
}
