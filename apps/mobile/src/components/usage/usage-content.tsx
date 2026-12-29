/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import { type TFunction } from 'i18next';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { Clock, Gauge, LineChart, Rows3, Wallet, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { formatCalendarDate } from '@/lib/format';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import {
  type UsageMetric,
  type UsageScope,
  useUsageAnalytics,
  useUsageTimeseries,
} from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  USAGE_RANGE_OPTIONS,
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
  usageRangeWindow,
  type UsageWindow,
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
import { UsageTrendChart } from './usage-trend-chart';
import { type UsageTimeseries, type UsageTrendCoverage } from './usage-trend-data';

const VIEW_OPTIONS = [
  { value: 'usage', labelKey: 'usage.title' },
  { value: 'compute', labelKey: 'usage.compute.title' },
] as const;

type UsageView = (typeof VIEW_OPTIONS)[number]['value'];

const METRIC_OPTIONS: readonly UsageMetric[] = [
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
  'costPerRequest',
  'tokensPerRequest',
  'errorRate',
  'avgLatencyMs',
  'avgGenerationTimeMs',
  'cacheHitRatio',
  'outputInputRatio',
];

const METRIC_LABEL_KEYS = {
  cost: 'common.cost',
  requests: 'organization.usageStats.requests',
  tokens: 'codeReviewer.reviewDetail.tokens',
  inputTokens: 'organization.usageStats.inputTokens',
  outputTokens: 'organization.usageStats.outputTokens',
  errorRate: 'usage.metrics.errorRate',
  avgLatencyMs: 'usage.metrics.avgLatencyMs',
  avgGenerationTimeMs: 'usage.metrics.avgGenerationTimeMs',
  costPerRequest: 'usage.metrics.costPerRequest',
  tokensPerRequest: 'usage.metrics.tokensPerRequest',
  cacheHitRatio: 'usage.metrics.cacheHitRatio',
  outputInputRatio: 'usage.metrics.outputInputRatio',
} as const satisfies Record<UsageMetric, string>;

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

const COST_SOURCE_OPTIONS: readonly { value: UsageCostSource; labelKey: string }[] = [
  { value: 'cost', labelKey: 'usage.costBasis.cost' },
  { value: 'market', labelKey: 'usage.costBasis.market' },
];

const BASE_GROUP_BY_DIMENSIONS: readonly UsageDimension[] = [
  'feature',
  'model',
  'mode',
  'inferenceProvider',
  'project',
];

function resolveChartWindow(windowRange: UsageWindow | undefined, range: UsageRange): UsageWindow {
  return windowRange ?? usageRangeWindow(range);
}

function metricLabelFor(metric: UsageMetric, costSource: UsageCostSource, t: TFunction): string {
  if (costSource === 'market') {
    if (metric === 'cost') {
      return t('usage.marketCost');
    }
    if (metric === 'costPerRequest') {
      return t('usage.metrics.marketCostPerRequest');
    }
  }
  return t(METRIC_LABEL_KEYS[metric]);
}

type UsageTrendSectionProps = Readonly<{
  data: UsageTimeseries | undefined;
  metric: UsageMetric;
  dateRange: UsageWindow;
  coverage: UsageTrendCoverage | undefined;
  groupBy: UsageDimension | 'none';
  organizationId: string | null;
  accessibilityLabel: string;
}>;

function ResolvedUserTrendSection(
  props: Omit<UsageTrendSectionProps, 'organizationId'> & Readonly<{ organizationId: string }>
) {
  const orgWithMembers = useOrgWithMembers(props.organizationId);
  const labels = useMemo(
    () => buildUsageUserLabelMap(orgWithMembers.data?.members),
    [orgWithMembers.data]
  );
  const seriesLabelFor = useCallback((key: string) => labels.get(key) ?? key, [labels]);
  return (
    <UsageTrendChart
      data={props.data}
      metric={props.metric}
      dateRange={props.dateRange}
      coverage={props.coverage}
      seriesLabelFor={seriesLabelFor}
      accessibilityLabel={props.accessibilityLabel}
    />
  );
}

function UsageTrendSection(props: UsageTrendSectionProps) {
  const { t, i18n } = useTranslation();
  const projectValues = useMemo(
    () =>
      props.groupBy === 'project'
        ? (props.data?.timeseries ?? []).map(point => point.label ?? '')
        : [],
    [props.data, props.groupBy]
  );
  const projectLabels = useMemo(
    () => projectDisplayLabels(projectValues, t('usage.unattributed')),
    [projectValues, t]
  );
  if (props.groupBy === 'user' && props.organizationId !== null) {
    const { organizationId, ...rest } = props;
    return <ResolvedUserTrendSection {...rest} organizationId={organizationId} />;
  }
  let seriesLabelFor: ((key: string) => string) | undefined = undefined;
  if (props.groupBy === 'project') {
    seriesLabelFor = key =>
      projectLabels.get(key) ?? projectDisplayLabel(key, t('usage.unattributed'));
  } else if (props.groupBy === 'inferenceProvider') {
    seriesLabelFor = inferenceProviderName;
  } else if (props.groupBy === 'feature' || props.groupBy === 'mode') {
    seriesLabelFor = key => humanizeDimension(key, i18n.language);
  } else if (props.groupBy === 'model') {
    seriesLabelFor = key => key;
  }
  return (
    <UsageTrendChart
      data={props.data}
      metric={props.metric}
      dateRange={props.dateRange}
      coverage={props.coverage}
      seriesLabelFor={seriesLabelFor}
      accessibilityLabel={props.accessibilityLabel}
    />
  );
}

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
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForPeriod(DEFAULT_USAGE_RANGE)
  );
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [groupBy, setGroupBy] = useState<UsageDimension | 'none'>('none');
  const [view, setView] = useState<UsageView>('usage');
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [filtersScopeKey, setFiltersScopeKey] = useState(() => usageScopeKey(scope));
  const [groupByScopeKey, setGroupByScopeKey] = useState(() => usageScopeKey(scope));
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
  const groupByScopeChanged = groupByScopeKey !== scopeKey;
  if (groupByScopeChanged) {
    setGroupByScopeKey(scopeKey);
    if (groupBy === 'user') {
      setGroupBy('none');
    }
  }
  const groupAllowsUser = scopeIncludesUserDimension(scope);
  const effectiveGroupBy =
    groupBy === 'user' && (groupByScopeChanged || !groupAllowsUser) ? 'none' : groupBy;
  const granularityChoices = granularityOptionsForPeriod(range);
  const effectiveGranularity = granularityChoices.includes(granularity)
    ? granularity
    : defaultGranularityForPeriod(range);

  const usage = useUsageAnalytics(
    scope,
    range,
    'cost',
    activeFilters,
    view === 'usage',
    costSource
  );
  const trend = useUsageTimeseries({
    scope,
    range,
    granularity: effectiveGranularity,
    metric,
    costSource,
    splitBy: effectiveGroupBy,
    activeFilters,
    enabled: view === 'usage',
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
  const changeRange = (nextRange: UsageRange) => {
    setRange(nextRange);
    setGranularity(defaultGranularityForPeriod(nextRange));
  };

  const viewOptions = VIEW_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const rangeOptions = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const metricOptions = METRIC_OPTIONS.map(option => ({
    value: option,
    label: metricLabelFor(option, costSource, t),
  }));
  const granularityOptions = granularityChoices.map(option => ({
    value: option,
    label: t(GRANULARITY_LABEL_KEYS[option]),
  }));
  const costSourceOptions = COST_SOURCE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const groupByOptions = [
    { value: 'none' as const, label: t('usage.breakdown.columnDate') },
    ...BASE_GROUP_BY_DIMENSIONS.map(dimension => ({
      value: dimension,
      label: t(usageDimensionLabelKey(dimension)),
    })),
    ...(groupAllowsUser
      ? [{ value: 'user' as const, label: t(usageDimensionLabelKey('user')) }]
      : []),
  ];
  const metricLabel = metricLabelFor(metric, costSource, t);
  const granularityLabel = t(GRANULARITY_LABEL_KEYS[effectiveGranularity]);
  const organizationId = singleOrgIdForUserLabels(scope);

  const summary = usage.summary;
  const empty = summary?.requestCount === 0;
  // No totals at all: the screen has nothing to show but the failure.
  const failed = usage.summaryError !== null && summary === undefined;
  const loading = summary === undefined && !failed;
  // Totals loaded, but a refresh of them failed: keep the numbers and flag them
  // instead of presenting stale data as current.
  const staleTotals = usage.summaryError !== null && summary !== undefined;
  const summaryErrorView = failed || staleTotals ? selectUsageErrorView(usage.summaryError) : null;
  const trendError: unknown = trend.error;
  const seriesErrorView =
    trendError === null || trendError === undefined ? null : selectUsageErrorView(trendError);
  const seriesLoading = trend.isLoading && trend.data === undefined && seriesErrorView === null;
  const chartWindow = resolveChartWindow(trend.window, range);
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
    trend.refetch();
  };
  const computeContent =
    scope.kind === 'all-organizations' ? (
      <Card>
        <Text variant="muted">{t('usage.compute.selectOneOrg')}</Text>
      </Card>
    ) : (
      <ComputeChargesSection scope={scope} range={range} />
    );

  let trendContent: ReactNode = null;
  if (seriesErrorView !== null) {
    trendContent = (
      <QueryError
        variant={seriesErrorView.variant}
        onRetry={seriesErrorView.showRetry ? retryAll : undefined}
        isRetrying={trend.isFetching}
        compact
      />
    );
  } else if (seriesLoading) {
    trendContent = (
      <Card padding="none">
        <Skeleton className="h-44 w-full rounded-xl" />
      </Card>
    );
  } else {
    trendContent = (
      <UsageTrendSection
        data={trend.data}
        metric={metric}
        dateRange={chartWindow}
        coverage={trend.coverage}
        groupBy={effectiveGroupBy}
        organizationId={organizationId}
        accessibilityLabel={t('usage.chartA11y', {
          metric: metricLabel,
          granularity: granularityLabel,
        })}
      />
    );
  }

  return (
    <View className="gap-6">
      <View className="gap-3">
        <SegmentedControl
          options={viewOptions}
          value={view}
          onChange={setView}
          accessibilityLabel={t('usage.viewPicker')}
          semantics="tabs"
        />
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          className="grow-0"
          contentContainerClassName="items-center gap-2"
          testID="usage-trend-controls"
        >
          <UsageOptionPicker
            compact
            icon={Clock}
            title={t('usage.periodPicker')}
            value={range}
            options={rangeOptions}
            onChange={changeRange}
            testID="usage-period-picker"
          />
          {view === 'usage' && (
            <>
              <UsageOptionPicker
                compact
                icon={Wallet}
                title={t('usage.costBasis.title')}
                value={costSource}
                options={costSourceOptions}
                onChange={setCostSource}
                testID="usage-cost-basis-picker"
              />
              <UsageOptionPicker
                compact
                icon={LineChart}
                title={t('usage.metricPicker')}
                value={metric}
                options={metricOptions}
                onChange={setMetric}
                testID="usage-metric-picker"
              />
              <UsageOptionPicker
                compact
                icon={Gauge}
                title={t('usage.granularity.title')}
                value={effectiveGranularity}
                options={granularityOptions}
                onChange={setGranularity}
                testID="usage-granularity-picker"
              />
              <UsageOptionPicker
                compact
                icon={Rows3}
                title={t('usage.breakdown.groupBy')}
                value={effectiveGroupBy}
                options={groupByOptions}
                onChange={setGroupBy}
                testID="usage-group-by-picker"
              />
            </>
          )}
        </ScrollView>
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
              compact
            />
          )}

          {loading && (
            // The tiles and the chart at their loaded size: each tile card
            // prints the same bars in the same order, and the chart keeps its
            // own frame so the swap to real content cannot move the screen.
            <View className="gap-6">
              <UsageSummarySkeleton showActiveUsers={showActiveUsers} />
              <Card padding="none">
                <Skeleton className="h-44 w-full rounded-xl" />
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

              <View className="gap-3">{trendContent}</View>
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
        onClose={() => {
          setFilterSheetOpen(false);
        }}
        onAddFilter={addFilter}
      />
    </View>
  );
}
