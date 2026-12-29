/* eslint-disable max-lines -- the screen owns the hourly pager, active filter chips and four body states */
import {
  canManageOrganizationBilling,
  REQUEST_LOGS_LIMIT,
} from '@kilocode/app-shared/organizations';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { canStepOlderTo, WINDOW_MS } from '@/components/organization/request-log-window';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import {
  type ActiveOrgRequestLogFilter,
  activeOrgRequestLogFilters,
  buildOrgRequestLogMemberOptions,
  EMPTY_ORG_REQUEST_LOG_FILTERS,
  ORG_REQUEST_LOG_FILTER_FIELD_LABEL_KEYS,
  orgRequestLogFilterOptionLabelKey,
  type OrgRequestLogFilters,
  removeOrgRequestLogFilter,
  toOrgRequestLogQueryFilters,
} from '@/components/organization/request-log-filters';
import { RequestLogFiltersSheet } from '@/components/organization/request-log-filters-sheet';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { X } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { type OrgRequestLogEntry, useOrgRequestLogs } from '@/lib/hooks/use-org-billing-queries';
import { useOrgBoundary, useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  classifyReadFailureKind,
  type ReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

/**
 * The server caps one window at `REQUEST_LOGS_LIMIT` rows over the shared
 * `REQUEST_LOGS_WINDOW_HOURS` window. A full window therefore means older rows
 * inside it exist and the window is the only way to reach them.
 */

// The cards carry the page gutter themselves. The tab bar's own bottom padding
// rides on the footer, which `gap` would not cover, and the body's top pad sits
// on a header component because a FlashList cannot take a class on its content
// container.
const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const WINDOW_DATE = { weekday: 'short', month: 'short', day: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

/**
 * The body one window paints. A window keeps the rows it already holds while a
 * refetch runs, so only a window with no data at all reads as loading or as a
 * failure; every outcome that leaves no rows to show names its own recovery.
 */
type RequestLogsBody =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'list'; rows: readonly OrgRequestLogEntry[]; truncated: boolean }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'failure'; failure: ReadFailureKind }>;

function requestLogsBody(
  rows: readonly OrgRequestLogEntry[] | undefined,
  error: unknown
): RequestLogsBody {
  if (rows !== undefined) {
    return rows.length === 0
      ? { kind: 'empty' }
      : { kind: 'list', rows, truncated: rows.length >= REQUEST_LOGS_LIMIT };
  }
  if (error === null || error === undefined) {
    return { kind: 'loading' };
  }
  // The read settles instead of pausing (`SETTLE_WHILE_OFFLINE`), so `isPaused`
  // is always false here. Connectivity stays `unknown` on purpose: a transport
  // rejection carries no server answer (`servedAnswer` is false), so it is
  // already named the connection, while a stale NetInfo report fed in here
  // could rename a coded refusal.
  return {
    kind: 'failure',
    failure: classifyReadFailureKind({ errors: [error], isPaused: false, connectivity: 'unknown' }),
  };
}

/**
 * The organization's request logs, read-only.
 *
 * The web page is the same table over `organizations.requestLogs.list`, which
 * answers the newest `REQUEST_LOGS_LIMIT` gateway requests from the shared
 * window before a start time.
 * This screen turns that window into the phone's paging control — one step per
 * hour, backwards from now — and keeps the table's own fields on each row:
 * time, user, model, provider, cost, input and output tokens, and whether the
 * request used the user's own key.
 *
 * It carries the web page's gate, the billing role, and repeats it to itself
 * because a deep link can reach the screen without the row that opens it.
 */
export function OrganizationRequestLogsScreen() {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  // The window's newest end. The anchor is captured once, so "Newer" has a
  // fixed edge to return to instead of sliding with the clock.
  const [anchorMs] = useState(() => Date.now());
  const [windowEndMs, setWindowEndMs] = useState(anchorMs);
  const [filters, setFilters] = useState<OrgRequestLogFilters>(EMPTY_ORG_REQUEST_LOG_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const allowed = canManageOrganizationBilling(role);
  const queryFilters = useMemo(() => toOrgRequestLogQueryFilters(filters), [filters]);
  const activeFilters = useMemo(() => activeOrgRequestLogFilters(filters), [filters]);
  const hasActiveFilters = activeFilters.length > 0;
  const selectedUserId = activeFilters.find(filter => filter.field === 'userId')?.value ?? null;
  const logs = useOrgRequestLogs(
    organizationId,
    new Date(windowEndMs).toISOString(),
    allowed,
    queryFilters
  );
  const memberQuery = useOrgWithMembers(organizationId, allowed && selectedUserId !== null);
  const memberOptions = buildOrgRequestLogMemberOptions(memberQuery.data?.members, selectedUserId);
  const paddingBottom = useTabBarBottomPadding();
  const body = requestLogsBody(logs.data, logs.error);
  // The screen's own read can be pulled in place, and a failed pull is
  // announced: the inert reduced-motion indicator cannot say it.
  const [refreshing, onRefresh] = useManualRefresh(logs.refetch, t('common.couldNotRefresh'));
  const clearFilters = useCallback(() => {
    setFilters(EMPTY_ORG_REQUEST_LOG_FILTERS);
  }, []);
  const applyFilters = useCallback((next: OrgRequestLogFilters) => {
    setFilters(next);
  }, []);
  const removeFilter = useCallback((field: ActiveOrgRequestLogFilter['field']) => {
    setFilters(current => removeOrgRequestLogFilter(current, field));
  }, []);
  const filterChipLabel = (filter: ActiveOrgRequestLogFilter): string => {
    const fieldLabel = t(ORG_REQUEST_LOG_FILTER_FIELD_LABEL_KEYS[filter.field]);
    let valueLabel = filter.value;
    if (filter.field === 'userId') {
      valueLabel =
        memberOptions.find(option => option.value === filter.value)?.label ?? filter.value;
    } else {
      const labelKey = orgRequestLogFilterOptionLabelKey(filter.field, filter.value);
      if (labelKey !== null) {
        valueLabel = t(labelKey);
      } else if (filter.field === 'modelPrefix' || filter.field === 'projectId') {
        valueLabel = isolateLtrBidiText(filter.value);
      }
    }
    return `${fieldLabel}: ${valueLabel}`;
  };

  // `RequestLogRow` is memoized at module scope, so one identity across data
  // updates keeps every unchanged row from re-rendering.
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgRequestLogEntry>) => <RequestLogRow entry={item} />,
    []
  );

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.settingsOnWeb.requestLogs')}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.requestLogs.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const windowStart = new Date(windowEndMs - WINDOW_MS);
  const windowEnd = new Date(windowEndMs);
  const canStepOlder = canStepOlderTo(windowEndMs - WINDOW_MS, anchorMs);
  const canStepNewer = windowEndMs < anchorMs;
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  // One body per outcome. Each outcome names its own recovery, and a refusal
  // carries none: asking again returns the same verdict.
  const renderBody = (current: RequestLogsBody): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton />;
      }
      case 'failure': {
        const { failure } = current;
        return (
          <QueryError
            placement="top"
            inset="gutter"
            variant={readFailureKindVariant(failure)}
            // A retryable or terminal failure keeps the screen's own sentence:
            // the shared server copy would ask for a retry the terminal state
            // withholds, and the retryable one already points at this read. The
            // other kinds carry the refusal, the missing item, the wait or the
            // connection in their own words.
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('organization.requestLogs.loadError')
                : undefined
            }
            onRetry={readFailureKindIsRetryable(failure) ? () => void logs.refetch() : undefined}
            isRetrying={logs.isFetching}
          />
        );
      }
      case 'empty': {
        if (hasActiveFilters) {
          return (
            <EmptyState
              placement="top"
              inset="gutter"
              icon={DirectionalLogs}
              title={t('organization.requestLogs.filteredEmptyTitle')}
              description={t('organization.requestLogs.filteredEmptyDescription')}
              action={
                <StateAction
                  label={t('common.clearFilters')}
                  icon={X}
                  onPress={clearFilters}
                  testID="org-request-logs-empty-clear-filters"
                />
              }
            />
          );
        }
        return (
          <EmptyState
            placement="top"
            inset="gutter"
            icon={DirectionalLogs}
            title={t('organization.requestLogs.emptyTitle')}
            // The description points at the paging control while an older hour
            // can still be reached; at the history bound it names the bound
            // instead, so the state always says why the window is empty.
            description={
              canStepOlder
                ? t('organization.requestLogs.emptyDescription')
                : t('organization.requestLogs.emptyBoundDescription')
            }
          />
        );
      }
      case 'list': {
        return (
          <FlashList
            style={listStyle}
            data={current.rows}
            keyExtractor={item => item.id}
            renderItem={renderItem}
            getItemType={() => 'requestLog'}
            ItemSeparatorComponent={RowSeparator}
            ListHeaderComponent={<ListTopPad />}
            refreshControl={refreshControl}
            ListFooterComponent={
              <View className="pt-3">
                {current.truncated ? (
                  <Text variant="caption" className="px-4 text-center">
                    {t('organization.requestLogs.truncated')}
                  </Text>
                ) : null}
                <View style={{ height: paddingBottom }} pointerEvents="none" />
              </View>
            }
          />
        );
      }
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  };

  // The empty hour and the failure body are `placement="top"` states, which
  // render their own content and no scroller (`empty-state.tsx`), so a
  // `refreshControl` handed to one would be dropped and a pull over it would
  // never reach the read. They ride in a scroller instead — the list keeps its
  // own FlashList pull and is never nested in it — and that scroller's frame
  // applies the side insets itself, so those two bodies are not wrapped in the
  // padded view the list and the skeleton need.
  const bodyPulls = body.kind === 'empty' || body.kind === 'failure';
  const bodyContent = renderBody(body);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {/* The window the rows below belong to, and the only filter the phone
          needs: the procedure answers one hour at a time, so moving the window
          is both the time range and the paging. The hint states the window's
          one rule in place, and it never changes, so no row moves when a
          window loads. */}
      <View style={sideInsetStyle}>
        <View className="gap-2 px-4 pt-3">
          <View className="gap-0.5">
            <Text className="text-sm font-medium text-foreground">
              {formatDate(windowStart, i18n.language, WINDOW_DATE)}
            </Text>
            {/* Each time is isolated on its own, so the AM/PM marker it carries
                stays beside its own clock, and the join is the catalog's, so a
                right-to-left reader gets the pair in that language's order
                instead of one reversed run. */}
            <Text variant="caption" className="tabular-nums">
              {t('common.timeRange', {
                start: isolateBidiText(formatClockTime(windowStart, i18n.language)),
                end: isolateBidiText(formatClockTime(windowEnd, i18n.language)),
              })}
            </Text>
          </View>
          <View className="flex-row items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              testID="org-request-logs-open-filters"
              accessibilityLabel={
                hasActiveFilters
                  ? t('organization.requestLogs.filters.openWithCount', {
                      filterCount: activeFilters.length,
                    })
                  : t('organization.requestLogs.filters.open')
              }
              onPress={() => {
                setFiltersOpen(true);
              }}
            >
              <Text>
                {hasActiveFilters
                  ? t('organization.requestLogs.filters.openWithCount', {
                      filterCount: activeFilters.length,
                    })
                  : t('organization.requestLogs.filters.open')}
              </Text>
            </Button>
            {hasActiveFilters ? (
              <Button
                variant="ghost"
                size="sm"
                testID="org-request-logs-clear-filters"
                onPress={clearFilters}
              >
                <Text>{t('common.clearFilters')}</Text>
              </Button>
            ) : null}
          </View>
          {activeFilters.length > 0 ? (
            <View
              className="flex-row flex-wrap items-center gap-2"
              accessibilityLabel={t('usage.filters.activeFilters')}
            >
              {activeFilters.map(filter => {
                const label = filterChipLabel(filter);
                return (
                  <Button
                    key={filter.field}
                    variant="secondary"
                    size="sm"
                    testID={`org-request-logs-filter-chip-${filter.field}`}
                    accessibilityLabel={t('usage.filters.removeFilter', { filter: label })}
                    onPress={() => {
                      removeFilter(filter.field);
                    }}
                  >
                    <Text numberOfLines={1}>{label}</Text>
                    <X size={14} color={colors.secondaryForeground} />
                  </Button>
                );
              })}
            </View>
          ) : null}
          {/* A step with no further hour is still readable: it takes the muted
              fill and ink at full strength, where the outline variant would halve
              both into the page. */}
          <View className="flex-row gap-2">
            <Button
              variant="outline"
              size="sm"
              className={cn('flex-1', !canStepOlder && 'bg-muted opacity-100')}
              disabled={!canStepOlder}
              onPress={() => {
                setWindowEndMs(current => current - WINDOW_MS);
              }}
              accessibilityLabel={t('organization.requestLogs.older')}
            >
              <DirectionalArrowLeft
                size={16}
                color={canStepOlder ? colors.foreground : mutedDisabledInk}
              />
              <Text className={canStepOlder ? undefined : 'text-muted-foreground'}>
                {t('organization.requestLogs.older')}
              </Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={cn('flex-1', !canStepNewer && 'bg-muted opacity-100')}
              disabled={!canStepNewer}
              onPress={() => {
                setWindowEndMs(current => Math.min(current + WINDOW_MS, anchorMs));
              }}
              accessibilityLabel={t('organization.requestLogs.newer')}
            >
              <Text className={canStepNewer ? undefined : 'text-muted-foreground'}>
                {t('organization.requestLogs.newer')}
              </Text>
              <DirectionalArrowRight
                size={16}
                color={canStepNewer ? colors.foreground : mutedDisabledInk}
              />
            </Button>
          </View>
        </View>
      </View>
      {bodyPulls ? (
        // `flex-grow` lets short content still pull: a content box only as tall
        // as the state cannot be dragged far enough to trigger the gesture. The
        // state draws its own gutter through `inset="gutter"`, so this body
        // adds none.
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName="flex-grow"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {bodyContent}
        </TabScreenScrollView>
      ) : (
        <View className="flex-1" style={sideInsetStyle}>
          {bodyContent}
        </View>
      )}
      <RequestLogFiltersSheet
        visible={filtersOpen}
        onClose={() => {
          setFiltersOpen(false);
        }}
        organizationId={organizationId}
        filters={filters}
        onApply={applyFilters}
      />
    </View>
  );
}
