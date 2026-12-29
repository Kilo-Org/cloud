/* eslint-disable max-lines -- the screen owns its filter bar, debounced search, four states and filter sheet wiring */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View, type ViewStyle } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { auditActionLabel } from '@/components/organization/audit-log-action-label';
import { auditEntryDetail } from '@/components/organization/audit-log-detail';
import { AuditLogFilterSheetView } from '@/components/organization/audit-log-filter-sheet';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { canViewOrgAuditLog } from '@/components/organization/organization-settings-rows';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChevronDown, ChevronUp, ScrollText, SlidersHorizontal, X } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { SearchField } from '@/components/ui/search-field';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatClockTime, formatDate } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { type OrgAuditLogEntry, useOrgAuditLogPage } from '@/lib/hooks/use-org-billing-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  activeAuditLogFilterCount,
  activeAuditLogFilters,
  auditLogFilterChipLabel,
  type AuditLogFilters,
  clearAuditLogFilters,
  EMPTY_AUDIT_LOG_FILTERS,
  hasActiveAuditLogFilters,
  normalizeAuditLogFilters,
  removeAuditLogFilter,
} from '@/lib/organization/audit-log-filters';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { parseTimestamp } from '@/lib/utils';

// The cards carry the page gutter themselves. The tab bar's own bottom padding
// rides on the footer, which `gap` would not cover, and the body's top pad sits
// on a header component because a FlashList cannot take a class on its content
// container.
const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const AUDIT_DATE = { year: 'numeric', month: 'short', day: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

function RowSkeleton() {
  return (
    <Card className="mx-4">
      <Skeleton className="h-4 w-3/4 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-1/3 rounded bg-muted-soft" />
    </Card>
  );
}

/** `created_at` arrives as a PostgreSQL timestamp; Hermes needs `parseTimestamp`. */
function formatAuditTime(createdAt: string): string {
  const date = parseTimestamp(createdAt);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const day = formatDate(date, i18n.language, AUDIT_DATE);
  return `${day} · ${formatClockTime(date, i18n.language)}`;
}

const AuditLogRow = memo(function AuditLogRow({ entry }: Readonly<{ entry: OrgAuditLogEntry }>) {
  const { t, i18n: translation } = useTranslation();
  const colors = useThemeColors();
  const [expanded, setExpanded] = useState(false);
  const actor = entry.actor_email ?? entry.actor_name;
  const time = formatAuditTime(entry.created_at);
  const eventName = auditActionLabel(t, entry.action);
  // The detail line is built from the structured event the server stored, in
  // the reader's language. The server's English message is never shown: it is
  // the web client's sentence, and it carries serialized config JSON for some
  // events. A row with no structured event — one written before the column
  // existed, or an event this build has no sentence for — shows its event name
  // alone rather than an English sentence.
  const detail = auditEntryDetail(t, translation.language, entry.details);
  const showsDetail = detail !== undefined;
  // The actor and the time render as two elements in one row, never one
  // interpolated string: the row shrinks the actor, not the time, and each
  // keeps its own reading order. One string put the localized date inside the
  // left-to-right email run, so under Arabic its parts read out of order, and
  // the single-line clamp put the ellipsis on the time — the part that tells
  // the entries apart — while the repeated email stayed whole.
  const metaLine =
    actor || time ? (
      <View className="flex-row items-center gap-2">
        {actor ? (
          // RN defaults `flexShrink` to 0; `min-w-0 shrink` lets the long
          // repeated email give up width and truncate instead of pushing the
          // time off the line.
          <Text variant="caption" className="min-w-0 shrink" numberOfLines={1}>
            {actor}
          </Text>
        ) : null}
        {time ? (
          <Text variant="caption" className="shrink-0" numberOfLines={1}>
            {time}
          </Text>
        ) : null}
      </View>
    ) : null;
  if (!showsDetail) {
    return (
      <Card className="mx-4">
        <Text className="text-sm font-medium text-foreground">{eventName}</Text>
        {metaLine}
      </Card>
    );
  }
  // The detail runs past two lines for most events, and nothing else in the app
  // carries it, so the row itself is the detail view: it starts clamped and a
  // press shows the whole line. The row cannot know whether the text fits two
  // lines without measuring it — a clamped text reports only the lines it drew —
  // so every event row offers the disclosure, and the reader who needs nothing
  // more loses nothing by ignoring it.
  return (
    <Pressable
      onPress={() => {
        setExpanded(value => !value);
      }}
      accessibilityRole="button"
      // The clamp is visual only: a reader hears the whole event whether or not
      // the row is open.
      accessibilityLabel={[eventName, detail, [actor, time].filter(Boolean).join(', ')]
        .filter(Boolean)
        .join('. ')}
      accessibilityState={{ expanded }}
      className="mx-4 active:opacity-70"
    >
      <Card>
        <View className="flex-row items-center gap-2">
          {expanded ? (
            <ChevronUp size={16} color={colors.mutedForeground} />
          ) : (
            <ChevronDown size={16} color={colors.mutedForeground} />
          )}
          <Text className="min-w-0 flex-1 text-sm font-medium text-foreground">{eventName}</Text>
        </View>
        <Text variant="caption" numberOfLines={expanded ? undefined : 2}>
          {detail}
        </Text>
        {metaLine}
      </Card>
    </Pressable>
  );
});

const SEARCH_DEBOUNCE_MS = 300;

type OrganizationAuditLogScreenViewProps = Readonly<{
  isPending: boolean;
  isFirstPageError: boolean;
  isFetching: boolean;
  isFetchNextPageError: boolean;
  isFetchingNextPage: boolean;
  entries: readonly OrgAuditLogEntry[];
  hasMore: boolean;
  filters: AuditLogFilters;
  onFiltersChange: (filters: AuditLogFilters) => void;
  refreshing: boolean;
  onRefresh: () => void;
  onRetry: () => void;
  onLoadMore: () => void;
  initialSheetOpen?: boolean;
}>;

/**
 * The audit log screen's body: the search and filter controls, the four list
 * states and the filter sheet. Kept separate from the connected wrapper so the
 * design-gate fixture renders the same surface against fixed states.
 */
export function OrganizationAuditLogScreenView({
  isPending,
  isFirstPageError,
  isFetching,
  isFetchNextPageError,
  isFetchingNextPage,
  entries,
  hasMore,
  filters,
  onFiltersChange,
  refreshing,
  onRefresh,
  onRetry,
  onLoadMore,
  initialSheetOpen = false,
}: Readonly<OrganizationAuditLogScreenViewProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const paddingBottom = useTabBarBottomPadding();
  const [searchText, setSearchText] = useState(filters.fuzzySearch);
  const [searchKey, setSearchKey] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(initialSheetOpen);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  const cancelSearchTimer = useCallback(() => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  }, []);
  useEffect(() => cancelSearchTimer, [cancelSearchTimer]);

  const commitSearch = useCallback(
    (text: string) => {
      onFiltersChange(normalizeAuditLogFilters({ ...filtersRef.current, fuzzySearch: text }));
    },
    [onFiltersChange]
  );
  const handleSearchChange = useCallback(
    (text: string) => {
      setSearchText(text);
      cancelSearchTimer();
      searchTimer.current = setTimeout(() => {
        searchTimer.current = null;
        commitSearch(text);
      }, SEARCH_DEBOUNCE_MS);
    },
    [cancelSearchTimer, commitSearch]
  );
  const handleSearchClear = useCallback(() => {
    cancelSearchTimer();
    setSearchText('');
    commitSearch('');
  }, [cancelSearchTimer, commitSearch]);
  const clearAllFilters = useCallback(() => {
    cancelSearchTimer();
    setSearchText('');
    setSearchKey(key => key + 1);
    onFiltersChange(clearAuditLogFilters());
  }, [cancelSearchTimer, onFiltersChange]);

  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgAuditLogEntry>) => <AuditLogRow entry={item} />,
    []
  );

  const isLaterPageError = isFetchNextPageError;
  const isEmptyList = entries.length === 0 && !hasMore && !isLaterPageError;
  const filtered = hasActiveAuditLogFilters(filters);
  const activeFilters = activeAuditLogFilters(filters);
  const filterCount = activeAuditLogFilterCount(filters);
  const showsRefreshBand = !isPending && !isFirstPageError && !isEmptyList;

  let body: ReactNode = null;
  if (isPending) {
    body = (
      <View className="gap-3 pt-3">
        <RowSkeleton />
        <RowSkeleton />
        <RowSkeleton />
      </View>
    );
  } else if (isFirstPageError) {
    body = <QueryError onRetry={onRetry} isRetrying={isFetching} />;
  } else if (isEmptyList) {
    body = filtered ? (
      <EmptyState
        icon={ScrollText}
        title={t('organization.auditLog.filteredEmptyTitle')}
        description={t('organization.auditLog.filteredEmptyDescription')}
        action={<StateAction label={t('common.clearFilters')} icon={X} onPress={clearAllFilters} />}
        refreshControl={refreshControl}
      />
    ) : (
      <EmptyState
        icon={ScrollText}
        title={t('organization.auditLog.emptyTitle')}
        description={t('organization.auditLog.emptyDescription')}
        refreshControl={refreshControl}
      />
    );
  } else {
    const footer = (
      <View className="pt-3">
        {hasMore && !isLaterPageError ? (
          <View className="items-center gap-3 px-4 py-4">
            <Text variant="caption" className="text-center">
              {t('organization.auditLog.truncated')}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onPress={onLoadMore}
              loading={isFetchingNextPage}
              accessibilityLabel={t('common.loadMore')}
            >
              <Text>{t('common.loadMore')}</Text>
            </Button>
          </View>
        ) : null}
        {isLaterPageError ? (
          <View className="items-center gap-3 px-4 py-4">
            <Text variant="caption" className="text-center">
              {t('common.couldNotLoadMore')}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onPress={onLoadMore}
              loading={isFetchingNextPage}
              accessibilityLabel={t('common.retry')}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          </View>
        ) : null}
        <View style={{ height: paddingBottom }} pointerEvents="none" />
      </View>
    );

    body = (
      <FlashList
        style={listStyle}
        testID="organization-audit-log-list"
        data={entries}
        keyExtractor={item => item.id}
        renderItem={renderItem}
        getItemType={() => 'auditLog'}
        ItemSeparatorComponent={RowSeparator}
        ListHeaderComponent={<ListTopPad />}
        refreshControl={refreshControl}
        ListFooterComponent={footer}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <View className="gap-2 px-4 pt-3">
        <SearchField
          key={searchKey}
          placeholder={t('organization.auditLog.searchPlaceholder')}
          hasText={searchText !== ''}
          defaultValue={searchText}
          onChangeText={handleSearchChange}
          onClear={handleSearchClear}
        />
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            testID="audit-log-open-filters"
            accessibilityLabel={
              filterCount > 0
                ? t('organization.auditLog.filters.openWithCount', { activeCount: filterCount })
                : t('organization.auditLog.filters.open')
            }
            onPress={() => {
              setSheetOpen(true);
            }}
          >
            <SlidersHorizontal size={16} color={colors.foreground} />
            <Text>{t('organization.auditLog.filters.open')}</Text>
            {filterCount > 0 ? <Text>{String(filterCount)}</Text> : null}
          </Button>
          {filtered ? (
            <Button
              variant="ghost"
              size="sm"
              testID="audit-log-clear-filters"
              onPress={clearAllFilters}
            >
              <Text>{t('common.clearFilters')}</Text>
            </Button>
          ) : null}
        </View>
        {activeFilters.length > 0 ? (
          <View className="flex-row flex-wrap items-center gap-2">
            {activeFilters.map(filter => {
              const label = auditLogFilterChipLabel(t, filter);
              let key = 'time';
              if (filter.kind === 'action') {
                key = `action-${filter.action}`;
              } else if (filter.kind === 'actorEmail') {
                key = `actor-${filter.actorEmail}`;
              }
              return (
                <Button
                  key={key}
                  variant="secondary"
                  size="sm"
                  testID={`audit-log-chip-${key}`}
                  accessibilityLabel={t('organization.auditLog.filters.removeFilter', {
                    filter: label,
                  })}
                  onPress={() => {
                    onFiltersChange(removeAuditLogFilter(filters, filter));
                  }}
                >
                  <Text numberOfLines={1}>{label}</Text>
                  <X size={14} color={colors.secondaryForeground} />
                </Button>
              );
            })}
          </View>
        ) : null}
      </View>
      {showsRefreshBand ? <RefreshProgress refreshControl={refreshControl} /> : null}
      {body}
      <AuditLogFilterSheetView
        visible={sheetOpen}
        filters={filters}
        onApply={onFiltersChange}
        onClearAll={clearAllFilters}
        onClose={() => {
          setSheetOpen(false);
        }}
      />
    </View>
  );
}

/**
 * The organization's audit log, read-only.
 *
 * The web page is the same list of `organization_audit_logs` rows; this screen
 * pages it through `organizations.auditLogs.list` with that procedure's own
 * `before` cursor. It carries the web sidebar's gate: a billing role on the
 * enterprise plan.
 */
export function OrganizationAuditLogScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const allowed = org != null && canViewOrgAuditLog(role, org.plan);
  const [filters, setFilters] = useState<AuditLogFilters>(EMPTY_AUDIT_LOG_FILTERS);
  const { query, entries, hasMore } = useOrgAuditLogPage(organizationId, allowed, filters);

  const [refreshing, onRefresh] = useManualRefresh(query.refetch, t('common.couldNotRefresh'));

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.auditLog.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.auditLog.title')}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.auditLog.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const isFirstPageError = query.isError && (query.data?.pages.length ?? 0) === 0;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.auditLog.title')} backFallback={ORGANIZATION_HUB_PATH} />
      <OrganizationAuditLogScreenView
        isPending={query.isPending}
        isFirstPageError={isFirstPageError}
        isFetching={query.isFetching}
        isFetchNextPageError={query.isFetchNextPageError}
        isFetchingNextPage={query.isFetchingNextPage}
        entries={entries}
        hasMore={hasMore}
        filters={filters}
        onFiltersChange={setFilters}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onRetry={() => void query.refetch()}
        onLoadMore={() => void query.fetchNextPage()}
      />
    </View>
  );
}
