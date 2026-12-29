/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { ChevronDown, LineChart, Rows3, X } from '@/components/ui/icons';
import { MenuSheet, type MenuSheetOption } from '@/components/ui/menu-sheet';
import { RowGroup } from '@/components/ui/row-group';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatCalendarDate } from '@/lib/format';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
  type UsageScope,
  useUsageAnalytics,
} from '@/lib/hooks/use-usage-analytics';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForRange,
  granularityOptionsForRange,
  USAGE_PERIOD_OPTIONS,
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
  usageDimensionLabelKey,
  type UsageFilterDirection,
  type UsageFilters,
  usageScopeKey,
} from './usage-filters';
import { UsageFiltersBar } from './usage-filters-bar';
import { humanizeDimension } from './usage-format';
import { projectDisplayLabel, projectDisplayLabels } from './usage-project-labels';
import { scopeIncludesUserDimension } from './usage-scope';
import { UsageSummarySkeleton, UsageSummaryTiles } from './usage-summary-tiles';
import { OTHER_SERIES_KEY } from './usage-trend';

const VIEW_OPTIONS = [
  { value: 'usage', labelKey: 'usage.title' },
  { value: 'compute', labelKey: 'usage.compute.title' },
] as const;

type UsageView = (typeof VIEW_OPTIONS)[number]['value'];

const METRIC_OPTIONS = [
  { value: 'cost', labelKey: 'usage.costBasis.cost' },
  { value: 'requests', labelKey: 'organization.usageStats.requests' },
  { value: 'tokens', labelKey: 'codeReviewer.reviewDetail.tokens' },
  { value: 'inputTokens', labelKey: 'organization.usageStats.inputTokens' },
  { value: 'outputTokens', labelKey: 'organization.usageStats.outputTokens' },
  { value: 'costPerRequest', labelKey: 'usage.metrics.costPerRequest' },
  { value: 'tokensPerRequest', labelKey: 'usage.metrics.tokensPerRequest' },
  { value: 'errorRate', labelKey: 'usage.metrics.errorRate' },
  { value: 'avgLatencyMs', labelKey: 'usage.metrics.avgLatencyMs' },
  { value: 'avgGenerationTimeMs', labelKey: 'usage.metrics.avgGenerationTimeMs' },
  { value: 'cacheHitRatio', labelKey: 'usage.metrics.cacheHitRatio' },
  { value: 'outputInputRatio', labelKey: 'usage.metrics.outputInputRatio' },
] as const satisfies readonly { value: UsageMetric; labelKey: string }[];

const COST_SOURCE_OPTIONS = [
  { value: 'cost', labelKey: 'usage.costBasis.cost' },
  { value: 'market', labelKey: 'usage.costBasis.market' },
] as const satisfies readonly { value: UsageCostSource; labelKey: string }[];

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

const GROUP_BY_DIMENSIONS = [
  'feature',
  'model',
  'mode',
  'inferenceProvider',
  'project',
  'user',
] as const satisfies readonly UsageDimension[];

export type UsageGroupBy = UsageDimension | 'none';
type PickerKind = 'period' | 'granularity' | 'costBasis' | 'metric' | 'groupBy';

function metricLabelKey(
  metric: UsageMetric,
  costSource: UsageCostSource
):
  | (typeof METRIC_OPTIONS)[number]['labelKey']
  | 'usage.metrics.marketCost'
  | 'usage.metrics.marketCostPerRequest' {
  if (costSource === 'market' && metric === 'cost') {
    return 'usage.metrics.marketCost';
  }
  if (costSource === 'market' && metric === 'costPerRequest') {
    return 'usage.metrics.marketCostPerRequest';
  }
  return METRIC_OPTIONS.find(option => option.value === metric)?.labelKey ?? 'usage.costBasis.cost';
}

/** One labelled picker button that opens a single-select MenuSheet. */
function PickerButton({
  label,
  value,
  onPress,
}: Readonly<{ label: string; value: string; onPress: () => void }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const text = t('ssh.field.value', { label, value });
  return (
    <Button variant="outline" size="sm" accessibilityLabel={text} onPress={onPress}>
      <Text numberOfLines={1}>{text}</Text>
      <ChevronDown size={14} color={colors.mutedForeground} />
    </Button>
  );
}

type UsageTrendsControlsProps = Readonly<{
  showUsageControls: boolean;
  range: UsageRange;
  onRangeChange: (range: UsageRange) => void;
  granularity: UsageGranularity;
  onGranularityChange: (granularity: UsageGranularity) => void;
  costSource: UsageCostSource;
  onCostSourceChange: (costSource: UsageCostSource) => void;
  metric: UsageMetric;
  onMetricChange: (metric: UsageMetric) => void;
  groupBy: UsageGroupBy;
  onGroupByChange: (groupBy: UsageGroupBy) => void;
  allowsUserGroup: boolean;
}>;

/**
 * Period, granularity, cost basis, metric and group-by pickers. The usage
 * dashboard and its design-gate fixture share this control block so both use
 * the same options and labels.
 */
export function UsageTrendsControls({
  showUsageControls,
  range,
  onRangeChange,
  granularity,
  onGranularityChange,
  costSource,
  onCostSourceChange,
  metric,
  onMetricChange,
  groupBy,
  onGroupByChange,
  allowsUserGroup,
}: Readonly<UsageTrendsControlsProps>) {
  const { t } = useTranslation();
  const [openPicker, setOpenPicker] = useState<PickerKind | null>(null);
  const periodOptions = USAGE_PERIOD_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const granularityOptions = granularityOptionsForRange(range);
  const costSourceOptions = COST_SOURCE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const metricOptions = METRIC_OPTIONS.map(option => ({
    value: option.value,
    label: t(metricLabelKey(option.value, costSource)),
  }));
  const groupByOptions: readonly { value: UsageGroupBy; label: string }[] = [
    { value: 'none', label: t('usage.breakdown.columnDate') },
    ...GROUP_BY_DIMENSIONS.filter(dimension => dimension !== 'user' || allowsUserGroup).map(
      dimension => ({ value: dimension, label: t(usageDimensionLabelKey(dimension)) })
    ),
  ];

  const selectedLabel = (options: readonly { value: string; label: string }[], value: string) =>
    options.find(option => option.value === value)?.label ?? '';

  const openMenu = (): {
    title: string;
    options: readonly MenuSheetOption[];
    onSelect: (index: number) => void;
  } | null => {
    switch (openPicker) {
      case null: {
        return null;
      }
      case 'period': {
        const values = USAGE_PERIOD_OPTIONS.map(option => option.value);
        return {
          title: t('usage.periodPicker'),
          options: periodOptions.map(option => ({
            label: option.label,
            selected: option.value === range,
          })),
          onSelect: index => {
            const value = values[index];
            if (value !== undefined) {
              onRangeChange(value);
            }
          },
        };
      }
      case 'granularity': {
        return {
          title: t('usage.granularityPicker'),
          options: granularityOptions.map(option => ({
            label: t(GRANULARITY_LABEL_KEYS[option]),
            selected: option === granularity,
          })),
          onSelect: index => {
            const value = granularityOptions[index];
            if (value !== undefined) {
              onGranularityChange(value);
            }
          },
        };
      }
      case 'costBasis': {
        const values = COST_SOURCE_OPTIONS.map(option => option.value);
        return {
          title: t('usage.costBasisPicker'),
          options: costSourceOptions.map(option => ({
            label: option.label,
            selected: option.value === costSource,
          })),
          onSelect: index => {
            const value = values[index];
            if (value !== undefined) {
              onCostSourceChange(value);
            }
          },
        };
      }
      case 'metric': {
        const values = METRIC_OPTIONS.map(option => option.value);
        return {
          title: t('usage.metricPicker'),
          options: metricOptions.map(option => ({
            label: option.label,
            selected: option.value === metric,
          })),
          onSelect: index => {
            const value = values[index];
            if (value !== undefined) {
              onMetricChange(value);
            }
          },
        };
      }
      case 'groupBy': {
        return {
          title: t('usage.breakdown.groupBy'),
          options: groupByOptions.map(option => ({
            label: option.label,
            selected: option.value === groupBy,
          })),
          onSelect: index => {
            const value = groupByOptions[index]?.value;
            if (value !== undefined) {
              onGroupByChange(value);
            }
          },
        };
      }
      default: {
        return null;
      }
    }
  };

  const menu = openMenu();
  const closeMenu = () => {
    setOpenPicker(null);
  };

  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        <PickerButton
          label={t('usage.periodPicker')}
          value={selectedLabel(periodOptions, range)}
          onPress={() => {
            setOpenPicker('period');
          }}
        />
        {showUsageControls && (
          <>
            <PickerButton
              label={t('usage.granularityPicker')}
              value={t(GRANULARITY_LABEL_KEYS[granularity])}
              onPress={() => {
                setOpenPicker('granularity');
              }}
            />
            <PickerButton
              label={t('usage.costBasisPicker')}
              value={selectedLabel(costSourceOptions, costSource) || t('usage.costBasis.cost')}
              onPress={() => {
                setOpenPicker('costBasis');
              }}
            />
            <PickerButton
              label={t('usage.metricPicker')}
              value={selectedLabel(metricOptions, metric)}
              onPress={() => {
                setOpenPicker('metric');
              }}
            />
            <PickerButton
              label={t('usage.breakdown.groupBy')}
              value={selectedLabel(groupByOptions, groupBy)}
              onPress={() => {
                setOpenPicker('groupBy');
              }}
            />
          </>
        )}
      </View>
      {menu !== null && (
        <MenuSheet
          visible
          title={menu.title}
          options={menu.options}
          cancelLabel={t('common.cancel')}
          onSelect={index => {
            closeMenu();
            menu.onSelect(index);
          }}
          onClose={closeMenu}
        />
      )}
    </View>
  );
}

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
  const [range, setRange] = useState<UsageRange>(DEFAULT_USAGE_RANGE);
  const [granularity, setGranularity] = useState<UsageGranularity>(() =>
    defaultGranularityForRange(DEFAULT_USAGE_RANGE)
  );
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('none');
  const [view, setView] = useState<UsageView>('usage');
  const [filters, setFilters] = useState<UsageFilters>(EMPTY_USAGE_FILTERS);
  const [filtersScopeKey, setFiltersScopeKey] = useState(() => usageScopeKey(scope));
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  // A user filter or grouping belongs to the org-wide scope that picked it:
  // another org, an org-self view or a personal scope would send server-rejected
  // ids (or the previous org's users), so drop them synchronously on scope change.
  const scopeKey = usageScopeKey(scope);
  const scopeChanged = filtersScopeKey !== scopeKey;
  if (scopeChanged) {
    setFiltersScopeKey(scopeKey);
    setFilters(current => clearUsageUserFilters(current));
    if (groupBy === 'user') {
      setGroupBy('none');
    }
  }
  const allowsUserFilters = dimensionsForScope(scope).includes('user');
  const allowsUserGroup = scopeIncludesUserDimension(scope);
  const activeFilters =
    scopeChanged || !allowsUserFilters ? clearUsageUserFilters(filters) : filters;
  const effectiveGroupBy = groupBy === 'user' && !allowsUserGroup ? 'none' : groupBy;
  const usage = useUsageAnalytics(scope, range, metric, activeFilters, view === 'usage', {
    granularity,
    costSource,
    ...(effectiveGroupBy === 'none' ? {} : { splitBy: effectiveGroupBy }),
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
    setGranularity(defaultGranularityForRange(nextRange));
  };

  const viewOptions = VIEW_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const metricLabel = t(metricLabelKey(metric, costSource));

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
  const trend = usage.trend;
  const userLabels = usage.userLabels;
  const projectLabels = useMemo(() => {
    const values = (usage.projects ?? []).map(entry => entry.key);
    if (effectiveGroupBy === 'project' && trend !== undefined) {
      values.push(...trend.seriesKeys);
    }
    return projectDisplayLabels(values, t('usage.unattributed'));
  }, [usage.projects, effectiveGroupBy, trend, t]);
  const seriesLabelFor = (key: string): string => {
    if (key === OTHER_SERIES_KEY) {
      return t('usage.seriesOther', { count: trend?.otherCount ?? 0 });
    }
    if (effectiveGroupBy === 'user') {
      return userLabels.get(key) ?? key;
    }
    if (effectiveGroupBy === 'project') {
      return projectLabels.get(key) ?? projectDisplayLabel(key, t('usage.unattributed'));
    }
    if (effectiveGroupBy === 'inferenceProvider') {
      return inferenceProviderName(key);
    }
    if (effectiveGroupBy === 'feature' || effectiveGroupBy === 'mode') {
      return humanizeDimension(key, i18n.language);
    }
    return key;
  };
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
        <UsageTrendsControls
          showUsageControls={view === 'usage'}
          range={range}
          onRangeChange={changeRange}
          granularity={granularity}
          onGranularityChange={setGranularity}
          costSource={costSource}
          onCostSourceChange={setCostSource}
          metric={metric}
          onMetricChange={setMetric}
          groupBy={effectiveGroupBy}
          onGroupByChange={setGroupBy}
          allowsUserGroup={allowsUserGroup}
        />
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
              <UsageSummaryTiles summary={summary} showActiveUsers={showActiveUsers} />

              {seriesErrorView !== null ? (
                <QueryError
                  variant={seriesErrorView.variant}
                  onRetry={seriesErrorView.showRetry ? retryAll : undefined}
                  isRetrying={usage.isFetching}
                />
              ) : (
                <UsageBarChart
                  points={usage.points ?? []}
                  trend={trend}
                  metric={metric}
                  granularity={granularity}
                  range={range}
                  seriesLabelFor={seriesLabelFor}
                  accessibilityLabel={t('usage.chartA11yPeriod', {
                    metric: metricLabel,
                    granularity: t(GRANULARITY_LABEL_KEYS[granularity]),
                  })}
                />
              )}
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
