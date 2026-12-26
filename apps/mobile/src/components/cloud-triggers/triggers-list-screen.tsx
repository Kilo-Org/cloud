/* eslint-disable max-lines -- the row rendering and paginated FlashList lifecycle share one screen */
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
import { useTranslation } from 'react-i18next';
import { type ReactNode, useCallback, useMemo } from 'react';
import { Pressable, View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  TAB_SCREEN_TRAILING_GAP,
  TabScreenScrollView,
  useTabScreenFrame,
} from '@/components/tab-screen';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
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
import { useCloudTriggers, useTriggerMutations } from '@/lib/cloud-triggers/use-cloud-triggers';
import { type CloudTriggerListRow } from '@/lib/cloud-triggers/trigger-draft';
import { triggerCreateHref, triggerDetailHref } from '@/lib/cloud-triggers/trigger-routes';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';
import { isRetryableTrpcError, trpcErrorVariant } from '@/lib/trpc-error';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

const SKELETON_ROWS = [0, 1];

/**
 * The floor the pending band already occupies: two skeleton rows. Every state
 * that is not the list keeps it, so the list never moves when the two
 * placeholders are replaced by the settled state.
 */
const BODY_BAND_CLASS = 'min-h-32';

const listStyle = { flex: 1 } satisfies ViewStyle;
// `SCREEN_BODY_CLASS`'s `pt-3` (10.5pt at the app's 14pt rem), so the loaded
// list starts at the same height as the pending skeleton.
const SCREEN_BODY_TOP_PAD_DP = 10.5;
const listContentContainerStyle = {
  paddingHorizontal: SCREEN_GUTTER_DP,
  paddingTop: SCREEN_BODY_TOP_PAD_DP,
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
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  // A push or a deep link can name an organization the viewer is not a member
  // of: the boundary owns that case, so the list read never fires until the
  // membership is confirmed.
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  const listPathKey = useMemo(() => trpc.webhookTriggers.list.pathFilter().queryKey, [trpc]);
  const refreshFirstPage = useCallback(() => {
    void reconcileFirstPage(queryClient, listPathKey);
  }, [queryClient, listPathKey]);
  useRouteForegroundRefresh([[['webhookTriggers']]], { onRefresh: refreshFirstPage });
  const list = useCloudTriggers(organizationId, scopeResolved);
  const { setActive } = useTriggerMutations(null, organizationId);
  const hasCachedPages = list.data !== undefined;
  const rows = list.data ?? [];
  const hasNextPage = list.hasNextPage;
  const isFetchingNextPage = list.isFetchingNextPage;
  const isFetchNextPageError = list.isFetchNextPageError;
  const isRetentionLimited = list.isRetentionLimited;
  const fetchNextPage = list.fetchNextPage;

  // A failed next page keeps the loaded rows and raises a footer retry. A
  // failed background refresh over cached pages also keeps them — including a
  // cached empty list — with a stale notice above the surface; only a failure
  // with no cached pages replaces the whole surface, so a failed reconcile
  // does not fan out over every retained page when Retry asks for page one
  // again.
  const isFirstPageError = list.isError && !isFetchNextPageError && !hasCachedPages;
  const isStaleRefreshError = list.isError && !isFetchNextPageError && hasCachedPages;

  const handleEndReached = useCallback(() => {
    // Once the next page has failed, auto-loading re-fires on every
    // content-size change, so recovery waits for the footer's Retry tap.
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError]);

  const busyTriggerId = setActive.isPending ? setActive.variables.triggerId : undefined;
  const { mutate: mutateActive } = setActive;
  const openTrigger = useCallback(
    (triggerId: string) => {
      router.push(triggerDetailHref(triggerId, organizationId) as Href);
    },
    [router, organizationId]
  );
  const toggleTrigger = useCallback(
    (triggerId: string, isActive: boolean) => {
      mutateActive({
        triggerId,
        isActive,
        ...(organizationId === undefined ? {} : { organizationId }),
      });
    },
    [mutateActive, organizationId]
  );
  const keyExtractor = useCallback(
    (item: CloudTriggerListRow | undefined, index: number) => item?.id ?? String(index),
    []
  );
  const getItemType = useCallback(() => 'trigger', []);
  const staleNotice = useMemo(
    () =>
      isStaleRefreshError ? (
        <QueryError
          variant={trpcErrorVariant(list.error)}
          title={t('common.somethingWentWrong')}
          placement="top"
          compact
          onRetry={isRetryableTrpcError(list.error) ? refreshFirstPage : undefined}
          isRetrying={list.isFetching}
        />
      ) : null,
    [isStaleRefreshError, list.error, list.isFetching, refreshFirstPage, t]
  );
  const listHeader = useMemo(
    () => (
      <View className="pb-3">
        {staleNotice}
        <Text variant="muted">{t('cloudAgent.triggers.subtitle')}</Text>
      </View>
    ),
    [staleNotice, t]
  );
  const mutedForeground = colors.mutedForeground;
  const listFooter = useMemo(
    () => (
      <View style={{ paddingBottom: TAB_SCREEN_TRAILING_GAP }}>
        {isFetchingNextPage ? (
          <View className="items-center pt-3">
            <ActivityIndicator size="small" color={mutedForeground} />
          </View>
        ) : null}
        {isFetchNextPageError ? (
          <View className="items-center pt-3">
            <Button
              variant="ghost"
              onPress={() => {
                void fetchNextPage();
              }}
            >
              <Text>{t('common.retryLoadingMore')}</Text>
            </Button>
          </View>
        ) : null}
        {isRetentionLimited && !isFetchNextPageError ? (
          <Text variant="muted" className="px-4 pt-3 text-center text-xs">
            {t('common.contentTruncated')}
          </Text>
        ) : null}
      </View>
    ),
    [
      fetchNextPage,
      isFetchNextPageError,
      isFetchingNextPage,
      isRetentionLimited,
      mutedForeground,
      t,
    ]
  );
  const renderItem = useCallback(
    ({ item, index }: { item: CloudTriggerListRow | undefined; index: number }) => {
      // FlashList can ask for an index past the end of a shorter rows array
      // when the list shrinks; the item is then undefined.
      if (!item) {
        return null;
      }
      return (
        <RowGroupItem
          leadingTile
          position={rowGroupPosition({
            first: index === 0,
            last: index === rows.length - 1,
          })}
        >
          <TriggerRow
            trigger={item}
            busy={busyTriggerId === item.triggerId}
            onOpen={() => {
              openTrigger(item.triggerId);
            }}
            onToggle={isActive => {
              toggleTrigger(item.triggerId, isActive);
            }}
          />
        </RowGroupItem>
      );
    },
    [busyTriggerId, openTrigger, rows.length, toggleTrigger]
  );

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.triggers.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  const isEmpty =
    !list.isPending && !isFirstPageError && !isFetchNextPageError && rows.length === 0;
  // An empty or failed list is the whole surface. While the list is empty the
  // header's "+" is the one create control and the intro would repeat the
  // state's own description, so both the intro and the inline button wait for
  // rows to exist.
  const wholeSurface = isEmpty || isFirstPageError;

  let body: ReactNode = null;
  if (list.isPending) {
    body = (
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (isFirstPageError) {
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
    const emptyState = (
      <EmptyState
        icon={Workflow}
        title={t('cloudAgent.triggers.emptyTitle')}
        description={t('cloudAgent.triggers.emptyDescription')}
      />
    );
    body =
      staleNotice === null ? (
        emptyState
      ) : (
        <View className="flex-1">
          <View className="px-4 pt-3">{staleNotice}</View>
          {emptyState}
        </View>
      );
  }

  const renderContent = (): ReactNode => {
    if (wholeSurface) {
      return body;
    }
    if (list.isPending) {
      return (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Section>
            <Text variant="muted">{t('cloudAgent.triggers.subtitle')}</Text>
            <View className={BODY_BAND_CLASS} testID="triggers-list-body">
              {body}
            </View>
          </Section>
        </TabScreenScrollView>
      );
    }
    return (
      <View className="flex-1" style={frameStyle} onLayout={measureFrame}>
        <FlashList<CloudTriggerListRow>
          style={listStyle}
          testID="triggers-list-body"
          data={rows}
          keyExtractor={keyExtractor}
          getItemType={getItemType}
          contentContainerStyle={listContentContainerStyle}
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={listHeader}
          renderItem={renderItem}
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.5}
          ListFooterComponent={listFooter}
        />
      </View>
    );
  };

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
      {renderContent()}
    </View>
  );
}
