import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { RefreshControl } from '@/components/ui/refresh-control';
import Animated, { LinearTransition } from 'react-native-reanimated';

import logo from '@/../assets/images/logo.png';
import { Image } from '@/components/ui/image';
import { TabScreenScrollView } from '@/components/tab-screen';
import { BriefingCard, useHomeBriefing } from '@/components/agent-briefing/briefing-card';
import { LiveSessionFeedback } from '@/components/home/agent-sessions-section';
import { AgentSessionsSection } from '@/components/home/home-agent-sessions-section';
import { liveSessionContent, useLiveSessionContext } from '@/components/home/live-session-state';
import { buildTimedGreeting } from '@/components/home/greeting';
import { NewTaskButton } from '@/components/home/new-task-button';
import { NewTaskFromPictureButton } from '@/components/home/new-task-from-picture-button';
import { ProductChoices } from '@/components/home/product-choices';
import { CONTEXT_CONTROL_INLINE_MIN_DP, ContextControl } from '@/components/context-control';
import { ScreenHeader } from '@/components/screen-header';
import { UpNextSection } from '@/components/todos/up-next-section';
import { useLiveAgentSessions } from '@/lib/hooks/use-agent-sessions';
import { Text } from '@/components/ui/text';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS, SCREEN_SECTION_GAP_CLASS } from '@/lib/layout';
import { useSideInsetStyle } from '@/lib/screen-insets';

export function HostedHome() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={buildTimedGreeting()}
        showBackButton={false}
        inlineActions={<ContextControl />}
      />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Text>{t('home.agentSessions')}</Text>
        <Text>{t('agentChat.modelSelector.unavailable')}</Text>
      </TabScreenScrollView>
    </View>
  );
}

export function HomeScreen() {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const [refreshing, setRefreshing] = useState(false);
  const context = useLiveSessionContext();
  const sessions = useLiveAgentSessions({
    organizationId: context.organizationId,
    enabled: context.isReady,
  });
  const homeBriefing = useHomeBriefing();
  const refetch = context.isError ? context.refetch : sessions.refetch;
  const headerTitle = buildTimedGreeting();
  const connectivity = useCommittedConnectivityStatus();
  const liveContent = liveSessionContent(context, sessions, connectivity);
  const centerFeedback = liveContent === 'error' && !context.isReady && !context.accountReady;

  const handleRefresh = useCallback(() => {
    void (async () => {
      setRefreshing(true);
      try {
        await refetch();
      } finally {
        setRefreshing(false);
      }
    })();
  }, [refetch]);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={headerTitle}
        titleContent={
          <Image
            source={logo}
            className="size-10 shrink-0"
            contentFit="contain"
            transition={0}
            accessible={false}
          />
        }
        size="large"
        showBackButton={false}
        // The active account at the mark's trailing edge, on the mark's row:
        // the same switchable control the profile credits card uses, so the org
        // a new task will start in is visible (and changeable) before the form
        // opens. The heading is the mark alone, so the row never reflows the
        // picker under it (`allowInlineActionsStacking` reserves room for a
        // heading's text that this header does not have).
        // The account-list failure never adds rows to this fixed header, so
        // every section keeps its place while the list fails and after it
        // recovers (finding home-header-failure-shift). Which of the two
        // one-row forms depends on what the body states:
        //
        // - With an organization active, the live-session card below states the
        //   failure and carries its Retry, so the header draws nothing.
        // - In the personal scope the card reports the sessions query instead
        //   and never this one, so the header row becomes the recovery: its
        //   label is the failure message and a press refetches the list.
        inlineActions={
          <ContextControl failurePlacement={context.organizationId === null ? 'row' : 'none'} />
        }
        allowInlineActionsStacking={false}
        inlineActionsMinWidth={CONTEXT_CONTROL_INLINE_MIN_DP}
      />
      <View className="flex-1" style={centerFeedback ? sideInsetStyle : undefined}>
        {centerFeedback ? (
          <LiveSessionFeedback
            context={context}
            sessions={sessions}
            failureLabel={t('agents.sessionList.couldNotLoadActive')}
            centered
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
          />
        ) : (
          <TabScreenScrollView
            className="flex-1"
            contentContainerClassName={SCREEN_BODY_CLASS}
            showsVerticalScrollIndicator={false}
            refreshControl={
              // One indicator per surface: while the live section is `pending`
              // it paints its own loading card, so the platform pull control
              // must not hold the scroll inset open for a second one (finding
              // home-loading; refresh-indicator.ts:20-23).
              <RefreshControl
                refreshing={refreshing && liveContent !== 'pending'}
                onRefresh={handleRefresh}
              />
            }
          >
            {/* The body class spaces the scroller's children and this wrapper
                is its only one, so the section gap belongs here, on the element
                whose children are the sections. */}
            <Animated.View layout={LinearTransition} className={SCREEN_SECTION_GAP_CLASS}>
              <AgentSessionsSection
                context={context}
                sessions={sessions}
                briefing={{
                  visible: homeBriefing.briefing !== undefined,
                  card: homeBriefing.frameReport ? (
                    <BriefingCard report={homeBriefing.frameReport} embedded />
                  ) : null,
                }}
              />
              <UpNextSection organizationId={context.organizationId} enabled={context.isReady} />
              {context.isReady && (
                <View className="gap-2">
                  <NewTaskButton organizationId={context.organizationId} />
                  <NewTaskFromPictureButton organizationId={context.organizationId} />
                </View>
              )}
              {context.accountReady && (
                <ProductChoices
                  organizationId={context.organizationId}
                  contextReady={context.isReady}
                />
              )}
            </Animated.View>
          </TabScreenScrollView>
        )}
      </View>
    </View>
  );
}
