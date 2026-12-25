/* eslint-disable max-lines -- one screen: the paged list, its state scroller with the refresh band, the chip filter and the push banner share the read state */
import { FlashList } from '@shopify/flash-list';
import { onlineManager, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { toast } from 'sonner-native';

import { NOTIFICATION_HISTORY_RETENTION_DAYS } from '@kilocode/notifications/schemas';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RefreshProgress } from '@/components/ui/refresh-progress';
import { BellOff } from '@/components/ui/icons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FilterChip } from '@/components/ui/filter-chip';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { useAuth } from '@/lib/auth/auth-context';
import { setPendingDeepLink } from '@/lib/deep-link-launch';
import { pendingDeepLinkOptionsForData } from '@/lib/notification-actions';
import {
  NOTIFICATION_HISTORY_FILTERS,
  type NotificationHistoryFilter,
  notificationHistoryFilters,
  notificationHistoryTarget,
} from '@/lib/notification-history';
import { useNotificationMasterGate } from '@/lib/hooks/use-notification-master-gate';
import { isRetiredPushType, RETIRED_PUSH_TYPE_LIST } from '@/lib/retired-push-types';
import { type HistoryRow, HistoryRowView } from '@/components/notification-history-row';
import { useRelativeTimeNow } from '@/lib/hooks/use-now-ticker';
import { useTabBarBottomPadding } from '@/components/tab-screen';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import {
  hasRetentionBudget,
  reconcileFirstPage,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

/** Rows requested per page; the server defaults to the same 30. */
const PAGE_SIZE = 30;

/** Retained pages; the bound refuses the next page rather than dropping the newest. */
const MAX_PAGES = 10;

const listStyle = { flex: 1 } satisfies ViewStyle;

/**
 * A reconnect retry of a cold open asks for page one only. The option is only
 * typed on `queryClient.infiniteQuery`, so it joins the fetch options by spread
 * rather than as a written property.
 */
const FIRST_PAGE_ONLY = { pages: 1 };

/**
 * Space under the list's last element, past the tab bar's own clearance, so the
 * cap notice and the next-page retry sit above the band rather than against it.
 */
const FOOTER_BOTTOM_GAP = 32;

type NotificationHistoryCategory = NotificationHistoryFilter['category'];

/**
 * The pushes this account received, newest first: one row per recorded
 * notification, rendered on the device from the catalog key and params the push
 * carried, filtered by the same categories the settings screen toggles, and
 * opening the destination a push tap opens.
 *
 * The list is independent of the push gate: a user whose pushes are off sees
 * what arrived before they were, with a banner that leads to the switch.
 */
export function NotificationHistoryScreen() {
  const trpc = useTRPC();
  const router = useRouter();
  const colors = useThemeColors();
  const { t } = useTranslation();
  const { hasSession } = useAuth();
  const gate = useNotificationMasterGate();
  const sideInsetStyle = useSideInsetStyle();
  const [category, setCategory] = useState<NotificationHistoryCategory>(null);

  const preferences = useQuery({
    ...trpc.user.getNotificationPreferences.queryOptions(),
    enabled: hasSession,
    // A paused read holds the filter chip skeletons on screen; a settled
    // failure falls back to every chip.
    ...SETTLE_WHILE_OFFLINE,
  });

  const bodyPending = hasSession && (!gate.settled || preferences.isPending);
  const filters = preferences.data
    ? notificationHistoryFilters(preferences.data.capabilities)
    : NOTIFICATION_HISTORY_FILTERS;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('notifications.history.title')}
        showBackButton
        backFallback={PROFILE_TAB_HREF}
      />
      <View className="flex-1" style={sideInsetStyle}>
        {gate.settled && gate.answered && !gate.pushEnabled ? (
          <View className="px-4 pb-3">
            <Card>
              <View className="flex-row items-center gap-2">
                <BellOff size={16} color={colors.mutedForeground} />
                <Text className="flex-1 text-sm">{t('notifications.history.bannerBody')}</Text>
              </View>
              <Button
                variant="outline"
                size="sm"
                onPress={() => {
                  router.push('/(app)/notifications' as Href);
                }}
              >
                <Text>{t('notifications.history.bannerAction')}</Text>
              </Button>
            </Card>
          </View>
        ) : null}

        {bodyPending ? (
          <View className="mb-3 flex-row gap-2 px-4">
            <Skeleton className="h-8 w-16 rounded-full" />
            <Skeleton className="h-8 w-24 rounded-full" />
            <Skeleton className="h-8 w-20 rounded-full" />
          </View>
        ) : (
          // One row that scrolls sideways: every chip keeps its whole face and
          // the row's own gutter sits at both ends, so the last chip is never
          // clipped by the screen edge and no chip wraps onto a line of its own.
          // A horizontal scroller grows into the column's free height unless it
          // is told not to, which stretched every chip down to the empty state;
          // `grow-0` keeps it one chip tall, and `mb-3` matches the skeleton row.
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityRole="tablist"
            className="mb-3 grow-0"
            contentContainerClassName="items-center gap-2 px-4"
          >
            {filters.map(filter => (
              <FilterChip
                key={filter.category ?? 'all'}
                // `Button` pins `role="button"`; a real role must replace it,
                // because `role` outranks `accessibilityRole`.
                {...tabEntryA11y({ selected: filter.category === category })}
                selected={filter.category === category}
                label={t(filter.labelKey)}
                onPress={() => {
                  setCategory(filter.category);
                }}
              />
            ))}
          </ScrollView>
        )}

        <NotificationHistoryView
          // A category switch remounts the history body so its observer mounts
          // on the new entry and obeys `refetchOnMount: false`; an observer
          // whose key changes in place reads the stale entry through React
          // Query's optional fetch, which re-requests every retained page. The
          // header, banner, chip row and their queries stay mounted above it.
          key={category ?? 'all'}
          category={category}
          hasSession={hasSession}
          bodyPending={bodyPending}
        />
      </View>
    </View>
  );
}

function NotificationHistoryView({
  category,
  hasSession,
  bodyPending,
}: {
  category: NotificationHistoryCategory;
  hasSession: boolean;
  bodyPending: boolean;
}) {
  const trpc = useTRPC();
  const { t } = useTranslation();
  const now = useRelativeTimeNow();
  const queryClient = useQueryClient();
  const paddingBottom = useTabBarBottomPadding();
  const [refreshing, setRefreshing] = useState(false);

  const query = useInfiniteQuery(
    withInfiniteRetention(
      trpc.user.getNotificationHistory.infiniteQueryOptions(
        {
          category: category ?? undefined,
          excludePushTypes: RETIRED_PUSH_TYPE_LIST,
          limit: PAGE_SIZE,
        },
        {
          enabled: hasSession,
          // A cached entry's reopen reads page one through the reconcile
          // effect below, not React Query's mount refetch: on an entry that
          // holds pages, the mount refetch re-requests every retained page (up
          // to the bound), one after another.
          refetchOnMount: false,
          // A newest-first list reaches its retention bound by refusing the
          // next page: `maxPages` alone would drop index 0, which is the newest
          // page.
          getNextPageParam: (lastPage, pages) =>
            hasRetentionBudget(pages.length, MAX_PAGES)
              ? (lastPage.nextCursor ?? undefined)
              : undefined,
          // A paused first load leaves the skeleton on screen with no retry.
          ...SETTLE_WHILE_OFFLINE,
          // Reconnect is owned by the online-manager subscription below, which
          // reconciles page one instead of letting React Query re-request every
          // retained page serially.
          refetchOnReconnect: false,
        }
      ),
      MAX_PAGES
    )
  );

  // Returning to a stale cached screen or category reads the server, and reads
  // one page of it. The helper keeps the retained rows until that page arrives,
  // so a paused or failed refresh never blanks the list into its empty or
  // full-screen error state; a cold open or fresh cache hit is left alone.
  useEffect(() => {
    if (!hasSession) {
      return undefined;
    }
    const key = trpc.user.getNotificationHistory.infiniteQueryKey({
      category: category ?? undefined,
      excludePushTypes: RETIRED_PUSH_TYPE_LIST,
      limit: PAGE_SIZE,
    });
    const entry = queryClient.getQueryCache().find({ queryKey: key, exact: true });
    if (entry?.state.data !== undefined && entry.isStale()) {
      void reconcileFirstPage(queryClient, key);
    }
    return onlineManager.subscribe(online => {
      if (!online) {
        return;
      }
      const current = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      if (current === undefined) {
        return;
      }
      if (current.state.data !== undefined) {
        if (current.isStale()) {
          // A reconnect over retained pages is the same refresh as a reopen:
          // page one replaces the pages only when it arrives, so the rows stay
          // put.
          void reconcileFirstPage(queryClient, key);
        }
        return;
      }
      if (current.state.status !== 'error') {
        // A first load still in flight is left to finish; retrying here would
        // cancel or duplicate the request the screen is already waiting on.
        return;
      }
      const retryFirstPage = async () => {
        try {
          await current.fetch({ ...current.options, ...FIRST_PAGE_ONLY }, { cancelRefetch: false });
        } catch {
          // A failed reconnect keeps the failure surface as it was; the next
          // reconnect or Retry asks again.
        }
      };
      void retryFirstPage();
    });
  }, [category, hasSession, queryClient, trpc]);

  const flatItems = useMemo(
    () => query.data?.pages.flatMap(page => page.items) ?? [],
    [query.data?.pages]
  );
  // `reconcileFirstPage` keeps the retained pages until page one arrives, so
  // the rows a refresh started from stay on screen (and scroll survives) even
  // when the refetch is paused by lost connectivity or fails.
  // A stored page can still hold a row of a kind this build retired; the list
  // never draws one.
  const items = useMemo(
    () => flatItems.filter(row => !isRetiredPushType(row.pushType)),
    [flatItems]
  );
  // A page can be nothing but retired rows. Rather than report an account with
  // no notifications, the list reads on until it has a row to show or the
  // retention window ends.
  const { fetchNextPage, hasNextPage, isFetchNextPageError, isFetchingNextPage } = query;
  const readingOn = items.length === 0 && (hasNextPage || isFetchingNextPage);
  const hasListContent = items.length > 0 || readingOn || isFetchNextPageError;
  useEffect(() => {
    // A failed next page keeps the cursor and clears the fetching flag, so an
    // unguarded read-on would re-request the same page for as long as the list
    // stays empty; the footer's Retry is the single recovery, as `onEndReached`
    // already assumes.
    if (
      !hasSession ||
      items.length > 0 ||
      !hasNextPage ||
      isFetchingNextPage ||
      isFetchNextPageError
    ) {
      return;
    }
    void fetchNextPage();
  }, [
    hasSession,
    fetchNextPage,
    hasNextPage,
    isFetchNextPageError,
    isFetchingNextPage,
    items.length,
  ]);
  // A query that is disabled never leaves `pending`; only a signed-in read can.
  // The push banner and the filter chips both sit above the list, so the list
  // waits for the same reads they do: a row that settles first is pushed down
  // by whichever of them mounts later. The banner is the late one: it mounts
  // when the push gate answers, its height follows the copy and the wrap, so
  // nothing can reserve it in advance.
  const loading = hasSession && !query.isError && (bodyPending || query.isPending);
  const failure = !loading && query.isError && !hasListContent;

  const openRow = useCallback(
    (payload: Record<string, unknown>) => {
      const target = notificationHistoryTarget(payload);
      if (target === null) {
        toast.error(t('notifications.history.openFailed'));
        return;
      }
      // The same slot a notification response fills: the root layout navigates.
      setPendingDeepLink(target.href, 'notification', pendingDeepLinkOptionsForData(target.data));
    },
    [t]
  );

  const renderItem = useCallback(
    ({ item, index }: { item: HistoryRow; index: number }) => (
      <HistoryRowView row={item} now={now} last={index === items.length - 1} onOpen={openRow} />
    ),
    [now, openRow, items.length]
  );

  const handleRefresh = () => {
    void (async () => {
      setRefreshing(true);
      try {
        // A retained page is a keyset window that only stays contiguous with
        // the page above it while page one's newest row is unchanged. Rows that
        // arrived since would move page one's tail past the older pages'
        // cursors, so a refresh collapses the list and reloads from the newest
        // row instead of re-requesting every retained window.
        //
        // Three different keys: the path resets every variant of this read, the
        // infinite key is the entry the list observes, and `getQueryState` only
        // answers an exact key.
        const path = trpc.user.getNotificationHistory.pathKey();
        const key = trpc.user.getNotificationHistory.infiniteQueryKey({
          category: category ?? undefined,
          excludePushTypes: RETIRED_PUSH_TYPE_LIST,
          limit: PAGE_SIZE,
        });
        await reconcileFirstPage(queryClient, path);
        if (queryClient.getQueryState(key)?.status === 'error') {
          toast.error(t('common.couldNotRefresh'));
        }
      } finally {
        setRefreshing(false);
      }
    })();
  };
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />;

  // The page bound, not the server, ends the list: say so.
  const capped = !query.hasNextPage && (query.data?.pages.at(-1)?.nextCursor ?? null) !== null;
  let footer = (
    <View className="px-4" style={{ paddingBottom: paddingBottom + FOOTER_BOTTOM_GAP }}>
      {capped ? (
        <Text variant="muted" className="text-center text-xs">
          {t('notifications.history.capped')}
        </Text>
      ) : null}
    </View>
  );
  if (query.isFetchNextPageError) {
    footer = (
      <View className="px-4" style={{ paddingBottom: paddingBottom + FOOTER_BOTTOM_GAP }}>
        <Button
          variant="ghost"
          onPress={() => {
            void query.fetchNextPage();
          }}
        >
          <Text>{t('common.retryLoadingMore')}</Text>
        </Button>
      </View>
    );
  } else if (query.isFetchingNextPage) {
    footer = <RowSkeleton subtitle />;
  }

  return (
    <View className="mt-3 flex-1">
      {loading ? (
        <View>
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
        </View>
      ) : null}

      {failure || (!loading && !hasListContent) ? (
        // A state's stack outgrows a landscape body, so it scrolls like the
        // list, ends clear of the tab bar, and draws its own refresh band
        // (the app control hides the native spinner under reduced motion).
        <ScrollView
          refreshControl={refreshControl}
          contentContainerStyle={{ paddingBottom: paddingBottom + FOOTER_BOTTOM_GAP }}
        >
          <RefreshProgress refreshControl={refreshControl} />
          {failure ? (
            <QueryError
              placement="top"
              inset="gutter"
              message={t('notifications.history.loadError')}
              onRetry={() => void query.refetch()}
              isRetrying={query.isFetching}
            />
          ) : (
            <EmptyState
              placement="top"
              inset="gutter"
              icon={BellOff}
              title={t(
                category === null
                  ? 'notifications.history.emptyTitle'
                  : 'notifications.history.emptyCategoryTitle'
              )}
              // The retention window describes the whole list, not one
              // category. The count selects the day-noun form: a language
              // whose numeral needs its own case reads it from the family.
              description={
                category === null
                  ? t('notifications.history.emptyBody', {
                      count: NOTIFICATION_HISTORY_RETENTION_DAYS,
                      days: NOTIFICATION_HISTORY_RETENTION_DAYS,
                    })
                  : undefined
              }
            />
          )}
        </ScrollView>
      ) : null}

      {!loading && !failure && hasListContent ? (
        <FlashList<HistoryRow>
          style={listStyle}
          data={items}
          keyExtractor={item => item.id}
          renderItem={renderItem}
          // FlashList adds its own control from this pair; the element
          // below is for the state scrollers that accept one.
          refreshing={refreshing}
          onRefresh={handleRefresh}
          onEndReached={() => {
            // Once the next page has failed, auto-loading re-fires on every
            // content-size change, so recovery waits for the footer's tap.
            if (query.hasNextPage && !query.isFetchingNextPage && !query.isFetchNextPageError) {
              void query.fetchNextPage();
            }
          }}
          onEndReachedThreshold={0.5}
          ListFooterComponent={footer}
        />
      ) : null}
    </View>
  );
}
