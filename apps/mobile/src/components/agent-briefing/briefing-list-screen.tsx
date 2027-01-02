import { FlashList } from '@shopify/flash-list';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { BriefingScorecard } from './briefing-card';
import { BriefingFilterControls } from './briefing-filter-controls';
import { BriefingPeriodLabel } from './briefing-period-label';
import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { Newspaper, Settings } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  BRIEFING_PATH,
  useBriefingAccess,
  useBriefingDismissals,
  useBriefingInvalidation,
  useBriefingPreferences,
} from '@/lib/agent-briefing';
import { briefingAccessDenied, selectBriefingListPhase } from '@/lib/agent-briefing-state';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useBriefingListFilters } from '@/lib/hooks/use-briefing-list-filters';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useRouteFocused } from '@/lib/navigation/route-focus';
import {
  hasRetentionBudget,
  reconcileFirstPage,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { encodeRouteSegment } from '@/lib/route-params';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { useTRPC } from '@/lib/trpc';

export function BriefingListScreen() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const access = useBriefingAccess();
  const offline = useOfflineBannerState();
  const routeFocused = useRouteFocused();
  const { history, setHistory, organizationId, setOrganizationId } = useBriefingListFilters();
  const memberships = useOrganizationsList();
  const dismissals = useBriefingDismissals();
  const preferences = useBriefingPreferences();
  const noEnabledContexts =
    !history &&
    !briefingAccessDenied(preferences.error) &&
    preferences.data?.contexts
      .filter(item => access.canRead(item.context.organizationId))
      .every(item => !item.enabled);
  let emptyLabel = 'agentBriefing.empty';
  if (history) {
    emptyLabel = 'agentBriefing.emptyHistory';
  } else if (noEnabledContexts) {
    emptyLabel = 'agentBriefing.noEnabledContexts';
  }
  let scope: 'all' | 'personal' | 'organization' = 'organization';
  if (organizationId === undefined) {
    scope = 'all';
  } else if (organizationId === null) {
    scope = 'personal';
  }
  const listOptions = useMemo(
    () =>
      withInfiniteRetention(
        trpc.agentBriefing.list.infiniteQueryOptions(
          {
            currentOnly: !history,
            limit: 30,
            scope,
            organizationId: organizationId ?? undefined,
          },
          {
            // A newest-first list reaches its retention bound by refusing the
            // next page: `maxPages` alone would drop index 0, which is the
            // newest page.
            getNextPageParam: (lastPage, pages) =>
              hasRetentionBudget(pages.length) ? (lastPage.nextCursor ?? undefined) : undefined,
          }
        )
      ),
    [history, organizationId, scope, trpc]
  );
  const query = useInfiniteQuery({
    ...listOptions,
    enabled: access.enabled,
  });
  const reconcileList = useCallback(
    () => reconcileFirstPage(queryClient, trpc.agentBriefing.list.pathFilter().queryKey),
    [queryClient, trpc]
  );
  // The list does not poll: an infinite-query refetch re-requests every loaded
  // page. Refresh only page one when the route regains focus, keeping the
  // retained pages on screen until it arrives.
  const wasRouteFocused = useRef(routeFocused);
  useEffect(() => {
    const regainedFocus = !wasRouteFocused.current && routeFocused;
    wasRouteFocused.current = routeFocused;
    if (!regainedFocus || !access.enabled || offline) {
      return;
    }
    void reconcileList();
  }, [access.enabled, offline, reconcileList, routeFocused]);
  const refreshList = useCallback(async () => {
    await reconcileList();
    return {
      // The reconcile refreshes every filtered entry under the path prefix, but
      // the pull reports the outcome of the list on screen: its cache entry is
      // keyed by the input, not by the bare path prefix.
      isError: queryClient.getQueryState(listOptions.queryKey)?.status === 'error',
    };
  }, [listOptions, queryClient, reconcileList]);
  const [refreshing, onRefresh] = useManualRefresh(refreshList, t('common.couldNotRefresh'));
  useBriefingInvalidation(query.error);
  const reports = briefingAccessDenied(query.error)
    ? []
    : (query.data?.pages.flatMap(page => page.reports) ?? []).filter(report =>
        access.canRead(report.context.organizationId)
      );
  const phase = selectBriefingListPhase({
    hasReports: reports.length > 0,
    offline,
    isPending: query.isPending,
    isError: query.isError,
    accessDenied: briefingAccessDenied(query.error),
  });
  // The empty state's own button is the settings entry point while it is on screen,
  // so the header carries the action only in the states that button does not cover.
  const emptySettingsAction = noEnabledContexts === true && phase === 'empty';
  // The hint explains an empty list of an enabled brief. With no context enabled
  // the list is empty for a different reason, and the settings action is that
  // reason's way out, so claiming a scheduled brief would have activity here
  // would be wrong.
  const emptyDescription =
    phase === 'empty' && !emptySettingsAction
      ? t(history ? 'agentBriefing.historyHint' : 'agentBriefing.emptyHint')
      : undefined;
  const pages = query.data?.pages;
  const capped =
    pages !== undefined && stoppedAtRetentionBound(pages.length, pages.at(-1)?.nextCursor != null);
  let footer = capped ? (
    <View className="h-8 items-center justify-center px-4">
      <Text variant="caption">{t('agentBriefing.capped')}</Text>
    </View>
  ) : (
    <View className="h-8" />
  );
  if (query.isFetchNextPageError) {
    footer = (
      <Button
        variant="ghost"
        onPress={() => {
          void query.fetchNextPage();
        }}
      >
        <Text>{t('common.retryLoadingMore')}</Text>
      </Button>
    );
  } else if (query.isFetchingNextPage) {
    footer = <Skeleton className="mx-4 h-20 rounded-xl" />;
  }
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentBriefing.title')}
        showBackButton
        backFallback={'/(app)/(tabs)/(0_home)' as Href}
        headerRight={
          emptySettingsAction ? undefined : (
            <IconButton
              accessibilityLabel={t('agentBriefing.settings')}
              onPress={() => {
                router.push(`${BRIEFING_PATH}/settings` as Href);
              }}
            >
              <Settings size={20} color={colors.mutedForeground} />
            </IconButton>
          )
        }
      />
      <View className="flex-1" style={sideInsetStyle}>
        <View className="gap-3 px-4 pt-3 pb-3">
          <BriefingFilterControls
            history={history}
            onSelectHistory={setHistory}
            organizationId={organizationId}
            organizations={
              memberships.data?.filter(org => access.canRead(org.organizationId)) ?? []
            }
            onSelectOrganization={setOrganizationId}
          />
          {/* The empty state carries the hint when it prints one, so the same
              sentence is not shown twice on one screen. */}
          {emptyDescription === undefined ? (
            <Text variant="caption">
              {t(history ? 'agentBriefing.historyHint' : 'agentBriefing.allContexts')}
            </Text>
          ) : null}
          {phase === 'ready' && (offline || query.isError) ? (
            <Text variant="caption">
              {t(offline ? 'agentBriefing.offline' : 'agentBriefing.cached')}
            </Text>
          ) : null}
        </View>
        {phase === 'loading' && (
          <View className="gap-3 px-4">
            <Skeleton className="h-48 rounded-xl" />
            <Skeleton className="h-48 rounded-xl" />
          </View>
        )}
        {/* Connectivity pauses the first fetch instead of failing it, so the screen
            says what it is waiting for and leaves recovery to the reconnect. */}
        {phase === 'offline' && <QueryError variant="offline" title={t('offline.noInternet')} />}
        {/* The server rejected this account's access, which no retry can change. */}
        {phase === 'denied' && <QueryError variant="permission" />}
        {phase === 'failed' && (
          <QueryError
            title={t('agentBriefing.loadError')}
            onRetry={() => {
              void reconcileList();
            }}
          />
        )}
        {/* The empty state rides in the list so it sits under the controls it
            follows and keeps the list's pull-to-refresh gesture. */}
        {(phase === 'empty' || phase === 'ready') && (
          <FlashList
            data={reports}
            keyExtractor={report => report.id}
            refreshing={refreshing}
            onRefresh={onRefresh}
            ListEmptyComponent={
              <EmptyState
                placement="top"
                inset="gutter"
                icon={Newspaper}
                title={t(emptyLabel)}
                description={emptyDescription}
                action={
                  emptySettingsAction ? (
                    <StateAction
                      label={t('agentBriefing.settings')}
                      icon={Settings}
                      onPress={() => {
                        router.push(`${BRIEFING_PATH}/settings` as Href);
                      }}
                    />
                  ) : undefined
                }
              />
            }
            onEndReached={() => {
              // Once the next page has failed, auto-loading re-fires on every
              // content-size change (the footer grows/shrinks as the fetch flips
              // between loading and error), so the retry footer never settles.
              // Leave recovery to the retry tap until a fetch succeeds.
              if (query.hasNextPage && !query.isFetchingNextPage && !query.isFetchNextPageError) {
                void query.fetchNextPage();
              }
            }}
            renderItem={({ item }) => (
              <Pressable
                className="mx-4 mb-3 active:opacity-70"
                accessibilityRole="button"
                onPress={() => {
                  router.push(`${BRIEFING_PATH}/${encodeRouteSegment(item.id)}` as Href);
                }}
              >
                <Card>
                  <View className="gap-1">
                    <Text>
                      {item.context.organizationId === null
                        ? t('common.personal')
                        : item.context.name}
                    </Text>
                    <BriefingPeriodLabel report={item} />
                    {item.dismissedAt ||
                    dismissals.data?.some(entry => entry.reportId === item.id) ? (
                      <Text variant="caption">{t('common.dismissed')}</Text>
                    ) : null}
                  </View>
                  <BriefingScorecard report={item} />
                </Card>
              </Pressable>
            )}
            ListFooterComponent={footer}
          />
        )}
      </View>
    </View>
  );
}
