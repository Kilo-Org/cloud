/* eslint-disable max-lines -- the sheet owns its visual surface, four data states and scope-aware search */
import { FlashList, type FlashListRef } from '@shopify/flash-list';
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

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { SearchX } from '@/components/ui/icons';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet } from '@/components/ui/sheet';
import { foldForSearch } from '@/i18n/fold-for-search';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageScope,
  useUsageFilterSuggestions,
} from '@/lib/hooks/use-usage-analytics';
import { type UsagePeriodOrRange } from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import {
  buildUsageSuggestionIndex,
  buildUsageUserLabelMap,
  dimensionsForScope,
  filterUsageSuggestions,
  filterValuesFor,
  type UsageDimension,
  usageDimensionLabelKey,
  usageDirectionLabelKey,
  type UsageFilterDirection,
  type UsageFilters,
  type UsageSuggestionIndexRow,
} from './usage-filters';
import { selectUsageErrorView } from './usage-error-view';

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;
const EMPTY_USER_LABELS: ReadonlyMap<string, string> = new Map();
const EMPTY_ROW_HEIGHTS: ReadonlyMap<string, number> = new Map();
// A suggestion cell is a `ChoiceRow` in `RowGroupItem`: the frame's
// `min-h-[48px]`, or its `py-3` (10.5pt a side at NativeWind's 14pt rem) around
// one `text-sm` line box (17.5pt, scaling with Dynamic Type), plus the group's
// 0.5pt hairline on every cell but the last. Rows that wrap are measured from
// their layout instead of this single-line estimate.
const SUGGESTION_ROW_MIN_HEIGHT = 48;
const SUGGESTION_ROW_VERTICAL_PADDING = 21;
const SUGGESTION_ROW_LINE_HEIGHT = 17.5;
const SUGGESTION_ROW_SEPARATOR_HEIGHT = 0.5;
const SUGGESTION_LIST_MAX_HEIGHT = 384;

function suggestionRowHeight(fontScale: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return Math.max(
    SUGGESTION_ROW_MIN_HEIGHT,
    SUGGESTION_ROW_VERTICAL_PADDING + SUGGESTION_ROW_LINE_HEIGHT * scale
  );
}

function suggestionRowKey(
  dimension: UsageDimension,
  direction: UsageFilterDirection,
  key: string
): string {
  return `${dimension}-${direction}-${key}`;
}

function estimatedSuggestionContentHeight(count: number, fontScale: number): number {
  if (count <= 0) {
    return 0;
  }
  const rowHeight = suggestionRowHeight(fontScale);
  return count * rowHeight + (count - 1) * SUGGESTION_ROW_SEPARATOR_HEIGHT;
}

function suggestionListStyle(height: number): ViewStyle {
  return { height: Math.min(SUGGESTION_LIST_MAX_HEIGHT, height), flex: 0 };
}

type UsageFilterSuggestions = {
  keys: readonly string[];
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => void;
};

type UsageFilterSheetViewProps = {
  visible: boolean;
  onClose: () => void;
  scope: UsageScope;
  filters: UsageFilters;
  dimension: UsageDimension;
  direction: UsageFilterDirection;
  search: string;
  onDimensionChange: (dimension: UsageDimension) => void;
  onDirectionChange: (direction: UsageFilterDirection) => void;
  onSearchChange: (search: string) => void;
  onAddFilter: (dimension: UsageDimension, direction: UsageFilterDirection, value: string) => void;
  suggestions: UsageFilterSuggestions;
};

type UsageFilterSheetProps = Omit<
  UsageFilterSheetViewProps,
  | 'dimension'
  | 'direction'
  | 'search'
  | 'onDimensionChange'
  | 'onDirectionChange'
  | 'onSearchChange'
  | 'suggestions'
> & {
  range: UsagePeriodOrRange;
  granularity?: UsageGranularity;
  costSource?: UsageCostSource;
};

/**
 * The sheet's visual surface and four data states. Kept separate from the
 * connected wrapper so the design-gate fixture renders the same sheet code
 * against fixed suggestion states instead of a live backend.
 */
export function UsageFilterSheetView({
  visible,
  onClose,
  scope,
  filters,
  dimension,
  direction,
  search,
  onDimensionChange,
  onDirectionChange,
  onSearchChange,
  onAddFilter,
  suggestions,
}: Readonly<UsageFilterSheetViewProps>) {
  const { t } = useTranslation();
  const dimensions = dimensionsForScope(scope);
  const directionOptions = [
    { value: 'include' as const, label: t(usageDirectionLabelKey('include')) },
    { value: 'exclude' as const, label: t(usageDirectionLabelKey('exclude')) },
  ];
  // iOS anchors a horizontal scroller's content to the physical left edge, so
  // a strip wider than its box hides its start chip past the box in a
  // right-to-left interface. Once the content has a size the strip moves itself
  // to the interface's start edge; a strip that fits, and every left-to-right
  // cell, is left untouched.
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const listRef = useRef<FlashListRef<UsageSuggestionIndexRow>>(null);
  const fontScale = useLiveFontScale();
  const [measuredRowHeights, setMeasuredRowHeights] =
    useState<ReadonlyMap<string, number>>(EMPTY_ROW_HEIGHTS);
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
  // Keep the member lookup running through the sheet's dismiss animation so
  // user rows do not flip back to raw ids while still on screen, then let it
  // go once the sheet finishes dismissing.
  const [sheetPresented, setSheetPresented] = useState(visible);
  useEffect(() => {
    if (visible) {
      setSheetPresented(true);
    }
  }, [visible]);
  const isPresented = visible || sheetPresented;
  const organizationId =
    isPresented && dimension === 'user' && scope.kind === 'organization' && scope.orgWide
      ? scope.organizationId
      : null;
  const orgWithMembers = useOrgWithMembers(organizationId);
  const memberLabels = useMemo(
    () => (isPresented ? buildUsageUserLabelMap(orgWithMembers.data?.members) : EMPTY_USER_LABELS),
    [isPresented, orgWithMembers.data]
  );
  const suggestionIndex = useMemo(
    () =>
      isPresented
        ? buildUsageSuggestionIndex(
            suggestions.keys,
            dimension,
            userId => memberLabels.get(userId) ?? userId
          )
        : [],
    [dimension, isPresented, memberLabels, suggestions.keys]
  );
  const activeValues = useMemo(
    () => new Set(filterValuesFor(filters, dimension, direction)),
    [dimension, direction, filters]
  );
  const normalizedSearch = useMemo(
    () => (isPresented ? foldForSearch(search.trim()) : ''),
    [isPresented, search]
  );
  const rows = useMemo(
    () => (isPresented ? filterUsageSuggestions(suggestionIndex, normalizedSearch) : []),
    [isPresented, normalizedSearch, suggestionIndex]
  );
  // A shorter result set under the kept offset could land mid-list or blank.
  // Reset on search and dimension changes, but not on filter changes so
  // selecting a value in the multi-select list keeps the reader's place.
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [dimension, normalizedSearch]);
  // Drop measurements for rows the current result set no longer holds so the
  // per-row height cache stays bounded to what is on screen.
  useEffect(() => {
    const liveKeys = new Set(rows.map(row => suggestionRowKey(dimension, direction, row.key)));
    setMeasuredRowHeights(current => {
      let next: Map<string, number> | null = null;
      for (const key of current.keys()) {
        if (!liveKeys.has(key)) {
          next ??= new Map(current);
          next.delete(key);
        }
      }
      return next ?? current;
    });
  }, [dimension, direction, rows]);
  const handleRowLayout = useCallback((key: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) {
      return;
    }
    setMeasuredRowHeights(current => {
      const previous = current.get(key);
      if (previous !== undefined && Math.abs(previous - height) < 0.5) {
        return current;
      }
      return new Map([...current.entries(), [key, height] as const]);
    });
  }, []);
  // Rows only need measuring while the estimated content fits under the cap;
  // past that the viewport is full whatever the wrapped rows do, which also
  // keeps the height cache bounded to a viewport's worth of rows.
  const needsRowMeasurement =
    estimatedSuggestionContentHeight(rows.length, fontScale) < SUGGESTION_LIST_MAX_HEIGHT;
  const suggestionListHeight = useMemo(() => {
    const estimatedHeight = estimatedSuggestionContentHeight(rows.length, fontScale);
    if (estimatedHeight >= SUGGESTION_LIST_MAX_HEIGHT) {
      return suggestionListStyle(SUGGESTION_LIST_MAX_HEIGHT);
    }
    const estimatedRowHeight = suggestionRowHeight(fontScale);
    let height = 0;
    for (const [index, row] of rows.entries()) {
      const measured = measuredRowHeights.get(suggestionRowKey(dimension, direction, row.key));
      height +=
        measured ??
        estimatedRowHeight + (index === rows.length - 1 ? 0 : SUGGESTION_ROW_SEPARATOR_HEIGHT);
    }
    return suggestionListStyle(height);
  }, [dimension, direction, fontScale, measuredRowHeights, rows]);
  const renderSuggestion = useCallback(
    ({ item, index }: { item: UsageSuggestionIndexRow | undefined; index: number }) => {
      if (item === undefined) {
        return null;
      }
      const rowKey = suggestionRowKey(dimension, direction, item.key);
      const selected = activeValues.has(item.key);
      return (
        <RowGroupItem
          position={rowGroupPosition({ first: index === 0, last: index === rows.length - 1 })}
          onLayout={
            needsRowMeasurement
              ? event => {
                  handleRowLayout(rowKey, event.nativeEvent.layout.height);
                }
              : undefined
          }
        >
          <ChoiceRow
            label={item.label}
            selected={selected}
            disabled={selected}
            multi
            testID={`usage-filter-${dimension}-${direction}-${item.key}`}
            onPress={() => {
              onAddFilter(dimension, direction, item.key);
            }}
          />
        </RowGroupItem>
      );
    },
    [
      activeValues,
      dimension,
      direction,
      handleRowLayout,
      needsRowMeasurement,
      onAddFilter,
      rows.length,
    ]
  );
  const keyExtractor = useCallback(
    (item: UsageSuggestionIndexRow | undefined, index: number) =>
      item === undefined ? String(index) : suggestionRowKey(dimension, direction, item.key),
    [dimension, direction]
  );
  const resolvingUserLabels =
    organizationId !== null &&
    dimension === 'user' &&
    suggestions.keys.length > 0 &&
    orgWithMembers.isPending;
  const loading = suggestions.isLoading || resolvingUserLabels;
  const errorView =
    suggestions.error === null || suggestions.error === undefined
      ? null
      : selectUsageErrorView(suggestions.error);

  let body: ReactNode = null;
  if (isPresented) {
    if (loading) {
      body = (
        <RowGroup>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} />
          ))}
        </RowGroup>
      );
    } else if (errorView !== null) {
      body = (
        <QueryError
          variant={errorView.variant}
          onRetry={errorView.showRetry ? suggestions.refetch : undefined}
          isRetrying={suggestions.isFetching}
          placement="top"
          compact
        />
      );
    } else if (rows.length === 0) {
      body = (
        <EmptyState
          icon={SearchX}
          title={t('usage.filters.emptyTitle')}
          description={t('usage.filters.emptyDescription')}
          placement="top"
          compact
        />
      );
    } else {
      body = (
        <FlashList<UsageSuggestionIndexRow>
          ref={listRef}
          data={rows}
          keyExtractor={keyExtractor}
          renderItem={renderSuggestion}
          style={suggestionListHeight}
          keyboardShouldPersistTaps="handled"
          maintainVisibleContentPosition={{ disabled: true }}
        />
      );
    }
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        setSheetPresented(false);
        onSearchChange('');
      }}
      dismissGestures={false}
    >
      {isPresented ? (
        <>
          <SheetHeader
            title={t('usage.filters.title')}
            onDone={onClose}
            variant="close"
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
            <View className="gap-3">
              {/* The dimension row scrolls sideways instead of sharing one fixed
                  width across six options, which broke labels mid-word on compact
                  screens. It bleeds past the body's gutter and paints that gutter
                  inside its content so the first chip starts on the gutter and the
                  last can reach the screen edge. */}
              <ScrollView
                ref={scroller}
                horizontal
                showsHorizontalScrollIndicator={false}
                className="-mx-4 grow-0"
                contentContainerClassName="items-center gap-2 px-4"
                accessibilityRole="tablist"
                accessibilityLabel={t('usage.filters.dimensionPicker')}
                onLayout={event => {
                  rowWidth.current = event.nativeEvent.layout.width;
                  alignToStartEdge();
                }}
                onContentSizeChange={width => {
                  contentWidth.current = width;
                  alignToStartEdge();
                }}
              >
                {dimensions.map(option => {
                  const selected = option === dimension;
                  return (
                    <FilterChip
                      key={option}
                      {...tabEntryA11y({ selected })}
                      selected={selected}
                      label={t(usageDimensionLabelKey(option))}
                      testID={`usage-filter-dimension-${option}`}
                      onPress={() => {
                        if (!selected) {
                          onDimensionChange(option);
                        }
                      }}
                    />
                  );
                })}
              </ScrollView>
              <SegmentedControl
                options={directionOptions}
                value={direction}
                onChange={onDirectionChange}
                accessibilityLabel={t('usage.filters.directionPicker')}
              />
              <SearchField
                placeholder={t('usage.filters.searchPlaceholder')}
                hasText={search !== ''}
                onChangeText={onSearchChange}
                busy={loading ? t('common.loading') : undefined}
              />
            </View>
            {body}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

/**
 * Connected filter sheet: owns the selected dimension, direction and search,
 * and asks `usageAnalytics.getBreakdown` for suggestions only while the sheet
 * is open. Active filters are deliberately left out of that suggestion query
 * so sibling values stay selectable.
 */
export function UsageFilterSheet({
  visible,
  onClose,
  scope,
  range,
  granularity,
  costSource,
  filters,
  onAddFilter,
}: Readonly<UsageFilterSheetProps>) {
  const [dimension, setDimension] = useState<UsageDimension>('feature');
  const [direction, setDirection] = useState<UsageFilterDirection>('include');
  const [search, setSearch] = useState('');
  const dimensions = dimensionsForScope(scope);
  const activeDimension = dimensions.includes(dimension) ? dimension : (dimensions[0] ?? 'feature');
  const suggestions = useUsageFilterSuggestions(scope, range, activeDimension, visible, {
    granularity,
    costSource,
  });
  return (
    <UsageFilterSheetView
      visible={visible}
      onClose={onClose}
      scope={scope}
      filters={filters}
      dimension={activeDimension}
      direction={direction}
      search={search}
      onDimensionChange={setDimension}
      onDirectionChange={setDirection}
      onSearchChange={setSearch}
      onAddFilter={onAddFilter}
      suggestions={suggestions}
    />
  );
}
