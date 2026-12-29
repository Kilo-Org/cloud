/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useColorScheme, View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { LineChart, RotateCcw, Rows3, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatCalendarDate, formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  type UsageMetric,
  type UsageScope,
  useUsageAnalytics,
} from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForRange,
  type UsageGranularity,
  type UsageRange,
} from '@/lib/hooks/usage-window';
import { isolateLtrBidiText } from '@/lib/bidi';

import { ComputeChargesSection } from './compute-charges-section';
import { UsageBarChart } from './usage-bar-chart';
import { UsageBreakdownList } from './usage-breakdown-list';
import { selectUsageErrorView } from './usage-error-view';
import { UsageFilterSheet } from './usage-filter-sheet';
import { UsageGranularityPicker, UsagePeriodPicker } from './usage-period-picker';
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
import { formatUsageCost, formatUsageCostPrecise } from './usage-format';
import { projectDisplayLabel, projectDisplayLabels } from './usage-project-labels';
import { scopeIncludesUserDimension } from './usage-scope';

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

const CHART_A11Y_KEYS = {
  hour: 'usage.chartA11yHour',
  day: 'usage.chartA11y',
  week: 'usage.chartA11yWeek',
  month: 'usage.chartA11yMonth',
} satisfies Record<UsageGranularity, string>;

/**
 * Retry keeps the light scheme's brand olive and takes dark's lifted
 * `--selection` olive, matching the selected period chip instead of the bright
 * dark `--primary` fill. The label and busy mark follow the same ink pair.
 */
function UsageRetryAction({
  onPress,
  loading = false,
}: Readonly<{
  onPress: () => void;
  loading?: boolean;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const dark = useColorScheme() === 'dark';
  const busy = loading;
  const ink = dark ? colors.selectionForeground : colors.primaryForeground;
  return (
    <Button
      size="sm"
      className={`${STATE_ACTION_CLASS} bg-primary dark:bg-selection`}
      disabled={busy}
      accessibilityLabel={t('common.retry')}
      accessibilityState={{ busy }}
      onPress={() => {
        if (!busy) {
          onPress();
        }
      }}
    >
      {busy ? (
        <ActivityIndicator size={16} color={ink} accessible={false} />
      ) : (
        <RotateCcw size={16} color={ink} />
      )}
      <Text className="text-primary-foreground dark:text-selection-foreground">
        {t('common.retry')}
      </Text>
    </Button>
  );
}

/**
 * One tile of the totals grid: a value, its caption directly under it, then the
 * optional detail below the caption, each pair one small gap apart.
 *
 * The content is top-aligned, so every tile of a row starts its value at the
 * same padding as the row above, and spare height falls below the content
 * instead of pushing the value and caption down.
 *
 * The detail holds a two-line floor, never a cap, so a detail that needs more
 * lines still grows the tile, and every locale whose detail fits two lines
 * loads at one height that its loading skeleton matches. A one-line detail
 * starts at the top of that floor, so the caption keeps the same small gap
 * whether the detail is short or long, and its spare line falls below.
 *
 * A larger font scale grows the tile with its text.
 *
 * The tile is one accessibility element: its three lines paint as separate
 * `Text` nodes, and left on their own iOS reads the grid by position — both
 * values, then both captions, then the tokens tile's detail after the average
 * cost caption, which separates the detail from the tile it describes. So the
 * card names itself caption, value, then detail, and each painted line leaves
 * the tree (Android maps `accessible={false}` onto focusability alone, hence
 * `HIDDEN_LABEL_PROPS`).
 */
function StatTile({
  label,
  value,
  subtext,
}: Readonly<{
  label: string;
  value: string;
  subtext?: string;
}>) {
  return (
    <Card
      className="flex-1"
      accessible
      accessibilityRole="text"
      accessibilityLabel={joinAccessibleName([label, value, subtext])}
    >
      <Text variant="figure" {...HIDDEN_LABEL_PROPS}>
        {value}
      </Text>
      <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
        {label}
      </Text>
      {subtext !== undefined && (
        // Two caption lines' floor (28pt on the spacing scale): a one-line
        // detail keeps the caption's gap, and a detail that needs more lines
        // grows the tile instead of clipping the tokens breakdown.
        <View className="min-h-8">
          <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
            {subtext}
          </Text>
        </View>
      )}
    </Card>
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
    defaultGranularityForRange(DEFAULT_USAGE_RANGE)
  );
  const [metric, setMetric] = useState<UsageMetric>('cost');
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
    granularity
  );
  const hasFilters = hasActiveUsageFilters(activeFilters);
  const handleRangeChange = (next: UsageRange) => {
    setRange(next);
    setGranularity(defaultGranularityForRange(next));
  };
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
  const metricOptions = METRIC_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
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
        <UsagePeriodPicker range={range} onChange={handleRangeChange} />
        {view === 'usage' && (
          <UsageGranularityPicker
            range={range}
            granularity={granularity}
            onChange={setGranularity}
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
              placement="top"
              action={
                summaryErrorView.showRetry ? (
                  <UsageRetryAction onPress={retryAll} loading={usage.isFetching} />
                ) : undefined
              }
            />
          )}

          {loading && (
            // The four tiles and the chart at their loaded size: a tile is a
            // `Card` stack of a figure line, the tokens tile's caption and the
            // label line, so the skeleton prints the same bars in the same order.
            <View className="gap-6">
              <View className="gap-3">
                <View className="flex-row gap-3">
                  <Card className="flex-1">
                    <Skeleton className="h-6 w-16" />
                    <Skeleton className="h-3 w-20" />
                  </Card>
                  <Card className="flex-1">
                    <Skeleton className="h-6 w-16" />
                    <Skeleton className="h-3 w-20" />
                  </Card>
                </View>
                <View className="flex-row gap-3">
                  <Card className="flex-1">
                    <Skeleton className="h-6 w-16" />
                    <Skeleton className="h-3 w-20" />
                    <View className="min-h-8">
                      <Skeleton className="h-3 w-20" />
                    </View>
                  </Card>
                  <Card className="flex-1">
                    <Skeleton className="h-6 w-16" />
                    <Skeleton className="h-3 w-20" />
                  </Card>
                </View>
              </View>
              <Card>
                <Skeleton className="h-32 w-full rounded-lg" />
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
              <View className="gap-3">
                <View className="flex-row gap-3">
                  <StatTile
                    label={t('common.cost')}
                    value={isolateLtrBidiText(
                      formatUsageCost(summary.costMicrodollars, i18n.language)
                    )}
                  />
                  <StatTile
                    label={t('organization.usageStats.requests')}
                    value={formatNumber(summary.requestCount, i18n.language)}
                  />
                </View>
                <View className="flex-row gap-3">
                  <StatTile
                    label={t('codeReviewer.reviewDetail.tokens')}
                    value={formatNumber(summary.totalTokens, i18n.language, {
                      notation: 'compact',
                      maximumFractionDigits: 1,
                    })}
                    subtext={t('codeReviewer.reviewDetail.tokensInOut', {
                      input: formatNumber(summary.inputTokens, i18n.language, {
                        notation: 'compact',
                        maximumFractionDigits: 1,
                      }),
                      output: formatNumber(summary.outputTokens, i18n.language, {
                        notation: 'compact',
                        maximumFractionDigits: 1,
                      }),
                    })}
                  />
                  <StatTile
                    label={t('usage.avgCostPerRequest')}
                    value={isolateLtrBidiText(
                      formatUsageCostPrecise(summary.costPerRequest, i18n.language)
                    )}
                  />
                </View>
              </View>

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
                    action={
                      seriesErrorView.showRetry ? (
                        <UsageRetryAction onPress={retryAll} loading={usage.isFetching} />
                      ) : undefined
                    }
                  />
                ) : (
                  <UsageBarChart
                    points={usage.points ?? []}
                    accessibilityLabel={t(CHART_A11Y_KEYS[granularity], { metric: metricLabel })}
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
        onClose={() => {
          setFilterSheetOpen(false);
        }}
        onAddFilter={addFilter}
      />
    </View>
  );
}
