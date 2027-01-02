import { FlashList } from '@shopify/flash-list';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { toast } from 'sonner-native';
import { useTranslation } from 'react-i18next';

import { StateSurfaceInsets } from '@/components/centered-state-surface';
import { CONTEXT_CONTROL_INLINE_MIN_DP, ContextControl } from '@/components/context-control';
import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Fab, FAB_GUTTER, FAB_MARGIN, FAB_SIZE } from '@/components/ui/fab';
import { MessageCircle, MessageCirclePlus } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { useAuth } from '@/lib/auth/auth-context';
import { autoModelLabel } from '@/lib/auto-model-name';
import { defaultChatModel } from '@/lib/chat/backend-model-options';
import { type ChatSummary } from '@/lib/chat/store';
import { newChat, useChatList, useChatPlace } from '@/lib/chat/use-chat';
import { useChatBackends } from '@/lib/chat/backend-store';
import { useLocalModels } from '@/lib/chat/local-models';
import { useChatModelOptions } from '@/lib/chat/use-chat-model-options';
import { useAvailableModels } from '@/lib/hooks/use-available-models';
import { createGatewayOption } from '@/lib/hooks/use-session-model-options';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useEffectiveTabBarHeight } from '@/lib/tab-bar-clearance';
import { useOrganization } from '@/lib/organization-context';
import { useLocalResetNotice } from '@/lib/persist/use-local-reset-notice';
import { encodeRouteSegment } from '@/lib/route-params';

import { BetaPill } from './beta-pill';
import { ChatRow } from './chat-row';
import { selectChatListSurface } from './chat-list-surface';
import { BackendSettingsControl } from './backend-settings-sheet';
import { LocalResetNoticeCard } from './local-reset-notice';

/**
 * The chats a person has, newest first.
 *
 * Several can be running at once: the conversations are held in the registry
 * rather than by whichever screen is mounted, so a chat that is answering is
 * still answering while this list is on screen.
 *
 * It is laid out the way the sessions list is, because a chat is a session of
 * a plainer kind: the same header, the same edge-to-edge rows, and the same
 * button in the same corner for starting one.
 */

const SKELETON_ROW_COUNT = 8;

export function ChatListScreen() {
  const { organizationId } = useOrganization();
  const { authEpoch } = useAuth();
  return <ScopedChatListScreen key={`${authEpoch}:${organizationId ?? 'personal'}`} />;
}

function ScopedChatListScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { organizationId } = useOrganization();
  const place = useChatPlace();
  const tabBarHeight = useEffectiveTabBarHeight();
  const connectivity = useCommittedConnectivityStatus();
  const { notice: localResetNotice, dismiss: dismissLocalResetNotice } = useLocalResetNotice();

  const {
    models,
    isLoading: modelsLoading,
    isError: modelsFailed,
    isFetched: modelsFetched,
    refetch: refetchModels,
  } = useAvailableModels(organizationId ?? undefined);
  const backends = useChatBackends();
  const localModels = useLocalModels();
  const gatewayOptions = useMemo(() => models.map(model => createGatewayOption(model)), [models]);
  const options = useChatModelOptions(gatewayOptions, backends, localModels);

  const {
    chats,
    isLoading,
    isError,
    isSuccess: listAnswered,
    refetch,
    remove,
    rename,
    hasMore = false,
    isLoadingMore = false,
    loadMoreError = false,
    loadMore: loadMorePage = () => undefined,
    retryLoadMore: retryNextPage = () => undefined,
  } = useChatList(place);

  // There is no picker here: a chat starts on the model the latest one is on,
  // and the conversation's own picker switches it from its next message.
  const selectedModel = defaultChatModel({
    options,
    latestChatModel: chats[0]?.model,
    catalogLoading: modelsLoading,
  });

  const nameOf = useCallback(
    (id: string) =>
      // Kilo's own Auto models arrive with an English catalogue name that no
      // catalog translates, so the row resolves it the same way the composer's
      // chip does and the two never disagree.
      autoModelLabel(id, options.find(model => model.id === id)?.name ?? ''),
    [options]
  );

  /* Starting a chat creates its session and row before navigating, so the
     button says it is working for that moment and the second tap a quick wait
     invites cannot open a second chat. Discovery runs in the background and
     never holds this button. The ref is the guard, not the state: two presses
     in one frame both read the state as it was before the first one
     re-rendered. */
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);

  const start = useCallback(() => {
    if (startingRef.current) {
      return;
    }
    const model = selectedModel;
    if (place === null || model === undefined) {
      return;
    }
    startingRef.current = true;
    setStarting(true);
    void (async () => {
      try {
        const sessionId = await newChat(place, {
          model,
          effort: null,
        });
        // Whatever the last attempt failed with is moot once a chat starts.
        toast.dismiss('chat-start-failed');
        router.push(`/(app)/(tabs)/(4_chat)/${encodeRouteSegment(sessionId)}` as Href);
      } catch (error) {
        /* Starting the chat or opening its session failed. Saying nothing would
           read as a button that does not work, and a toast that dismissed itself
           four seconds later was missed by whoever looked away. The reason stays
           until it is dismissed, at the top so it never covers the tab bar. */
        announcingToast.error(
          error instanceof Error ? error.message : t('common.somethingWentWrong'),
          {
            id: 'chat-start-failed',
            position: 'top-center',
            duration: Infinity,
            closeButton: true,
          }
        );
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    })();
  }, [selectedModel, place, router, t]);

  const open = useCallback(
    (sessionId: string) => {
      router.push(`/(app)/(tabs)/(4_chat)/${encodeRouteSegment(sessionId)}` as Href);
    },
    [router]
  );

  const drop = useCallback(
    (sessionId: string) => {
      void remove(sessionId);
    },
    [remove]
  );

  const renderItem = useCallback(
    ({ item, index }: { item: ChatSummary; index: number }) => (
      <ChatRow
        chat={item}
        modelName={nameOf(item.model)}
        last={index === chats.length - 1}
        onPress={open}
        onDelete={drop}
        onRename={rename}
      />
    ),
    [chats.length, drop, nameOf, open, rename]
  );

  // Nothing to start a chat with is nothing for the button to do, and an empty
  // list carries its own button, so the corner one would be the second. The
  // body is decided by the two reads' own provenance (see
  // `selectChatListSurface`), so an unanswered read can never read as "no
  // chats": the corner button follows the same body.
  const surface = selectChatListSurface({
    chatCount: chats.length,
    listAnswered,
    listFailed: isError,
    listLoading: isLoading,
    hasPlace: place !== null,
    catalogAnswered: modelsFetched && !modelsFailed,
    catalogLoading: modelsLoading,
    // The model a New chat would start on. A catalog that cannot load does not
    // remove a model that is already known (cached rows, a backend, an
    // on-device model), so an answered list keeps its empty state and its
    // button instead of a full-screen catalog error.
    catalogStartable: selectedModel !== undefined,
    offline: connectivity === 'offline',
  });
  const empty = surface.kind === 'empty';
  const failed = surface.kind === 'list-error' || surface.kind === 'catalog-error';
  const showFab = !empty && !failed && place !== null && selectedModel !== undefined;

  const fabStyle = useMemo(
    () => ({
      bottom: tabBarHeight + FAB_MARGIN,
      right: FAB_GUTTER,
      width: FAB_SIZE,
      height: FAB_SIZE,
    }),
    [tabBarHeight]
  );

  const listStyle = useMemo(
    () => ({ paddingBottom: tabBarHeight + (showFab ? FAB_SIZE + FAB_MARGIN : 0) }),
    [showFab, tabBarHeight]
  );

  function renderBody() {
    if (surface.kind === 'list-error') {
      return (
        <QueryError
          variant="server"
          // i18n-dup-ok: 'modelChat.list.loadFailed' was renamed from the base catalog's
          // quickChat.historyRetry in the harness-chat rebuild; no other live key carries it.
          title={t('modelChat.list.loadFailed')}
          onRetry={refetch}
        />
      );
    }
    if (surface.kind === 'catalog-error') {
      return (
        <QueryError
          // Offline names the connection; anything else is the catalog's own
          // failure. Retry asks either read again.
          variant={surface.offline ? 'offline' : 'server'}
          title={surface.offline ? undefined : t('common.couldNotLoadModels')}
          onRetry={() => {
            void refetchModels();
          }}
        />
      );
    }
    if (surface.kind === 'loading') {
      return (
        <View className="pt-1">
          {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
            <RowSkeleton
              key={index}
              variant="session"
              subtitle
              last={index === SKELETON_ROW_COUNT - 1}
            />
          ))}
        </View>
      );
    }
    if (surface.kind === 'empty') {
      return (
        <EmptyState
          icon={MessageCircle}
          // i18n-dup-ok: 'modelChat.empty.title' was renamed from the base catalog's
          // quickChat.empty.title in the harness-chat rebuild; no other live key carries it.
          title={t('modelChat.empty.title')}
          // i18n-dup-ok: 'modelChat.empty.description' was renamed from the base catalog's
          // quickChat.empty.description in the harness-chat rebuild; no other live key carries it.
          description={t('modelChat.empty.description')}
          action={
            <StateAction
              label={t('modelChat.list.new')}
              icon={MessageCirclePlus}
              onPress={start}
              loading={starting}
              disabled={selectedModel === undefined}
            />
          }
        />
      );
    }
    let footer = <View className="h-8" />;
    if (loadMoreError) {
      footer = (
        <Button
          variant="ghost"
          onPress={() => {
            retryNextPage();
          }}
        >
          <Text>{t('common.retryLoadingMore')}</Text>
        </Button>
      );
    } else if (isLoadingMore) {
      footer = <Skeleton className="mx-4 h-16 rounded-xl" />;
    }
    return (
      <FlashList
        data={chats}
        keyExtractor={chat => chat.sessionId}
        renderItem={renderItem}
        // Keep the loaded rows and the reader's scroll position while the
        // first page or an affected summary refreshes in place.
        maintainVisibleContentPosition={{ disabled: false }}
        onEndReached={() => {
          // A failed next page waits for its Retry tap rather than re-firing on
          // every content-size change while the error footer is mounted.
          if (hasMore && !isLoadingMore && !loadMoreError) {
            loadMorePage();
          }
        }}
        ListFooterComponent={footer}
        contentContainerStyle={listStyle}
      />
    );
  }

  return (
    <StateSurfaceInsets bottomInset={tabBarHeight + (showFab ? FAB_SIZE + FAB_MARGIN : 0)}>
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('common.chat')}
          titleAccessory={<BetaPill />}
          size="large"
          showBackButton={false}
          headerRight={<BackendSettingsControl />}
          inlineActions={<ContextControl />}
          allowInlineActionsStacking={false}
          inlineActionsMinWidth={CONTEXT_CONTROL_INLINE_MIN_DP}
        />
        {/* Above every body kind: an emptied list must never read as an
            ordinary empty state, so the explanation outranks what remains. */}
        {localResetNotice.kind === 'present' ? (
          <LocalResetNoticeCard onDismiss={dismissLocalResetNotice} />
        ) : null}
        <View className="flex-1">{renderBody()}</View>
        {showFab && (
          <Fab
            label={t('modelChat.list.new')}
            testID="chat-new-fab"
            busy={starting}
            onPress={start}
            style={fabStyle}
          />
        )}
      </View>
    </StateSurfaceInsets>
  );
}
