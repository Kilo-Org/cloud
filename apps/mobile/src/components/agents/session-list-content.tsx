/* eslint-disable max-lines -- Session-list content and its error/empty surfaces are kept together. */
import { FlashList, type FlashListRef, type ListRenderItemInfo } from '@shopify/flash-list';
import { useFocusEffect, useScrollToTop } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { RefreshControl } from '@/components/ui/refresh-control';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { useTranslation } from 'react-i18next';
import { useStyleSideInsets } from '@/lib/screen-insets';

import { RowsRefreshControl } from '@/components/agents/rows-refresh-control';
import { BodyEmpty } from '@/components/agents/session-list-body-empty';
import { StateAction } from '@/components/empty-state';
import { Plus, SlidersHorizontal, X } from '@/components/ui/icons';
import {
  selectSessionListBodyModel,
  type SessionListClearAction,
} from '@/components/agents/session-list-body-model';
import { selectSessionListContentSurface } from '@/components/agents/session-list-content-surface';
import {
  type SessionSection,
  sessionSectionAccessibilityLabel,
} from '@/components/agents/session-list-helpers';
import { SessionListRefreshStatus } from '@/components/agents/session-list-refresh-status';
import {
  flattenSessionSections,
  type SessionListRow,
  skeletonSessionRows,
} from '@/components/agents/session-list-rows';
import { shouldResetScrollOnCommittedQuery } from '@/components/agents/session-list-scroll-reset';
import { SessionListSectionHeader } from '@/components/agents/session-list-section-header';
import {
  SessionRowSkeleton,
  SessionSectionHeaderSkeleton,
} from '@/components/agents/session-list-skeleton-rows';
import { StoredSessionRow } from '@/components/agents/session-row';
import { usePullRefresh } from '@/components/agents/use-pull-refresh';
import { QueryError } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { requestA11yFocus } from '@/lib/a11y/announce';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { SESSION_LIST_SORT } from '@/lib/agent-session-sort';
import { EMPTY_STRING_SET, stabilizeStringSet } from '@/lib/stable-string-set';
import { useSessionMutations } from '@/lib/hooks/use-session-mutations';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { getRevisionSnapshot } from '@/lib/session-attention';
import { useEffectiveTabBarHeight } from '@/lib/tab-bar-clearance';

const REFRESH_STATUS_BAND_HEIGHT = 20;

type AgentSessionListContentProps = {
  /** Post-deletion focus anchor: the screen's always-mounted search input. */
  searchInputRef: Parameters<typeof requestA11yFocus>[0];
  sections: SessionSection[];
  activeSessionIds: ReadonlySet<string>;
  hasAnySessions: boolean;
  isLoading: boolean;
  /** Body-driving error flag — a search failure (when searching) OR a
   * stored/history failure. */
  isError: boolean;
  /**
   * True when the stored query delivered rows since this screen mounted. A
   * failed stored load with only rows cached from an earlier mount shows the
   * retryable full-screen error; rows delivered this mount keep rendering.
   */
  hasFreshHistory: boolean;
  isFetchingNextPage: boolean;
  /**
   * The last next-page request failed. The loaded rows stay, and the list
   * footer carries the retryable line with its Retry action, so the end of the
   * list never reads as the end of the history.
   */
  isFetchNextPageError: boolean;
  /** The retention bound ended the list while the server still had older rows. */
  isRetentionLimited: boolean;
  onRetryNextPage: () => void;
  refetch: () => Promise<void>;
  onRetry: () => void;
  onEndReached: () => void;
  onSessionPress: (sessionId: string, organizationId?: string | null, title?: string) => void;
  /**
   * Count of refreshes the screen settled outside the pull lifecycle (focus
   * return, app foreground). When it advances, a standing pull failure is
   * stale — the list was just refreshed — so the gesture failure line retires
   * while the query error state keeps owning persistent failures.
   */
  nonPullRefreshes: number;
  hasActiveQuery: boolean;
  /** A platform or project filter narrows the list, so it can cause an empty body. */
  hasActiveFilters: boolean;
  isSearching: boolean;
  /** True while the driving query fetches — the error body's retry in flight. */
  isRetrying: boolean;
  /** The driving read is paused (offline) with nothing of its own to show. */
  isPaused: boolean;
  /** Re-issues the paused read; it resolves only after reconnect, so it is not awaited. */
  onRetryPaused: () => void;
  /** Committed (debounced) search query — scroll-to-top fires when this value changes. */
  searchQuery: string;
  /** Retires exactly the narrowing input the pressed clear control names. */
  onClearAction: (action: SessionListClearAction) => void;
  /** The no-history body's next step: open the new-session composer. */
  onCreateSession: () => void;
};

export function AgentSessionListContent({
  searchInputRef,
  sections,
  activeSessionIds,
  hasAnySessions,
  isLoading,
  isError,
  hasFreshHistory,
  isFetchingNextPage,
  isFetchNextPageError,
  isRetentionLimited,
  onRetryNextPage,
  refetch,
  onRetry,
  onEndReached,
  onSessionPress,
  nonPullRefreshes,
  hasActiveQuery,
  hasActiveFilters,
  isSearching,
  isRetrying,
  isPaused,
  onRetryPaused,
  searchQuery,
  onClearAction,
  onCreateSession,
}: Readonly<AgentSessionListContentProps>) {
  const listRef = useRef<FlashListRef<SessionListRow>>(null);
  useScrollToTop(listRef);

  // Heartbeats can hand the list a fresh Set with identical membership.
  // Stabilizing before `renderItem` captures the set keeps the callback (and
  // each FlashList cell renderer) stable while no row's liveness changed.
  const stableActiveSessionIdsRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const stableActiveSessionIds = stabilizeStringSet(
    stableActiveSessionIdsRef.current,
    activeSessionIds
  );
  stableActiveSessionIdsRef.current = stableActiveSessionIds;

  // Scroll to top on committed-query change only. Skip the initial mount
  // (offset is already 0). Must not fire on focus refetch, attention
  // revision, sort remount, pagination, pull-to-refresh, or section-data
  // identity changes with an unchanged query.
  const prevSearchQueryRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevSearchQueryRef.current;
    prevSearchQueryRef.current = searchQuery;
    if (!shouldResetScrollOnCommittedQuery(prev, searchQuery)) {
      return;
    }
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [searchQuery]);

  const colors = useThemeColors();
  const { t } = useTranslation();
  const { left, right } = useStyleSideInsets();
  // The tabs layout's width-aware label decision rides along, so the list
  // clearance tracks the bar height the layout actually renders.
  const tabBarHeight = useEffectiveTabBarHeight();
  const { deleteSession, renameSession } = useSessionMutations();
  // The stored refetch resolves void: a pull failure surfaces through the
  // query error state (showInlineError below), so a settlement is always
  // "accepted" here. Only the feedback budget can fail a history pull.
  const pullStartedFromHistoryError = useRef(false);
  const pull = usePullRefresh(async () => {
    await refetch();
    return true;
  });
  const { markSettled } = pull;
  const pullBusy = pull.refreshing || pull.busy;
  // Preserve the full-screen error during a pull only when the pull began there;
  // an empty-history pull must keep its empty state while the refresh is pending.
  const errorPullBusy = pullStartedFromHistoryError.current && pullBusy;
  const errorPullFailed = pullStartedFromHistoryError.current && pull.failed;
  const handlePullRetry = () => {
    pull.startRetry();
  };
  // The screen refreshes outside the pull lifecycle (focus return, app
  // foreground). When one settles, a standing pull failure is stale — the
  // list was just refreshed — so retire the gesture failure line. The
  // query-driven error (showInlineError below) still owns persistent
  // failures and auto-clears on recovery, as it did before the pull state.
  useEffect(() => {
    markSettled();
  }, [nonPullRefreshes, markSettled]);

  // The tab bar is an absolutely-positioned overlay, so scrollable content
  // must clear it or the last rows are stuck underneath it. The top padding
  // holds the refresh status band at rest; scrolled rows pass under it.
  const contentInsetStyle = useMemo(
    () => ({ paddingTop: REFRESH_STATUS_BAND_HEIGHT, paddingBottom: tabBarHeight }),
    [tabBarHeight]
  );

  // The landscape side insets keep row text clear of the sensor housing
  // (portrait insets are 0, keeping the geometry unchanged). They live on a
  // wrapper around the list rather than on `contentContainerStyle`.
  const landscapeSideInsetStyle = useMemo(
    () => ({ paddingLeft: left, paddingRight: right }),
    [left, right]
  );

  // Pure body decision — see `session-list-body-model.ts`.
  const bodyModel = selectSessionListBodyModel({
    hasHistoryContent: sections.length > 0,
    isSearching,
    hasActiveFilters,
    isError,
  });

  const surface = selectSessionListContentSurface({
    isLoading,
    isPaused,
    isError: isError || errorPullFailed,
    isRetrying: isRetrying || errorPullBusy,
    hasAnySessions,
    hasHistoryContent: sections.length > 0,
    hasActiveQuery,
    hasFreshHistory,
  });
  // Preserve the surface the pull began on: starting a pull from the
  // full-screen error must keep that error while the pull is busy and after
  // it fails, while pulls from any other surface never preserve it.
  const handleRefresh = () => {
    pullStartedFromHistoryError.current = surface.kind === 'full-screen-error';
    pull.startPull();
  };

  // One control per active narrowing input, each naming exactly what it clears.
  // A search and a filter can both hide the session, so the body would otherwise
  // leave the hidden cause in place behind a label naming the other one.
  const clearActions = useMemo(() => {
    const actions =
      bodyModel.kind === 'filtered-empty' || bodyModel.kind === 'query-error-empty'
        ? bodyModel.clearActions
        : [];
    if (actions.length === 0) {
      return null;
    }
    return (
      <View className="flex-row flex-wrap items-center justify-center gap-2">
        {actions.map(action => (
          <StateAction
            key={action}
            label={action === 'clear-search' ? t('common.clearSearch') : t('common.clearFilters')}
            icon={action === 'clear-search' ? X : SlidersHorizontal}
            testID={action === 'clear-search' ? 'session-clear-search' : 'session-clear-filters'}
            onPress={() => {
              onClearAction(action);
            }}
          />
        ))}
      </View>
    );
  }, [bodyModel, onClearAction, t]);

  // The no-history body's next step. It opens the same composer the Agents
  // tab's "New session" action does, so an empty history never dead-ends at a
  // message.
  const createSessionAction = (
    <StateAction label={t('common.newSession')} icon={Plus} onPress={onCreateSession} />
  );

  // Each row re-reads the ack store through its own `useSyncExternalStore`
  // subscription (`useSessionAttentionRevision`). The snapshot taken when the
  // tab regains focus passes back down as `extraData`, so visible cells
  // re-render on return without remounting the list — preserving scroll.
  const [attentionFocusRevision, setAttentionFocusRevision] = useState(getRevisionSnapshot);
  useFocusEffect(
    useCallback(() => {
      setAttentionFocusRevision(getRevisionSnapshot());
    }, [])
  );

  // Screen-reader status for the in-flight pull on the non-list surfaces:
  // those already carry their own Retry (QueryError / BodyEmpty), so the pull
  // only announces Updating here (same contract as the live Agents tab). The
  // rows surface renders the visible reserved status line instead.
  const updatingStatus = pullBusy ? (
    <AccessibleStatus
      message={t('agents.sessionList.updating')}
      tone="status"
      className="absolute size-px overflow-hidden"
    />
  ) : null;
  // The rows list starts at the FlashList's top edge, where Android's floating
  // indicator would rest on the first row's text (device defect uxs1):
  // `RowsRefreshControl` carries the platform rule that keeps it off the rows.
  const refreshControl = <RefreshControl refreshing={pull.refreshing} onRefresh={handleRefresh} />;
  const rowsControl = <RowsRefreshControl refreshing={pull.refreshing} onRefresh={handleRefresh} />;

  // Flatten the date sections into a single row array for the recycling list.
  // While the first page loads with nothing to show, reserved skeleton rows
  // render in the data itself — not `ListEmptyComponent`: FlashList
  // mis-lays-out the empty → populated transition (one stray row over a blank
  // gap until a later commit), while a populated →
  // populated swap reuses the reserved space in place. The `sections.length`
  // guard keeps the old `ListEmptyComponent` semantics: rows already on
  // screen (e.g. stale search results while a new query is pending) are never
  // overwritten by skeletons. Memoized so pagination, refresh, and focus
  // re-renders keep the same array identity while `sections` is unchanged.
  const showLoadingSkeletons =
    surface.kind === 'session-list' && surface.listEmpty === 'loading-skeletons';
  const rows = useMemo(
    () =>
      showLoadingSkeletons && sections.length === 0
        ? skeletonSessionRows()
        : flattenSessionSections(sections),
    [showLoadingSkeletons, sections]
  );

  // Pagination is user-driven. A programmatic page-one reset (the foreground,
  // focus and pull reconciles) empties the retained pages, so the list shrinks
  // under the viewport once the new page one lands, and FlashList reports that
  // shrink as an end-reach. Honoring it re-fetched one page per retained page
  // around a foreground transition instead of the single page the reconcile
  // re-issued (device defect e2). A shrink therefore parks pagination until the
  // next user drag; a query change that resets the list parks it too, and the
  // drag the user makes to browse resumes it.
  const paginationParkedRef = useRef(false);
  const previousRowCountRef = useRef(rows.length);
  useEffect(() => {
    if (rows.length < previousRowCountRef.current) {
      paginationParkedRef.current = true;
    }
    previousRowCountRef.current = rows.length;
  }, [rows.length]);
  // FlashList reports the end once per data change, so the end-reach the shrink
  // produces is not followed by another one on its own. Hold it while parked and
  // replay it when the user's movement lifts the park: a list whose rows fit the
  // viewport never reaches the end again, so without the replay it would stay
  // parked for good and never load older sessions.
  const parkedEndReachRef = useRef(false);
  const handleEndReached = useCallback(() => {
    if (paginationParkedRef.current) {
      parkedEndReachRef.current = true;
      return;
    }
    onEndReached();
  }, [onEndReached]);
  // The park must be released by the user's own movement, and `onScrollBeginDrag`
  // only fires when the list can scroll: a shrink that leaves fewer rows than
  // fill the viewport (a filter or search change, or a reconcile collapsing the
  // list to page one) has nothing to scroll, so a drag never opened the park and
  // `hasNextPage` stayed true behind it. `onTouchMove` is the finger's own
  // movement, which a viewport-fitting list still reports; the PR-review diff
  // file list wires the same two events for the same reason.
  const releasePaginationPark = useCallback(() => {
    if (!paginationParkedRef.current) {
      return;
    }
    paginationParkedRef.current = false;
    if (parkedEndReachRef.current) {
      parkedEndReachRef.current = false;
      onEndReached();
    }
  }, [onEndReached]);

  // A failed next page keeps every loaded row and says so at the end of the
  // list: the spinner alone ended the list silently, so the last loaded row
  // read as the end of the history. The retention bound is a third ending, and
  // a list that stopped at it says so instead of ending silently like a
  // complete history. The retry calls `fetchNextPage`, and the end-reach gate
  // stops re-firing while this line stands (see `shouldLoadMoreSessions`); a
  // failed or in-flight next page owns the footer ahead of the bound.
  let listFooter: ReactNode = null;
  if (isFetchNextPageError) {
    listFooter = (
      <View className="items-center gap-3 px-4 py-4">
        <Text variant="muted" className="text-center text-xs">
          {t('common.couldNotLoadMore')}
        </Text>
        <Button
          variant="outline"
          size="sm"
          className={STATE_ACTION_CLASS}
          onPress={onRetryNextPage}
          loading={isFetchingNextPage}
          accessibilityLabel={t('common.retry')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      </View>
    );
  } else if (isFetchingNextPage) {
    listFooter = (
      <View className="py-4">
        <ActivityIndicator color={colors.mutedForeground} />
      </View>
    );
  } else if (isRetentionLimited) {
    listFooter = (
      <View className="items-center gap-3 px-4 py-4">
        <Text variant="muted" className="text-center text-xs">
          {t('agents.sessionList.retentionLimit')}
        </Text>
      </View>
    );
  }

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<SessionListRow>) => {
      // The reserved cold-open slots are separate list items in the stored
      // list's own shape — a date-header placeholder, then one cell per session
      // placeholder — so each is measured at its real height and the rows swap
      // into the reserved space without a jump.
      if (item.kind === 'section-header-skeleton') {
        return <SessionSectionHeaderSkeleton />;
      }
      if (item.kind === 'skeleton') {
        return <SessionRowSkeleton />;
      }
      if (item.kind === 'section-header') {
        return (
          <SessionListSectionHeader
            title={item.title}
            count={item.count}
            accessibilityLabel={sessionSectionAccessibilityLabel(item.title, item.count)}
          />
        );
      }
      return (
        <StoredSessionRow
          session={item.session}
          sortBy={SESSION_LIST_SORT}
          sectionTitle={item.sectionTitle}
          timeZone={item.timeZone}
          todayIndex={item.todayIndex}
          live={stableActiveSessionIds.has(item.session.session_id)}
          metaWhileLive
          onPress={() => {
            onSessionPress(
              item.session.session_id,
              item.session.organization_id,
              item.session.title ?? undefined
            );
          }}
          onDelete={() => {
            deleteSession(item.session.session_id, () => {
              requestA11yFocus(searchInputRef);
            });
          }}
          onRename={newTitle => {
            renameSession(item.session.session_id, newTitle);
          }}
        />
      );
    },
    [stableActiveSessionIds, onSessionPress, deleteSession, renameSession, searchInputRef]
  );

  const keyExtractor = useCallback((row: SessionListRow) => row.key, []);

  const getItemType = useCallback((row: SessionListRow) => row.kind, []);

  // Full-screen error only when there is nothing this screen loaded to fall
  // back on — a background refetch/search failure with rows already delivered
  // to this mount (keepPreviousData) must never blank out what's already
  // rendered. Rows cached by an earlier mount do not count as a fallback: a
  // fresh open whose own load failed shows the retryable error instead of
  // presenting them as loaded (see `selectSessionListContentSurface`).
  // Gated on !isLoading so a cold-open load never flashes this surface.
  //
  // None of these bodies carries an entering animation. An entering fade holds
  // the view at its start value until the animation runs, and a body mounted
  // during a screen transition can miss that run: its whole area then stays
  // invisible, which reads as the blank body this screen must never show.
  if (surface.kind === 'full-screen-error') {
    return (
      <View className="flex-1">
        {updatingStatus}
        <QueryError
          message={t('common.couldNotLoadSessions')}
          onRetry={onRetry}
          isRetrying={isRetrying || errorPullBusy}
          refreshControl={refreshControl}
        />
      </View>
    );
  }

  // A paused read (offline) never settles: the offline card takes the surface
  // with its own Retry instead of skeletons that never land or a list that
  // hides the search. It takes no pull — a refresh there could not settle.
  if (surface.kind === 'offline') {
    return (
      <View className="flex-1">
        {updatingStatus}
        <QueryError variant="offline" onRetry={onRetryPaused} />
      </View>
    );
  }

  // No stored rows and no active query: render the history-empty body with its
  // new-session action full-screen. The surface selector gates this on !isLoading
  // so a cold open with an empty cache does not flash before queries settle.
  if (surface.kind === 'history-empty') {
    return (
      <View className="flex-1">
        {updatingStatus}
        <BodyEmpty
          kind="no-past-sessions"
          isSearching={isSearching}
          hasActiveFilters={hasActiveFilters}
          createSessionAction={createSessionAction}
          onRetry={onRetry}
          refreshControl={refreshControl}
        />
      </View>
    );
  }

  // Single FlashList render site. The loading phase renders reserved skeleton
  // rows in the data itself (see `rows` above); the non-loading empty bodies
  // early-return above, so the list never needs a `ListEmptyComponent` — the
  // FlashList empty → populated transition is what mis-lays-out the swap.
  if (surface.listEmpty === 'body-empty' && bodyModel.kind !== 'render-list') {
    return (
      <View className="flex-1">
        {updatingStatus}
        <BodyEmpty
          kind={bodyModel.kind}
          isSearching={isSearching}
          hasActiveFilters={hasActiveFilters}
          clearActions={clearActions}
          isRetrying={isRetrying}
          onRetry={onRetry}
          refreshControl={refreshControl}
        />
      </View>
    );
  }

  // No entering fade on the list surface: the loading skeletons are the
  // reserved space and must paint at full opacity from the first frame — a
  // 200ms fade reads as a blank list area on a fast cold open (the skeleton
  // phase would live entirely inside the fade). The skeleton → rows swap is
  // a same-pitch data update inside the mounted list.
  return (
    <View className="flex-1">
      {/* The band floats over the list's top padding, so the in-flight
          spinner and the failure line never push the rows down (device defect
          uxs1) and scrolled rows run up to the header instead of stopping
          under an empty strip. */}
      <View className="absolute left-[22px] right-[22px] top-0 z-10" pointerEvents="box-none">
        <SessionListRefreshStatus
          busy={pullBusy}
          failed={pull.failed || bodyModel.showInlineError}
          onRetry={handlePullRetry}
          className="bg-background"
        />
      </View>
      <View className="flex-1" style={landscapeSideInsetStyle}>
        <FlashList<SessionListRow>
          ref={listRef}
          data={rows}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          getItemType={getItemType}
          extraData={attentionFocusRevision}
          ListFooterComponent={listFooter}
          contentContainerStyle={contentInsetStyle}
          // The search field above this list holds the keyboard while results
          // are filtered. With the platform default the list claims that touch
          // and only closes the keyboard, so a result needed two taps; with
          // this value the row's own press runs and the list still follows a
          // drag (see `keyboardDismissMode`).
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.5}
          onScrollBeginDrag={releasePaginationPark}
          onTouchMove={releasePaginationPark}
          refreshControl={rowsControl}
          maintainVisibleContentPosition={{ autoscrollToTopThreshold: 10 }}
        />
      </View>
    </View>
  );
}
