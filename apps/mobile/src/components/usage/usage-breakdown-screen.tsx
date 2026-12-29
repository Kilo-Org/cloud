/* eslint-disable max-lines -- the connected scope wrapper, presentational table and organization boundary share one screen contract */
import { FlashList } from '@shopify/flash-list';
import { type Href } from 'expo-router';
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, Platform, ScrollView, View, type ViewStyle } from 'react-native';
import { toast } from 'sonner-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { IconButton } from '@/components/ui/icon-button';
import { ChevronDown, ChevronUp, Clock, Download, Rows3 } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeader } from '@/components/ui/section-header';
import { Text } from '@/components/ui/text';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { formatCalendarDate, formatNumber } from '@/lib/format';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useOrgDeepLinkSelection } from '@/lib/hooks/use-org-deep-link-selection';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import {
  type UsageScope,
  type UsageTableRow,
  useUsageTable,
} from '@/lib/hooks/use-usage-analytics';
import { USAGE_RANGE_OPTIONS, type UsageRange } from '@/lib/hooks/usage-window';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  useDetailScreenBottomPadding,
  useSideInsetMarginStyle,
  useSideInsetStyle,
} from '@/lib/screen-insets';
import { getShareFailureKind } from '@/lib/share-remote-file';
import { type SurfaceFailure } from '@/lib/surface-feedback';

import { exportUsageTableCsv } from './usage-csv-export';
import { selectUsageErrorView } from './usage-error-view';
import { UsageActiveFilters } from './usage-filters-bar';
import { formatUsageCost } from './usage-format';
import { UsageOptionPicker } from './usage-option-picker';
import {
  type ActiveUsageFilter,
  activeUsageFilters,
  buildUsageUserLabelMap,
  clearUsageFilters,
  clearUsageUserFilters,
  dimensionsForScope,
  removeUsageFilter,
  usageDimensionLabelKey,
  type UsageFilters,
  usageScopeKey,
} from './usage-filters';
import {
  orgUsageScopeForSelection,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  personalUsageScopeForSelection,
  singleOrgIdForUserLabels,
  type UsageScopeOrganization,
} from './usage-scope';
import {
  DEFAULT_USAGE_TABLE_SORT,
  formatUsageTableDimensionValue,
  normalizeUsageTableSort,
  sortUsageTableRows,
  type UsageBreakdownDimension,
  type UsageBreakdownParams,
  type UsageTableSort,
  type UsageTableSortKey,
} from './usage-table';

const DATETIME_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.breakdown.columnDate',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const;

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;

const listStyle = { flex: 1 } satisfies ViewStyle;

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const PERSONAL_ALL_USAGE_SCOPE: UsageScope = { kind: 'personal', includeOrgs: true };
const EMPTY_ORGANIZATION_CHILDREN: readonly UsageScopeOrganization[] = [];

/**
 * One horizontal row of chips. The row bleeds past the body's gutter and paints
 * that gutter inside its content so the first chip starts on the gutter and
 * the last can reach the screen edge; it never wraps to a second line, which on
 * a compact phone would push the table body and its error state off-screen.
 * iOS anchors a horizontal scroller's content to the physical left edge, so in
 * RTL the row moves itself to the interface's start edge once it has measured.
 */
function ChipScroller({
  children,
  accessibilityRole,
  accessibilityLabel,
}: Readonly<{
  children: ReactNode;
  accessibilityRole?: 'tablist';
  accessibilityLabel?: string;
}>) {
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const rowWidth = useRef(0);
  const contentWidth = useRef(0);
  const alignToStartEdge = useCallback(() => {
    if (Platform.OS !== 'ios' || !I18nManager.isRTL) {
      return;
    }
    const offset = contentWidth.current - rowWidth.current;
    if (offset > 0) {
      scroller.current?.scrollTo({ x: offset, animated: false });
    }
  }, []);
  return (
    <ScrollView
      ref={scroller}
      horizontal
      showsHorizontalScrollIndicator={false}
      className="-mx-4 grow-0"
      contentContainerClassName="items-center gap-2 px-4"
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      onLayout={event => {
        rowWidth.current = event.nativeEvent.layout.width;
        alignToStartEdge();
      }}
      onContentSizeChange={width => {
        contentWidth.current = width;
        alignToStartEdge();
      }}
    >
      {children}
    </ScrollView>
  );
}

type UsageBreakdownRowProps = Readonly<{
  row: UsageTableRow;
  dimension: UsageBreakdownDimension;
  locale: string;
  userLabels: ReadonlyMap<string, string>;
}>;

function UsageBreakdownRow({ row, dimension, locale, userLabels }: UsageBreakdownRowProps) {
  const { t } = useTranslation();
  const date = formatCalendarDate(row.datetime.slice(0, 10), locale);
  const summary = t('usage.breakdown.rowSummary', {
    requests: formatNumber(row.requestCount, locale),
    tokens: t('codeReviewer.reviewDetail.tokensInOut', {
      input: formatNumber(row.inputTokens, locale),
      output: formatNumber(row.outputTokens, locale),
    }),
  });
  const dimensionLabel =
    dimension === 'none'
      ? null
      : formatUsageTableDimensionValue(dimension, row.dimensions[dimension] ?? '', {
          locale,
          userLabels,
        });
  const title = dimensionLabel === null ? date : dimensionLabel || '\u2014';
  const subtitle = dimensionLabel === null ? { text: summary } : { text: date };
  const secondSubtitle = dimensionLabel === null ? undefined : { text: summary };
  return (
    <RowFrame
      title={title}
      subtitle={subtitle}
      secondSubtitle={secondSubtitle}
      trailing={{
        kind: 'value',
        text: formatUsageCost(row.costMicrodollars, locale),
        face: 'numeric',
      }}
    />
  );
}

type UsageBreakdownViewProps = Readonly<{
  scope: UsageScope;
  title: string;
  backFallback?: Href;
  range: UsageRange;
  onRangeChange: (range: UsageRange) => void;
  dimension: UsageBreakdownDimension;
  onDimensionChange: (dimension: UsageBreakdownDimension) => void;
  rows: readonly UsageTableRow[] | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  onExport: () => void;
  exportPending?: boolean;
  userLabels?: ReadonlyMap<string, string>;
  filters?: UsageFilters;
  onRemoveFilter?: (filter: ActiveUsageFilter) => void;
  onClearFilters?: () => void;
  historyPartial?: boolean;
  coverageStart?: string | null;
  truncated?: boolean;
}>;

/**
 * The Detailed Breakdown table for one usage scope. Totals, range, grouping and
 * column sorting are the screen's own state; the connected wrapper owns the
 * query and CSV sharing, so the fixture renders each fixed state directly.
 */
export function UsageBreakdownView({
  scope,
  title,
  backFallback,
  range,
  onRangeChange,
  dimension,
  onDimensionChange,
  rows,
  error,
  isFetching,
  onRetry,
  onExport,
  exportPending = false,
  userLabels,
  filters,
  onRemoveFilter,
  onClearFilters,
  historyPartial = false,
  coverageStart = null,
  truncated = false,
}: UsageBreakdownViewProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const paddingBottom = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const sideInsetStyle = useSideInsetStyle();
  const availableDimensions = dimensionsForScope(scope);
  const activeDimension =
    dimension === 'none' || availableDimensions.includes(dimension) ? dimension : 'none';
  const [sort, setSort] = useState<UsageTableSort>(DEFAULT_USAGE_TABLE_SORT);

  useEffect(() => {
    if (activeDimension === 'none') {
      setSort(current => normalizeUsageTableSort(current, 'none'));
    }
  }, [activeDimension]);

  const effectiveSort = normalizeUsageTableSort(sort, activeDimension);
  const sortedRows = useMemo(
    () =>
      rows === undefined
        ? []
        : sortUsageTableRows(rows, effectiveSort, activeDimension, {
            locale: i18n.language,
            userLabels: userLabels ?? EMPTY_LABELS,
          }),
    [rows, effectiveSort, activeDimension, i18n.language, userLabels]
  );
  const activeFilters = useMemo(
    () => (filters === undefined ? [] : activeUsageFilters(filters)),
    [filters]
  );

  const rangeOptions = USAGE_RANGE_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const columns: { key: UsageTableSortKey; label: string }[] = [
    { key: 'datetime', label: t('usage.breakdown.columnDate') },
    ...(activeDimension === 'none'
      ? []
      : [{ key: 'dimension' as const, label: t(usageDimensionLabelKey(activeDimension)) }]),
    { key: 'cost', label: t('common.cost') },
    { key: 'requests', label: t('organization.usageStats.requests') },
    { key: 'inputTokens', label: t('organization.usageStats.inputTokens') },
    { key: 'outputTokens', label: t('organization.usageStats.outputTokens') },
  ];

  const errorView = error === null || error === undefined ? null : selectUsageErrorView(error);
  const exportDisabled =
    exportPending || errorView !== null || rows === undefined || rows.length === 0;
  const showHistoryNotice = historyPartial && errorView === null && rows !== undefined;
  const showTruncatedNotice = truncated && errorView === null && rows !== undefined;

  const handleDimensionChange = (next: UsageBreakdownDimension) => {
    onDimensionChange(next);
    if (next === 'none') {
      setSort(current => normalizeUsageTableSort(current, 'none'));
    }
  };
  const handleSort = (key: UsageTableSortKey) => {
    setSort(current =>
      current.key === key
        ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: key === 'datetime' ? 'desc' : 'asc' }
    );
  };

  let body: ReactNode = null;
  if (errorView !== null) {
    body = (
      <DetailScreenScrollView className="flex-1" showsVerticalScrollIndicator={false}>
        <QueryError
          variant={errorView.variant}
          onRetry={errorView.showRetry ? onRetry : undefined}
          isRetrying={isFetching}
          placement="top"
          inset="gutter"
          compact
        />
      </DetailScreenScrollView>
    );
  } else if (rows === undefined) {
    body = (
      <View className="flex-1" style={sideInsetStyle}>
        <View className="px-4">
          <View className="overflow-hidden rounded-xl">
            {SKELETON_ROWS.map((row, index) => (
              <RowGroupItem
                key={row}
                position={rowGroupPosition({
                  first: index === 0,
                  last: index === SKELETON_ROWS.length - 1,
                })}
              >
                <RowSkeleton subtitle rowFrame lines={activeDimension === 'none' ? 2 : 3} />
              </RowGroupItem>
            ))}
          </View>
        </View>
      </View>
    );
  } else if (sortedRows.length === 0) {
    body = (
      <View className="flex-1" style={sideInsetStyle}>
        <EmptyState
          icon={Rows3}
          title={t('usage.breakdown.emptyTitle')}
          placement="top"
          inset="gutter"
        />
      </View>
    );
  } else {
    body = (
      <FlashList
        style={[listStyle, sideInsetMarginStyle]}
        data={sortedRows}
        keyExtractor={(row, index) => `${row.datetime}-${index}`}
        getItemType={() => 'usageTableRow'}
        renderItem={({ item, index }) => (
          <View className="px-4">
            <RowGroupItem
              position={rowGroupPosition({
                first: index === 0,
                last: index === sortedRows.length - 1,
              })}
            >
              <UsageBreakdownRow
                row={item}
                dimension={activeDimension}
                locale={i18n.language}
                userLabels={userLabels ?? EMPTY_LABELS}
              />
            </RowGroupItem>
          </View>
        )}
        ListFooterComponent={<View style={{ height: paddingBottom }} pointerEvents="none" />}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        backFallback={backFallback}
        headerRight={
          <IconButton
            accessibilityLabel={t('usage.breakdown.exportA11y')}
            accessibilityState={{ disabled: exportDisabled, busy: exportPending }}
            disabled={exportDisabled}
            onPress={onExport}
            testID="usage-breakdown-export"
          >
            <Download size={20} color={colors.mutedForeground} />
          </IconButton>
        }
      />
      <View style={sideInsetStyle}>
        <View className="gap-2 px-4 pt-3 pb-2">
          <View className="gap-2">
            <UsageOptionPicker
              icon={Clock}
              title={t('usage.periodPicker')}
              value={range}
              options={rangeOptions}
              onChange={onRangeChange}
              testID="usage-breakdown-range-picker"
            />
            {scope.kind === 'organization' && !scope.orgWide && (
              <Text variant="caption">{t('usage.orgSelfNotice')}</Text>
            )}
            {showHistoryNotice && (
              <Text variant="caption">
                {coverageStart === null
                  ? t('usage.historyNotBuiltNotice')
                  : t('usage.historyPartialNotice', {
                      date: formatCalendarDate(coverageStart.slice(0, 10), i18n.language),
                    })}
              </Text>
            )}
            {showTruncatedNotice && <Text variant="caption">{t('common.truncated')}</Text>}
          </View>
          {activeFilters.length > 0 &&
            onRemoveFilter !== undefined &&
            onClearFilters !== undefined && (
              <UsageActiveFilters
                active={activeFilters}
                labelForValue={value => userLabels?.get(value) ?? value}
                onRemoveFilter={onRemoveFilter}
                onClearAll={onClearFilters}
              />
            )}
          <View className="gap-1">
            <SectionHeader label={t('usage.breakdown.groupBy')} />
            <ChipScroller
              accessibilityRole="tablist"
              accessibilityLabel={t('usage.breakdown.groupBy')}
            >
              <FilterChip
                {...tabEntryA11y({ selected: activeDimension === 'none' })}
                selected={activeDimension === 'none'}
                label={t('usage.breakdown.groupByNone')}
                testID="usage-breakdown-group-none"
                onPress={() => {
                  handleDimensionChange('none');
                }}
              />
              {availableDimensions.map(dimensionOption => (
                <FilterChip
                  key={dimensionOption}
                  {...tabEntryA11y({ selected: activeDimension === dimensionOption })}
                  selected={activeDimension === dimensionOption}
                  label={t(usageDimensionLabelKey(dimensionOption))}
                  testID={`usage-breakdown-group-${dimensionOption}`}
                  onPress={() => {
                    handleDimensionChange(dimensionOption);
                  }}
                />
              ))}
            </ChipScroller>
          </View>
          <View className="gap-1">
            <SectionHeader label={t('usage.breakdown.tableTitle')} />
            <ChipScroller>
              {columns.map(column => {
                const active = effectiveSort.key === column.key;
                const label = active
                  ? t(
                      effectiveSort.direction === 'asc'
                        ? 'usage.breakdown.sortAscending'
                        : 'usage.breakdown.sortDescending',
                      { column: column.label }
                    )
                  : t('usage.breakdown.sortBy', { column: column.label });
                const DirectionIcon = effectiveSort.direction === 'asc' ? ChevronUp : ChevronDown;
                return (
                  <Button
                    key={column.key}
                    variant={active ? 'ghost' : 'outline'}
                    size="sm"
                    className={active ? 'bg-selection' : undefined}
                    testID={`usage-breakdown-sort-${column.key}`}
                    accessibilityLabel={label}
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      handleSort(column.key);
                    }}
                  >
                    <Text className={active ? 'text-selection-foreground' : undefined}>
                      {column.label}
                    </Text>
                    {active ? <DirectionIcon size={14} color={colors.selectionForeground} /> : null}
                  </Button>
                );
              })}
            </ChipScroller>
          </View>
        </View>
      </View>
      {body}
    </View>
  );
}

const EMPTY_LABELS: ReadonlyMap<string, string> = new Map();

type UsageBreakdownScreenContentProps = Readonly<{
  scope: UsageScope;
  initial: UsageBreakdownParams;
  title: string;
  backFallback?: Href;
}>;

function UsageBreakdownScreenContent({
  scope,
  initial,
  title,
  backFallback,
}: UsageBreakdownScreenContentProps) {
  const { t, i18n } = useTranslation();
  const [range, setRange] = useState<UsageRange>(initial.range);
  const [dimension, setDimension] = useState<UsageBreakdownDimension>(initial.dimension);
  const allowsUserFilters = dimensionsForScope(scope).includes('user');
  const [filters, setFilters] = useState<UsageFilters>(() =>
    allowsUserFilters ? initial.filters : clearUsageUserFilters(initial.filters)
  );
  const scopeKey = usageScopeKey(scope);
  const [filtersScopeKey, setFiltersScopeKey] = useState(scopeKey);
  const scopeChanged = filtersScopeKey !== scopeKey;
  if (scopeChanged) {
    setFiltersScopeKey(scopeKey);
    setFilters(current => clearUsageUserFilters(current));
  }
  const activeFilters =
    allowsUserFilters && !scopeChanged ? filters : clearUsageUserFilters(filters);
  const removeFilter = (filter: ActiveUsageFilter) => {
    setFilters(current =>
      removeUsageFilter(current, filter.dimension, filter.direction, filter.value)
    );
  };
  const clearFilters = () => {
    setFilters(clearUsageFilters());
  };
  const availableDimensions = dimensionsForScope(scope);
  const effectiveDimension: UsageBreakdownDimension =
    dimension === 'none' || availableDimensions.includes(dimension) ? dimension : 'none';
  const table = useUsageTable(scope, range, effectiveDimension, activeFilters);
  const hasUserFilter =
    activeFilters.userIds.length > 0 || activeFilters.excludedUserIds.length > 0;
  const singleOrgId = singleOrgIdForUserLabels(scope);
  const labelsOrgId =
    singleOrgId !== null && (effectiveDimension === 'user' || hasUserFilter) ? singleOrgId : null;
  const orgWithMembers = useOrgWithMembers(labelsOrgId);
  const userLabels = useMemo(
    () => buildUsageUserLabelMap(orgWithMembers.data?.members),
    [orgWithMembers.data]
  );
  const exportFeedback = useSurfaceFeedback<SurfaceFailure>();
  const exportPending = exportFeedback.feedback.status === 'pending';

  const runExport = async () => {
    const rows = table.rows;
    if (rows === undefined || rows.length === 0) {
      return;
    }
    const attempt = exportFeedback.begin();
    if (attempt === null) {
      return;
    }
    try {
      const outcome = await exportUsageTableCsv({
        rows,
        groupBy: effectiveDimension === 'none' ? [] : [effectiveDimension],
        granularity: 'day',
        range,
        labelForDimensionValue: (dimensionOption, value) =>
          formatUsageTableDimensionValue(dimensionOption, value, {
            locale: i18n.language,
            userLabels,
          }),
        labels: {
          datetime: granularity => t(DATETIME_LABEL_KEYS[granularity]),
          dimension: dimensionOption => t(usageDimensionLabelKey(dimensionOption)),
          cost: t('usage.breakdown.csvCost'),
          requests: t('organization.usageStats.requests'),
          inputTokens: t('organization.usageStats.inputTokens'),
          outputTokens: t('organization.usageStats.outputTokens'),
        },
      });
      if (!attempt.owns()) {
        return;
      }
      attempt.abandon();
      if (outcome === 'cancelled') {
        return;
      }
      toast.success(t('usage.breakdown.exportSuccess'));
    } catch (error) {
      if (!attempt.owns()) {
        return;
      }
      const sharingUnavailable = getShareFailureKind(error) === 'sharing-unavailable';
      attempt.abandon();
      toast.error(
        t(sharingUnavailable ? 'usage.breakdown.exportUnavailable' : 'usage.breakdown.exportFailed')
      );
    }
  };

  return (
    <UsageBreakdownView
      scope={scope}
      title={title}
      backFallback={backFallback}
      range={range}
      onRangeChange={setRange}
      dimension={dimension}
      onDimensionChange={setDimension}
      rows={table.rows}
      historyPartial={table.historyPartial}
      coverageStart={table.coverageStart}
      truncated={table.truncated}
      filters={activeFilters}
      onRemoveFilter={removeFilter}
      onClearFilters={clearFilters}
      error={table.error}
      isFetching={table.isFetching}
      onRetry={() => {
        table.refetch();
      }}
      onExport={() => {
        void runExport();
      }}
      exportPending={exportPending}
      userLabels={userLabels}
    />
  );
}

function PersonalOrganizationUsageBreakdownScreen({
  initial,
}: Readonly<{ initial: UsageBreakdownParams }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const organizations = useOrganizationsList();
  const loadFailed = organizations.isError && organizations.data === undefined;
  const scope = useMemo(
    () =>
      organizations.isLoading || organizations.data === undefined
        ? null
        : personalUsageScopeForSelection(initial.scope, organizations.data),
    [initial.scope, organizations.isLoading, organizations.data]
  );
  if (loadFailed || scope === null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('usage.breakdown.title')} backFallback={'/(app)/usage' as Href} />
        {loadFailed ? (
          <QueryError
            title={t('organization.boundary.loadErrorTitle')}
            message={t('organization.boundary.loadErrorMessage')}
            onRetry={() => {
              void organizations.refetch();
            }}
            isRetrying={organizations.isFetching}
          />
        ) : (
          <View className="flex-1 items-center justify-center">
            <ActivityIndicator color={colors.mutedForeground} />
          </View>
        )}
      </View>
    );
  }
  return (
    <UsageBreakdownScreenContent
      scope={scope}
      initial={initial}
      title={t('usage.breakdown.title')}
      backFallback={'/(app)/usage' as Href}
    />
  );
}

/** The account's own detailed usage breakdown. */
export function PersonalUsageBreakdownScreen({
  initial,
}: Readonly<{ initial: UsageBreakdownParams }>) {
  const { t } = useTranslation();
  if (initial.scope === undefined || initial.scope === PERSONAL_VIEW_PERSONAL_ONLY) {
    return (
      <UsageBreakdownScreenContent
        scope={PERSONAL_SCOPE}
        initial={initial}
        title={t('usage.breakdown.title')}
        backFallback={'/(app)/usage' as Href}
      />
    );
  }
  if (initial.scope === PERSONAL_VIEW_ALL_USAGE) {
    return (
      <UsageBreakdownScreenContent
        scope={PERSONAL_ALL_USAGE_SCOPE}
        initial={initial}
        title={t('usage.breakdown.title')}
        backFallback={'/(app)/usage' as Href}
      />
    );
  }
  return <PersonalOrganizationUsageBreakdownScreen initial={initial} />;
}

type OrganizationUsageBreakdownScreenProps = Readonly<{
  organizationIdOverride?: string;
  initial: UsageBreakdownParams;
}>;

/**
 * One organization's detailed usage breakdown. The role decides whether the
 * reader sees the whole organization or only their own usage, exactly as the
 * organization usage screen does.
 */
export function OrganizationUsageBreakdownScreen({
  organizationIdOverride,
  initial,
}: OrganizationUsageBreakdownScreenProps) {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving, contextOrganizationId, orgs, isLoading } =
    useOrgBoundary(organizationIdOverride);
  useOrgDeepLinkSelection({
    orgParam: organizationIdOverride,
    contextOrganizationId,
    orgs,
    isOrgListLoading: isLoading,
  });
  const isOrgAdmin = isMoneyRole(role);
  const children = org?.inheritedChildren ?? EMPTY_ORGANIZATION_CHILDREN;
  const scope = useMemo<UsageScope | null>(
    () =>
      organizationId == null || org == null
        ? null
        : orgUsageScopeForSelection(initial.scope, {
            pageOrganizationId: organizationId,
            pageOrganizationName: org.organizationName,
            children,
            isOrgAdmin,
          }),
    [organizationId, org, children, isOrgAdmin, initial.scope]
  );

  if (isResolving || organizationId == null || org == null || scope == null) {
    return (
      <OrganizationBoundary
        title={t('usage.breakdown.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  return (
    <UsageBreakdownScreenContent
      scope={scope}
      initial={initial}
      title={t('usage.breakdown.title')}
      backFallback={ORGANIZATION_HUB_PATH}
    />
  );
}
