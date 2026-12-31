/**
 * The Cloud Agent triggers list: the caller's own triggers, or an
 * organization's when the route names one.
 *
 * Every row is one trigger: what it is called, what fires it, the URL an
 * inbound call posts to, and the switch that pauses it. Opening a row is the
 * way into its configuration and its deliveries.
 */

import { FlashList } from '@shopify/flash-list';
import { useQueryClient } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';

import { TriggersListFooter } from '@/components/cloud-triggers/triggers-list-footer';
import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TAB_SCREEN_TRAILING_GAP, useTabScreenFrame } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Copy, Plus, Workflow } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS, TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { copyWebhookUrl } from '@/lib/cloud-triggers/copy-webhook-url';
import { type CloudTriggerListRow } from '@/lib/cloud-triggers/trigger-draft';
import {
  triggerListInput,
  useCloudTriggers,
  useTriggerMutations,
} from '@/lib/cloud-triggers/use-cloud-triggers';
import {
  isTriggerListRetentionLimited,
  triggerListRows,
} from '@/lib/cloud-triggers/trigger-list-pages';
import { triggerCreateHref, triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { SCREEN_GUTTER_DP } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useInfiniteRetentionRefresh } from '@/lib/hooks/use-infinite-retention-refresh';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

const SKELETON_ROWS = [0, 1];

const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentContainerStyle = {
  paddingHorizontal: SCREEN_GUTTER_DP,
  paddingTop: SCREEN_GUTTER_DP,
  paddingBottom: TAB_SCREEN_TRAILING_GAP,
} satisfies ViewStyle;
// The pending skeleton sits where the loaded rows sit: the same gutter and top
// pad as the list's content container, with the same intro above it.
const skeletonContainerStyle = {
  paddingHorizontal: SCREEN_GUTTER_DP,
  paddingTop: SCREEN_GUTTER_DP,
} satisfies ViewStyle;

type TriggersListScreenProps = Readonly<{
  /** Organization scope from the route; absent is the caller's own triggers. */
  organizationId?: string;
}>;

function TriggerRow({
  trigger,
  busy,
  onOpen,
  onToggle,
}: Readonly<{
  trigger: CloudTriggerListRow;
  busy: boolean;
  onOpen: () => void;
  onToggle: (next: boolean) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const activation =
    trigger.activationMode === 'scheduled'
      ? t('common.scheduled')
      : t('cloudAgent.triggers.activationWebhook');
  const details =
    trigger.githubRepo === null ? activation : `${trigger.githubRepo} · ${activation}`;
  // A scheduled trigger has no inbound URL, and a row this viewer may not write
  // (another member's run-as-creator trigger, or a role outside the write
  // roles) keeps its saved state but not a control the server would refuse.
  const showsInboundUrl = trigger.activationMode === 'webhook';
  const canToggle = trigger.canEdit === true;
  // The row hosts a switch, so the press covers the leading tile and the text
  // only: the switch owns its own touch and its own accessible node instead of
  // sitting inside a button. The content press needs a name of its own, and the
  // switch and the copy control each name their trigger through a catalog
  // string with the trigger id interpolated, so a reader hears which trigger
  // either control acts on.
  return (
    <View>
      <ConfigureRow
        icon={Workflow}
        title={trigger.triggerId}
        subtitle={details}
        pressTarget="content"
        contentAccessibilityLabel={trigger.triggerId}
        onPress={onOpen}
        trailing={renderRowTrailing({
          kind: 'switch',
          accessibilityLabel: t('cloudAgent.triggers.activeSwitchA11y', {
            name: trigger.triggerId,
          }),
          value: trigger.isActive,
          onValueChange: onToggle,
          disabled: busy || !canToggle,
        })}
      />
      {showsInboundUrl ? (
        // The inbound URL is a value of its own rather than the row's subtitle:
        // it is copied, and a subtitle truncates it past the first line. The
        // line itself is the copy control rather than the glyph beside it.
        // React Native confines a touch to every ancestor view's bounds, so a
        // control on this one-text-line row can never deliver a taller target
        // and one that declares `hitSlop` loses it at the line's edge. The line
        // carries the platform target on its own node — the shared
        // `TOUCH_TARGET_CLASS` floor, which the icon box's 34 dp contribution
        // plus `pb-3` already meets — so the target is real, the glyph keeps
        // the place it has always had, and the URL stays closer to its own
        // trigger row than to the next one. Sibling triggers in one scope share
        // the URL except the trailing trigger id, so the tail, not the middle,
        // is what tells rows apart.
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('cloudAgent.triggers.copyLinkA11y', {
            name: trigger.triggerId,
          })}
          onPress={() => {
            void copyWebhookUrl(trigger.inboundUrl);
          }}
          className={cn(
            'flex-row items-center gap-2 px-4 pb-3 active:opacity-70',
            TOUCH_TARGET_CLASS
          )}
        >
          <Text
            variant="mono"
            className="min-w-0 flex-1 text-xs"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {trigger.inboundUrl}
          </Text>
          <View className={cn(ICON_TARGET_BOX_CLASS, '-my-2 shrink-0')}>
            <Copy size={16} color={colors.mutedForeground} />
          </View>
        </Pressable>
      ) : null}
    </View>
  );
}

export function TriggersListScreen({ organizationId }: TriggersListScreenProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const colors = useThemeColors();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  // A push or a deep link can name an organization the viewer is not a member
  // of: the boundary owns that case, so the list read never fires until the
  // membership is confirmed.
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  const listKey = useMemo(
    () => trpc.webhookTriggers.list.infiniteQueryKey(triggerListInput(organizationId)),
    [organizationId, trpc]
  );
  const listPathFilterKey = useMemo(() => trpc.webhookTriggers.list.pathFilter().queryKey, [trpc]);
  const listPathKey = useMemo(() => trpc.webhookTriggers.list.pathKey(), [trpc]);
  // Subscribe the list query before the retention refresh effect runs: the
  // reconcile on mount keeps retained pages only while an observer is
  // subscribed, and that effect runs in hook declaration order.
  const list = useCloudTriggers(organizationId, scopeResolved);
  const [refreshing, handleRefresh] = useInfiniteRetentionRefresh({
    queryKey: listKey,
    reconcileKey: listPathFilterKey,
    refreshKey: listPathKey,
    enabled: scopeResolved,
  });
  useRouteForegroundRefresh([[['webhookTriggers']]], {
    onRefresh: () => reconcileFirstPage(queryClient, listPathFilterKey),
  });
  // Read the paging flags before the render branches narrow `list` by status:
  // a next-page failure still leaves cached pages on screen, so the footer and
  // the end-of-list guard need the flag rather than the narrowed literal.
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = list;
  const { setActive } = useTriggerMutations(null, organizationId);
  const pages = list.data?.pages;
  const triggers = useMemo(() => triggerListRows(pages, hasNextPage), [hasNextPage, pages]);
  const capped = isTriggerListRetentionLimited(pages);
  // Filtering out legacy targets happens after pagination, so a page can hold
  // no visible row while older triggers still exist. Keep pulling until a row
  // appears or the next-page fetch fails; the footer owns that loading and its
  // retry, and the empty state waits for the true end of the list.
  const fillingFilteredPages = triggers.length === 0 && hasNextPage && !isFetchNextPageError;
  useEffect(() => {
    if (fillingFilteredPages && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, fillingFilteredPages, isFetchingNextPage]);
  const pendingTriggerId = setActive.isPending ? setActive.variables.triggerId : undefined;
  // FlashList re-renders rows only when `data` or `extraData` changes; the
  // switch busy state and row grouping depend on values outside the row item.
  const listExtraData = useMemo(
    () => ({ pendingTriggerId, rowCount: triggers.length }),
    [pendingTriggerId, triggers.length]
  );
  const listFooter =
    isFetchNextPageError || isFetchingNextPage || fillingFilteredPages || capped ? (
      <TriggersListFooter
        fetchingNextPage={isFetchingNextPage || fillingFilteredPages}
        nextPageFailed={isFetchNextPageError}
        capped={capped}
        onRetry={() => {
          void fetchNextPage();
        }}
      />
    ) : null;
  const listHeader = (
    <View className="pb-3">
      <Section>
        <Text variant="muted">{t('cloudAgent.triggers.subtitle')}</Text>
      </Section>
    </View>
  );

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.triggers.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  // Only a first page that never arrived owns the whole surface. A next-page
  // failure keeps cached rows on screen and offers its Retry in the footer, and
  // a failed background refresh over cached rows keeps them visible too.
  const firstPageFailure = list.isError && list.data === undefined;
  const isEmpty =
    !list.isPending && !firstPageFailure && triggers.length === 0 && !hasNextPage && !capped;
  // An empty or failed list is the whole surface. While the list is empty the
  // header's "+" is the one create control and the intro would repeat the
  // state's own description, so both the intro and the inline button wait for
  // rows to exist.
  const wholeSurface = list.isPending || isEmpty || firstPageFailure;

  let body: ReactNode = null;
  if (list.isPending) {
    body = (
      <View style={skeletonContainerStyle}>
        {listHeader}
        <RowGroup leadingTile>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} tile subtitle />
          ))}
        </RowGroup>
      </View>
    );
  } else if (firstPageFailure) {
    body = (
      <QueryError
        variant="server"
        title={t('cloudAgent.triggers.loadFailedTitle')}
        message={t('cloudAgent.triggers.loadFailedDescription')}
        onRetry={() => void list.refetch()}
        isRetrying={list.isFetching}
      />
    );
  } else if (isEmpty) {
    body = (
      <EmptyState
        icon={Workflow}
        title={t('cloudAgent.triggers.emptyTitle')}
        description={t('cloudAgent.triggers.emptyDescription')}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('cloudAgent.triggers.title')}
        headerRight={
          <IconButton
            accessibilityLabel={t('cloudAgent.triggers.new')}
            onPress={() => {
              router.push(triggerCreateHref(organizationId) as Href);
            }}
          >
            <Plus size={20} color={colors.foreground} />
          </IconButton>
        }
      />
      <Animated.View className="flex-1" style={frameStyle} onLayout={measureFrame}>
        {wholeSurface ? (
          body
        ) : (
          <FlashList
            style={listStyle}
            data={triggers}
            extraData={listExtraData}
            refreshing={refreshing}
            onRefresh={handleRefresh}
            keyExtractor={trigger => trigger.id}
            renderItem={({ item, index }) => (
              <RowGroupItem
                leadingTile
                position={rowGroupPosition({
                  first: index === 0,
                  last: index === triggers.length - 1,
                })}
              >
                <TriggerRow
                  trigger={item}
                  busy={pendingTriggerId === item.triggerId}
                  onOpen={() => {
                    router.push(triggerDetailHref(item.triggerId, organizationId) as Href);
                  }}
                  onToggle={isActive => {
                    setActive.mutate({
                      triggerId: item.triggerId,
                      isActive,
                      ...(organizationId === undefined ? {} : { organizationId }),
                    });
                  }}
                />
              </RowGroupItem>
            )}
            onEndReached={() => {
              if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) {
                void fetchNextPage();
              }
            }}
            onEndReachedThreshold={0.5}
            ListFooterComponent={listFooter}
            ListHeaderComponent={listHeader}
            contentContainerStyle={listContentContainerStyle}
            showsVerticalScrollIndicator={false}
          />
        )}
      </Animated.View>
    </View>
  );
}
