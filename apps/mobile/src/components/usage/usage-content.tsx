/* eslint-disable max-lines -- the usage dashboard owns its totals, chart, breakdown and dimension filters */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Clock, LineChart, Rows3, SlidersHorizontal, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatCalendarDate, formatNumber } from '@/lib/format';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
  type UsageScope,
  type UsageSplitBy,
  useUsageAnalytics,
} from '@/lib/hooks/use-usage-analytics';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import {
  DEFAULT_USAGE_RANGE,
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  USAGE_RANGE_OPTIONS,
  type UsageRange,
  type UsageWindow,
} from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import { ComputeChargesSection } from './compute-charges-section';
import { UsageBarChart } from './usage-bar-chart';
import { UsageBreakdownList } from './usage-breakdown-list';
import { selectUsageErrorView } from './usage-error-view';
import { UsageFilterSheet } from './usage-filter-sheet';
import {
  type ActiveUsageFilter,
  addUsageFilter,
  buildUsageUserLabelMap,
  clearUsageFilters,
  clearUsageUserFilters,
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
import {
  formatUsageCost,
  formatUsageCostPrecise,
  humanizeDimension,
  USAGE_METRIC_OPTIONS,
  usageMetricLabelKey,
} from './usage-format';
import {
  buildUsageTrendSeries,
  OTHER_KEY,
  type UsageTimeseries,
  type UsageTrendDatum,
  type UsageTrendSeries,
} from './usage-trend';

const VIEW_OPTIONS = [
  { value: 'usage', labelKey: 'usage.title' },
  { value: 'compute', labelKey: 'usage.compute.title' },
] as const;

type UsageView = (typeof VIEW_OPTIONS)[number]['value'];

type UsageTrendPicker = 'period' | 'metric' | 'groupBy';

type UsageTrendPickerChoice = {
  value: string;
  label: string;
  selected: boolean;
  select: () => void;
};

/**
 * The Sheet-backed picker used by the usage trend controls. Kept separate so
 * a fixture can present the same surface outside a scroll container.
 */
export function UsageTrendPickerSheet({
  visible,
  picker,
  choices,
  hasOpened,
  onClose,
  onDismiss,
}: Readonly<{
  visible: boolean;
  picker: UsageTrendPicker;
  choices: readonly UsageTrendPickerChoice[];
  hasOpened: boolean;
  onClose: () => void;
  onDismiss: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <Sheet visible={visible} onClose={onClose} onDismiss={onDismiss} dismissGestures={false}>
      {hasOpened ? (
        <>
          <SheetHeader
            title={t(PICKER_TITLE_KEYS[picker])}
            onDone={onClose}
            variant="close"
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
            <RowGroup>
              {choices.map(option => (
                <ChoiceRow
                  key={option.value}
                  label={option.label}
                  selected={option.selected}
                  testID={`usage-${PICKER_TEST_IDS[picker]}-option-${option.value}`}
                  onPress={() => {
                    option.select();
                    onClose();
                  }}
                />
              ))}
            </RowGroup>
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.trend.granularity.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

const COST_SOURCE_LABEL_KEYS = {
  cost: 'usage.costSource.cost',
  market: 'usage.costSource.market',
} as const satisfies Record<UsageCostSource, string>;

const SPLIT_DIMENSIONS: readonly UsageSplitBy[] = [
  'none',
  'feature',
  'model',
  'mode',
  'inferenceProvider',
  'project',
  'user',
];

const PICKER_TITLE_KEYS = {
  period: 'usage.rangePicker',
  metric: 'usage.metricPicker',
  groupBy: 'usage.breakdown.groupBy',
} as const satisfies Record<UsageTrendPicker, string>;

const PICKER_TEST_IDS = {
  period: 'period',
  metric: 'metric',
  groupBy: 'group',
} as const satisfies Record<UsageTrendPicker, string>;

const FALLBACK_WINDOW = {
  startDate: '1970-01-01T00:00:00.000Z',
  endDate: '1970-01-01T00:00:00.000Z',
};

const EMPTY_TREND: UsageTrendSeries = { chartData: [], seriesKeys: [], otherCount: 0 };

type UsageTrendFallbackSource = {
  trend?: UsageTrendSeries | undefined;
  timeseries?: UsageTimeseries | undefined;
  points?: readonly UsageTrendDatum[] | undefined;
  window?: UsageWindow | undefined;
  coverage?: UsageWindow | null | undefined;
};

function resolveUsageTrend(
  source: UsageTrendFallbackSource,
  metric: UsageMetric
): UsageTrendSeries {
  if (source.trend !== undefined) {
    return source.trend;
  }
  if (source.timeseries !== undefined) {
    return buildUsageTrendSeries(
      source.timeseries,
      metric,
      source.window ?? FALLBACK_WINDOW,
      source.coverage
    );
  }
  if (source.points !== undefined) {
    return {
      chartData: source.points,
      seriesKeys: source.points.length > 0 ? ['value'] : [],
      otherCount: 0,
    };
  }
  return EMPTY_TREND;
}

function splitDimensionsForScope(scope: UsageScope): readonly UsageSplitBy[] {
  if (scope.kind === 'organization' && scope.orgWide) {
    return SPLIT_DIMENSIONS;
  }
  return SPLIT_DIMENSIONS.filter(dimension => dimension !== 'user');
}

function splitByLabelKey(splitBy: UsageSplitBy): string {
  return splitBy === 'none' ? 'usage.breakdown.columnDate' : usageDimensionLabelKey(splitBy);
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
 * The trend controls and their Sheet-backed pickers. Period, metric and
 * grouping are choice lists because their labels are long enough to wrap at
 * large font scales; cost basis and granularity are compact segmented choices.
 */
export function UsageTrendControls({
  scope,
  range,
  granularity,
  costSource,
  metric,
  splitBy,
  showTrendControls = true,
  onRangeChange,
  onGranularityChange,
  onCostSourceChange,
  onMetricChange,
  onSplitByChange,
}: Readonly<{
  scope: UsageScope;
  range: UsageRange;
  granularity: UsageGranularity;
  costSource: UsageCostSource;
  metric: UsageMetric;
  splitBy: UsageSplitBy;
  showTrendControls?: boolean;
  onRangeChange: (range: UsageRange) => void;
  onGranularityChange: (granularity: UsageGranularity) => void;
  onCostSourceChange: (costSource: UsageCostSource) => void;
  onMetricChange: (metric: UsageMetric) => void;
  onSplitByChange: (splitBy: UsageSplitBy) => void;
}>) {
  const { t } = useTranslation();
  const [picker, setPicker] = useState<UsageTrendPicker | null>(null);
  const [lastPicker, setLastPicker] = useState<UsageTrendPicker>('period');
  const [hasOpened, setHasOpened] = useState(false);

  const rangeOptions: { value: UsageRange; label: string }[] = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const metricOptions: { value: UsageMetric; label: string }[] = USAGE_METRIC_OPTIONS.map(
    option => ({
      value: option.value,
      label: t(usageMetricLabelKey(option.value, costSource)),
    })
  );
  const splitOptions: { value: UsageSplitBy; label: string }[] = splitDimensionsForScope(scope).map(
    value => ({
      value,
      label: t(splitByLabelKey(value)),
    })
  );
  const costSourceOptions: { value: UsageCostSource; label: string }[] = (
    ['cost', 'market'] as const
  ).map(value => ({
    value,
    label: t(COST_SOURCE_LABEL_KEYS[value]),
  }));
  const granularityOptions: { value: UsageGranularity; label: string }[] =
    granularityOptionsForPeriod(range).map(value => ({
      value,
      label: t(GRANULARITY_LABEL_KEYS[value]),
    }));

  const rangeLabel = rangeOptions.find(option => option.value === range)?.label ?? '';
  const metricLabel = metricOptions.find(option => option.value === metric)?.label ?? '';
  const splitByLabel = splitOptions.find(option => option.value === splitBy)?.label ?? '';

  const openPicker = (next: UsageTrendPicker) => {
    setLastPicker(next);
    setHasOpened(true);
    setPicker(next);
  };
  const closePicker = () => {
    setPicker(null);
  };
  const activePicker = picker ?? lastPicker;

  let choices: readonly UsageTrendPickerChoice[] = [];
  if (activePicker === 'period') {
    choices = rangeOptions.map(option => ({
      value: option.value,
      label: option.label,
      selected: option.value === range,
      select: () => {
        onRangeChange(option.value);
      },
    }));
  } else if (activePicker === 'metric') {
    choices = metricOptions.map(option => ({
      value: option.value,
      label: option.label,
      selected: option.value === metric,
      select: () => {
        onMetricChange(option.value);
      },
    }));
  } else {
    choices = splitOptions.map(option => ({
      value: option.value,
      label: option.label,
      selected: option.value === splitBy,
      select: () => {
        onSplitByChange(option.value);
      },
    }));
  }

  return (
    <View className="gap-2">
      <RowGroup>
        <ConfigureRow
          icon={Clock}
          title={t('usage.rangePicker')}
          subtitle={rangeLabel}
          testID="usage-period-picker"
          onPress={() => {
            openPicker('period');
          }}
        />
        {showTrendControls && (
          <>
            <ConfigureRow
              icon={LineChart}
              title={t('usage.metricPicker')}
              subtitle={metricLabel}
              testID="usage-metric-picker"
              onPress={() => {
                openPicker('metric');
              }}
            />
            <ConfigureRow
              icon={SlidersHorizontal}
              title={t('usage.breakdown.groupBy')}
              subtitle={splitByLabel}
              testID="usage-group-picker"
              onPress={() => {
                openPicker('groupBy');
              }}
            />
          </>
        )}
      </RowGroup>
      {showTrendControls && (
        <View className="gap-2">
          <SegmentedControl
            options={costSourceOptions}
            value={costSource}
            onChange={onCostSourceChange}
            accessibilityLabel={t('usage.costSourcePicker')}
          />
          <SegmentedControl
            options={granularityOptions}
            value={granularity}
            onChange={onGranularityChange}
            accessibilityLabel={t('usage.granularityPicker')}
          />
        </View>
      )}
      <UsageTrendPickerSheet
        visible={picker !== null}
        picker={activePicker}
        choices={choices}
        hasOpened={hasOpened}
        onClose={closePicker}
        onDismiss={() => {
          setHasOpened(false);
        }}
      />
    </View>
  );
}

type UsageTrendChartViewProps = Readonly<{
  trend: UsageTrendSeries;
  metric: UsageMetric;
  granularity: UsageGranularity;
  period: UsageRange;
  splitBy: UsageSplitBy;
  userLabels?: ReadonlyMap<string, string>;
  error?: unknown;
  loading?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  accessibilityLabel: string;
}>;

/**
 * The trend chart's four states and grouped/single-series adapter. Shared by
 * the connected usage screen and its design-gate fixture.
 */
export function UsageTrendChartView({
  trend,
  metric,
  granularity,
  period,
  splitBy,
  userLabels,
  error,
  loading = false,
  isRetrying = false,
  onRetry,
  accessibilityLabel,
}: UsageTrendChartViewProps) {
  const { t, i18n } = useTranslation();
  const errorView = error === null || error === undefined ? null : selectUsageErrorView(error);

  const seriesLabelFor = (key: string): string => {
    if (key === OTHER_KEY) {
      return t('usage.trend.otherSeries', { total: trend.otherCount });
    }
    if (splitBy === 'feature' || splitBy === 'mode') {
      return humanizeDimension(key, i18n.language);
    }
    if (splitBy === 'inferenceProvider') {
      return inferenceProviderName(key);
    }
    if (splitBy === 'user') {
      return userLabels?.get(key) ?? key;
    }
    return key || '—';
  };

  if (loading) {
    return (
      <Card>
        <Skeleton className="h-32 w-full rounded-lg" />
      </Card>
    );
  }
  if (errorView !== null) {
    return (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
      />
    );
  }
  if (trend.chartData.length === 0) {
    return <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" />;
  }

  const grouped =
    splitBy !== 'none' ||
    trend.seriesKeys.length > 1 ||
    trend.seriesKeys.some(key => key !== 'value');
  const seriesLabel = seriesLabelFor;
  if (!grouped) {
    const points = trend.chartData.map(row => ({
      datetime: row.datetime,
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- trend rows carry a string datetime beside numeric bucket values
      value: typeof row.value === 'number' ? row.value : 0,
    }));
    return (
      <UsageBarChart
        points={points}
        metric={metric}
        granularity={granularity}
        period={period}
        accessibilityLabel={accessibilityLabel}
      />
    );
  }
  const datetimes = trend.chartData.map(row => row.datetime);
  const series = trend.seriesKeys.map(key => ({
    key,
    label: seriesLabel(key),
    values: trend.chartData.map(row => {
      const value = row[key];
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- trend rows carry a string datetime beside numeric bucket values
      return typeof value === 'number' ? value : null;
    }),
  }));
  return (
    <UsageBarChart
      series={series}
      datetimes={datetimes}
      metric={metric}
      granularity={granularity}
      period={period}
      seriesLabelFor={seriesLabel}
      otherCount={trend.otherCount}
      accessibilityLabel={accessibilityLabel}
    />
  );
}

function UsageTrendChartWithUserLabels(
  props: UsageTrendChartViewProps & { organizationId: string }
) {
  const { organizationId, ...chartProps } = props;
  const orgWithMembers = useOrgWithMembers(organizationId);
  const userLabels = useMemo(
    () => buildUsageUserLabelMap(orgWithMembers.data?.members),
    [orgWithMembers.data]
  );
  return <UsageTrendChartView {...chartProps} userLabels={userLabels} />;
}

/**
 * The usage screen's body for one scope. Totals, a trend chart with web-parity
 * controls, and the cost leaders per model and per feature.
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
  const [costSource, setCostSource] = useState<UsageCostSource>('cost');
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [splitBy, setSplitBy] = useState<UsageSplitBy>('none');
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
    setSplitBy(current => (current === 'user' ? 'none' : current));
  }
  const orgWide = scope.kind === 'organization' && scope.orgWide;
  const activeFilters = scopeChanged || !orgWide ? clearUsageUserFilters(filters) : filters;
  let activeSplitBy: UsageSplitBy = splitBy;
  if ((scopeChanged || !orgWide) && activeSplitBy === 'user') {
    activeSplitBy = 'none';
  }
  const usage = useUsageAnalytics(
    scope,
    range,
    metric,
    activeFilters,
    view === 'usage',
    granularity,
    costSource,
    activeSplitBy
  );
  const changeRange = (nextRange: UsageRange) => {
    setRange(nextRange);
    setGranularity(defaultGranularityForPeriod(nextRange));
  };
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
  const metricLabel = t(usageMetricLabelKey(metric, costSource));

  const trend = resolveUsageTrend(usage, metric);

  const summary = usage.summary;
  const empty = summary?.requestCount === 0;
  // No totals at all: the screen has nothing to show but the failure.
  const failed = usage.summaryError != null && summary === undefined;
  const loading = summary === undefined && !failed;
  // Totals loaded, but a refresh of them failed: keep the numbers and flag them
  // instead of presenting stale data as current.
  const staleTotals = usage.summaryError != null && summary !== undefined;
  const summaryErrorView = failed || staleTotals ? selectUsageErrorView(usage.summaryError) : null;
  const breakdownErrorView =
    usage.breakdownError == null ? null : selectUsageErrorView(usage.breakdownError);
  const showHistoryNotice = usage.historyPartial && !loading && !failed;
  const retryAll = () => {
    usage.refetch();
  };
  const chartProps: UsageTrendChartViewProps = {
    trend,
    metric,
    granularity,
    period: range,
    splitBy: activeSplitBy,
    error: usage.seriesError,
    loading: usage.isTrendLoading,
    isRetrying: usage.isFetching,
    onRetry: retryAll,
    accessibilityLabel: t('usage.chartA11y', { metric: metricLabel }),
  };
  const userLabelsOrgId =
    activeSplitBy === 'user' && scope.kind === 'organization' && scope.orgWide
      ? scope.organizationId
      : null;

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
        <UsageTrendControls
          scope={scope}
          range={range}
          granularity={granularity}
          costSource={costSource}
          metric={metric}
          splitBy={activeSplitBy}
          showTrendControls={view === 'usage'}
          onRangeChange={changeRange}
          onGranularityChange={setGranularity}
          onCostSourceChange={setCostSource}
          onMetricChange={setMetric}
          onSplitByChange={setSplitBy}
        />
        {scope.kind === 'organization' && !scope.orgWide && (
          <Text variant="caption">{t('usage.orgSelfNotice')}</Text>
        )}
        {view === 'usage' && showHistoryNotice && (
          <Text variant="caption">
            {usage.coverageStart == null
              ? t('usage.historyNotBuiltNotice')
              : t('usage.historyPartialNotice', {
                  date: formatCalendarDate(usage.coverageStart.slice(0, 10), i18n.language),
                })}
          </Text>
        )}
      </View>

      {view === 'compute' ? (
        <ComputeChargesSection scope={scope} range={range} />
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
                    label={
                      costSource === 'market'
                        ? t('usage.trend.metrics.marketCost')
                        : t('common.cost')
                    }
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
                    label={
                      costSource === 'market'
                        ? t('usage.trend.metrics.marketCostPerRequest')
                        : t('usage.avgCostPerRequest')
                    }
                    value={isolateLtrBidiText(
                      formatUsageCostPrecise(summary.costPerRequest, i18n.language)
                    )}
                  />
                </View>
              </View>

              <View className="gap-3">
                {userLabelsOrgId === null ? (
                  <UsageTrendChartView {...chartProps} />
                ) : (
                  <UsageTrendChartWithUserLabels {...chartProps} organizationId={userLabelsOrgId} />
                )}
              </View>

              {breakdownErrorView !== null ? (
                <QueryError
                  variant={breakdownErrorView.variant}
                  onRetry={breakdownErrorView.showRetry ? retryAll : undefined}
                  isRetrying={usage.isFetching}
                />
              ) : (
                <>
                  <UsageBreakdownList title={t('usage.topModels')} entries={usage.models ?? []} />
                  <UsageBreakdownList
                    title={t('usage.topFeatures')}
                    entries={usage.features ?? []}
                    humanize
                  />
                </>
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
