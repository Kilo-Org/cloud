/* eslint-disable max-lines -- one screen file owns the window header, filter controls, body states and connected state */
import { DateTimePicker } from '@expo/ui/community/datetime-picker';
import {
  canManageOrganizationBilling,
  REQUEST_LOGS_LIMIT,
} from '@kilocode/app-shared/organizations';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View, type ViewStyle } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { Clock, SlidersHorizontal, X } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import {
  type OrgRequestLogEntry,
  type OrgRequestLogFilters,
  useOrgRequestLogs,
} from '@/lib/hooks/use-org-billing-queries';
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
import {
  canStepOlderTo,
  clampWindowEndMs,
  isWindowAtAnchor,
  mergePickedDate,
  mergePickedTime,
  requestLogDateLocale,
  WINDOW_MS,
} from './request-log-window';
import { RequestLogFiltersSheet } from './request-log-filters-sheet';
import {
  type ActiveRequestLogFilter,
  activeRequestLogFilters,
  clearRequestLogFilters,
  removeRequestLogFilter,
  type RequestLogFilterKey,
  requestLogFilterValueLabelKey,
  requestLogMemberLabelMap,
} from './request-log-filters';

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

const EMPTY_REQUEST_LOG_FILTERS: OrgRequestLogFilters = {};

/**
 * The body one window paints. A window keeps the rows it already holds while a
 * refetch runs, so only a window with no data at all reads as loading or as a
 * failure; every outcome that leaves no rows to show names its own recovery.
 */
export type RequestLogsBody =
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

type DateJumpState =
  | Readonly<{ kind: 'closed' }>
  | Readonly<{ kind: 'ios'; valueMs: number }>
  | Readonly<{ kind: 'android-date' }>
  | Readonly<{ kind: 'android-time'; valueMs: number }>;

type OrganizationRequestLogsViewProps = Readonly<{
  windowEndMs: number;
  anchorMs: number;
  filters: OrgRequestLogFilters;
  memberLabels: ReadonlyMap<string, string>;
  body: RequestLogsBody;
  isFetching: boolean;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  onStepOlder: () => void;
  onStepNewer: () => void;
  onJumpToWindowEnd: (windowEndMs: number) => void;
  onResetToNow: () => void;
  onOpenFilters: () => void;
  onRemoveFilter: (key: RequestLogFilterKey) => void;
  onClearFilters: () => void;
}>;

/**
 * The request-logs screen's visual surface. Kept separate from the connected
 * screen so the design-gate fixture renders real states without a backend.
 */
export function OrganizationRequestLogsView({
  windowEndMs,
  anchorMs,
  filters,
  memberLabels,
  body,
  isFetching,
  onRetry,
  refreshing,
  onRefresh,
  onStepOlder,
  onStepNewer,
  onJumpToWindowEnd,
  onResetToNow,
  onOpenFilters,
  onRemoveFilter,
  onClearFilters,
}: OrganizationRequestLogsViewProps) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const paddingBottom = useTabBarBottomPadding();
  const [dateJump, setDateJump] = useState<DateJumpState>({ kind: 'closed' });
  const activeFilters = useMemo(() => activeRequestLogFilters(filters), [filters]);
  const dateLocale = requestLogDateLocale(i18n.language);

  // `RequestLogRow` is memoized at module scope, so one identity across data
  // updates keeps every unchanged row from re-rendering.
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgRequestLogEntry>) => <RequestLogRow entry={item} />,
    []
  );

  const windowStart = new Date(windowEndMs - WINDOW_MS);
  const windowEnd = new Date(windowEndMs);
  const canStepOlder = canStepOlderTo(windowEndMs - WINDOW_MS, anchorMs);
  const canStepNewer = windowEndMs < anchorMs;
  const showResetToNow = !isWindowAtAnchor(windowEndMs, anchorMs);
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  const filterValueLabel = (filter: ActiveRequestLogFilter): string => {
    const labelKey = requestLogFilterValueLabelKey(filter);
    if (labelKey !== null) {
      return t(labelKey);
    }
    if (filter.key === 'userId') {
      return memberLabels.get(filter.value) ?? isolateLtrBidiText(filter.value);
    }
    return isolateLtrBidiText(filter.value);
  };

  const closeDateJump = () => {
    setDateJump(current => (current.kind === 'closed' ? current : { kind: 'closed' }));
  };

  const jumpToNow = () => {
    closeDateJump();
    onResetToNow();
  };

  const stepOlder = () => {
    closeDateJump();
    onStepOlder();
  };

  const stepNewer = () => {
    closeDateJump();
    onStepNewer();
  };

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
            onRetry={readFailureKindIsRetryable(failure) ? onRetry : undefined}
            isRetrying={isFetching}
          />
        );
      }
      case 'empty': {
        if (activeFilters.length > 0) {
          return (
            <EmptyState
              placement="top"
              inset="gutter"
              compact
              className="pt-6"
              icon={DirectionalLogs}
              title={t('organization.requestLogs.emptyFilteredTitle')}
              description={t('organization.requestLogs.emptyFilteredDescription')}
              action={
                <StateAction icon={X} label={t('common.clearFilters')} onPress={onClearFilters} />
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
      {/* The window the rows below belong to, plus the date/time jump and
          filter controls. The hint states the window's one rule in place, and
          it never changes, so no row moves when a window loads. */}
      <View style={sideInsetStyle}>
        <View className="gap-2 px-4 pt-3">
          <View className="gap-0.5">
            <Text className="text-sm font-medium text-foreground">
              {formatDate(windowStart, dateLocale, WINDOW_DATE)}
            </Text>
            {/* Each time is isolated on its own, so the AM/PM marker it carries
                stays beside its own clock, and the join is the catalog's, so a
                right-to-left reader gets the pair in that language's order
                instead of one reversed run. */}
            <Text variant="caption" className="tabular-nums">
              {t('common.timeRange', {
                start: isolateBidiText(formatClockTime(windowStart, dateLocale)),
                end: isolateBidiText(formatClockTime(windowEnd, dateLocale)),
              })}
            </Text>
          </View>
          {/* A step with no further hour is still readable: it takes the muted
              fill and ink at full strength, where the outline variant would halve
              both into the page. */}
          <View className="flex-row gap-2">
            <Button
              variant="outline"
              size="sm"
              className={cn('flex-1', !canStepOlder && 'bg-muted opacity-100')}
              disabled={!canStepOlder}
              onPress={stepOlder}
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
              onPress={stepNewer}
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
          <View className="flex-row items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="flex-1"
              testID="request-logs-jump-to-time"
              accessibilityLabel={t('organization.requestLogs.jumpToTime')}
              onPress={() => {
                if (Platform.OS === 'ios') {
                  setDateJump({ kind: 'ios', valueMs: windowEndMs });
                } else {
                  setDateJump({ kind: 'android-date' });
                }
              }}
            >
              <Clock size={16} color={colors.foreground} />
              <Text numberOfLines={1}>{t('organization.requestLogs.jumpToTime')}</Text>
            </Button>
            {showResetToNow ? (
              <Button
                variant="ghost"
                size="sm"
                testID="request-logs-jump-to-now"
                accessibilityLabel={t('organization.requestLogs.jumpToNow')}
                onPress={jumpToNow}
              >
                <Text>{t('organization.requestLogs.jumpToNow')}</Text>
              </Button>
            ) : null}
          </View>
          {dateJump.kind === 'ios' ? (
            <View className="gap-2">
              <DateTimePicker
                value={new Date(dateJump.valueMs)}
                mode="datetime"
                display="spinner"
                locale={i18n.language}
                onValueChange={(_event, date) => {
                  setDateJump({ kind: 'ios', valueMs: date.getTime() });
                }}
                onDismiss={() => {
                  setDateJump(current => (current.kind === 'ios' ? { kind: 'closed' } : current));
                }}
              />
              <View className="flex-row gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1"
                  testID="request-logs-date-jump-cancel"
                  onPress={() => {
                    setDateJump({ kind: 'closed' });
                  }}
                >
                  <Text>{t('common.cancel')}</Text>
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  className="flex-1"
                  testID="request-logs-date-jump-apply"
                  onPress={() => {
                    const next = clampWindowEndMs(dateJump.valueMs, anchorMs);
                    setDateJump({ kind: 'closed' });
                    onJumpToWindowEnd(next);
                  }}
                >
                  <Text>{t('common.done')}</Text>
                </Button>
              </View>
            </View>
          ) : null}
          {dateJump.kind === 'android-date' ? (
            <DateTimePicker
              value={new Date(windowEndMs)}
              mode="date"
              display="default"
              locale={i18n.language}
              positiveButton={{ label: t('common.done') }}
              negativeButton={{ label: t('common.cancel') }}
              onValueChange={(_event, date) => {
                setDateJump({ kind: 'android-time', valueMs: mergePickedDate(windowEndMs, date) });
              }}
              onDismiss={() => {
                setDateJump(current =>
                  current.kind === 'android-date' ? { kind: 'closed' } : current
                );
              }}
            />
          ) : null}
          {dateJump.kind === 'android-time' ? (
            <DateTimePicker
              value={new Date(dateJump.valueMs)}
              mode="time"
              display="default"
              locale={i18n.language}
              positiveButton={{ label: t('common.done') }}
              negativeButton={{ label: t('common.cancel') }}
              onValueChange={(_event, date) => {
                const next = clampWindowEndMs(mergePickedTime(dateJump.valueMs, date), anchorMs);
                setDateJump({ kind: 'closed' });
                onJumpToWindowEnd(next);
              }}
              onDismiss={() => {
                setDateJump(current =>
                  current.kind === 'android-time' ? { kind: 'closed' } : current
                );
              }}
            />
          ) : null}
          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              testID="request-logs-open-filters"
              accessibilityLabel={t('organization.requestLogs.filters.open')}
              onPress={onOpenFilters}
            >
              <SlidersHorizontal size={16} color={colors.foreground} />
              <Text>{t('organization.requestLogs.filters.open')}</Text>
            </Button>
            {activeFilters.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                testID="request-logs-clear-filters"
                onPress={onClearFilters}
              >
                <Text>{t('common.clearFilters')}</Text>
              </Button>
            ) : null}
          </View>
          {activeFilters.length > 0 ? (
            <View
              className="flex-row flex-wrap items-center gap-2"
              accessibilityLabel={t('organization.requestLogs.filters.active')}
            >
              {activeFilters.map(filter => {
                const label = `${t(filter.labelKey)}: ${filterValueLabel(filter)}`;
                return (
                  <Button
                    key={filter.key}
                    variant="secondary"
                    size="sm"
                    accessibilityLabel={t('organization.requestLogs.filters.remove', {
                      filter: label,
                    })}
                    testID={`request-log-filter-chip-${filter.key}`}
                    onPress={() => {
                      onRemoveFilter(filter.key);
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
    </View>
  );
}

/**
 * The organization's request logs, read-only.
 *
 * The web page is the same table over `organizations.requestLogs.list`, which
 * answers the newest `REQUEST_LOGS_LIMIT` gateway requests from the shared
 * window before a start time.
 * This screen turns that window into the phone's paging and date/time
 * controls, filters it with the procedure's own filter contract, and keeps the
 * table's fields on each row: time, user, model, provider, cost, input and
 * output tokens, and whether the request used the user's own key.
 *
 * It carries the web page's gate, the billing role, and repeats it to itself
 * because a deep link can reach the screen without the row that opens it.
 */
export function OrganizationRequestLogsScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  // The window's newest end. The anchor is captured once, so "Newer" has a
  // fixed edge to return to instead of sliding with the clock.
  const [anchorMs] = useState(() => Date.now());
  const [windowEndMs, setWindowEndMs] = useState(anchorMs);
  const [filterState, setFilterState] = useState<{
    organizationId: string | null;
    filters: OrgRequestLogFilters;
  }>(() => ({ organizationId, filters: clearRequestLogFilters() }));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const previousOrganizationId = useRef(organizationId);
  const filters =
    filterState.organizationId === organizationId ? filterState.filters : EMPTY_REQUEST_LOG_FILTERS;
  const filtersVisible = filtersOpen && filterState.organizationId === organizationId;
  const allowed = canManageOrganizationBilling(role);
  const logs = useOrgRequestLogs(
    organizationId,
    new Date(windowEndMs).toISOString(),
    allowed,
    filters
  );
  // The screen's own read can be pulled in place, and a failed pull is
  // announced: the inert reduced-motion indicator cannot say it.
  const [refreshing, onRefresh] = useManualRefresh(logs.refetch, t('common.couldNotRefresh'));
  const membersQuery = useOrgWithMembers(
    allowed && filters.userId !== undefined ? organizationId : null
  );
  const memberLabels = useMemo(
    () => requestLogMemberLabelMap(membersQuery.data?.members),
    [membersQuery.data]
  );
  const body = requestLogsBody(logs.data, logs.error);

  useEffect(() => {
    if (previousOrganizationId.current === organizationId) {
      return;
    }
    previousOrganizationId.current = organizationId;
    setFilterState({ organizationId, filters: clearRequestLogFilters() });
    setFiltersOpen(false);
  }, [organizationId]);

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

  return (
    <>
      <OrganizationRequestLogsView
        key={organizationId}
        windowEndMs={windowEndMs}
        anchorMs={anchorMs}
        filters={filters}
        memberLabels={memberLabels}
        body={body}
        isFetching={logs.isFetching}
        onRetry={() => {
          void logs.refetch();
        }}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onStepOlder={() => {
          setWindowEndMs(current => clampWindowEndMs(current - WINDOW_MS, anchorMs));
        }}
        onStepNewer={() => {
          setWindowEndMs(current => clampWindowEndMs(current + WINDOW_MS, anchorMs));
        }}
        onJumpToWindowEnd={next => {
          setWindowEndMs(clampWindowEndMs(next, anchorMs));
        }}
        onResetToNow={() => {
          setWindowEndMs(anchorMs);
        }}
        onOpenFilters={() => {
          setFiltersOpen(true);
        }}
        onRemoveFilter={key => {
          setFilterState(current => ({
            organizationId,
            filters: removeRequestLogFilter(
              current.organizationId === organizationId
                ? current.filters
                : EMPTY_REQUEST_LOG_FILTERS,
              key
            ),
          }));
        }}
        onClearFilters={() => {
          setFilterState({ organizationId, filters: clearRequestLogFilters() });
        }}
      />
      <RequestLogFiltersSheet
        key={organizationId}
        visible={filtersVisible}
        organizationId={organizationId}
        filters={filters}
        onApply={next => {
          setFilterState({ organizationId, filters: next });
          setFiltersOpen(false);
        }}
        onClose={() => {
          setFiltersOpen(false);
        }}
      />
    </>
  );
}
