/* eslint-disable max-lines -- the sheet owns its visual surface, four data states and scope-aware search */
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
import { I18nManager, Platform, ScrollView, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { SearchX } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet } from '@/components/ui/sheet';
import { foldForSearch } from '@/i18n/fold-for-search';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { type UsageScope, useUsageFilterSuggestions } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import {
  buildUsageUserLabelMap,
  dimensionsForScope,
  filterValuesFor,
  type UsageDimension,
  usageDimensionLabelKey,
  usageDirectionLabelKey,
  type UsageFilterDirection,
  type UsageFilters,
  usageFilterValueLabel,
} from './usage-filters';
import { projectDisplayLabels } from './usage-project-labels';
import { selectUsageErrorView } from './usage-error-view';

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;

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
  range: UsageRange;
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
  const organizationId =
    (visible || sheetPresented) &&
    dimension === 'user' &&
    scope.kind === 'organization' &&
    scope.orgWide
      ? scope.organizationId
      : null;
  const orgWithMembers = useOrgWithMembers(organizationId);
  const memberLabels = useMemo(
    () => buildUsageUserLabelMap(orgWithMembers.data?.members),
    [orgWithMembers.data]
  );
  const activeValues = filterValuesFor(filters, dimension, direction);
  const normalizedSearch = foldForSearch(search.trim());
  const unattributedLabel = t('usage.unattributedProject');
  // A project suggestion list can hold several benchmark pools with one slug;
  // label the whole list together so each pool keeps its router suffix.
  const projectLabels = useMemo(
    () =>
      dimension === 'project'
        ? projectDisplayLabels(suggestions.keys, unattributedLabel)
        : undefined,
    [dimension, suggestions.keys, unattributedLabel]
  );
  const rows = suggestions.keys
    .filter(key => key.length > 0)
    .map(key => ({
      key,
      label:
        dimension === 'project'
          ? (projectLabels?.get(key) ?? key)
          : usageFilterValueLabel(dimension, key, userId => memberLabels.get(userId) ?? userId),
    }))
    .filter(row => {
      if (normalizedSearch === '') {
        return true;
      }
      return (
        foldForSearch(row.label).includes(normalizedSearch) ||
        foldForSearch(row.key).includes(normalizedSearch)
      );
    });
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
      <RowGroup>
        {rows.map(row => {
          const selected = activeValues.includes(row.key);
          return (
            <ChoiceRow
              key={`${dimension}-${direction}-${row.key}`}
              label={row.label}
              selected={selected}
              disabled={selected}
              multi
              testID={`usage-filter-${dimension}-${direction}-${row.key}`}
              onPress={() => {
                onAddFilter(dimension, direction, row.key);
              }}
            />
          );
        })}
      </RowGroup>
    );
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
      <SheetHeader
        title={t('usage.filters.title')}
        onDone={onClose}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        className="max-h-96"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
        showsVerticalScrollIndicator={false}
      >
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
      </ScrollView>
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
  filters,
  onAddFilter,
}: Readonly<UsageFilterSheetProps>) {
  const [dimension, setDimension] = useState<UsageDimension>('feature');
  const [direction, setDirection] = useState<UsageFilterDirection>('include');
  const [search, setSearch] = useState('');
  const dimensions = dimensionsForScope(scope);
  const activeDimension = dimensions.includes(dimension) ? dimension : (dimensions[0] ?? 'feature');
  const suggestions = useUsageFilterSuggestions(scope, range, activeDimension, visible);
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
