import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { FadeIn, LinearTransition } from 'react-native-reanimated';

import { type GlanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { AGENTS_SESSIONS_INDEX_HREF, AGENTS_SESSIONS_PATH } from '@/lib/agents-sessions-route';
import { useSessionRowPress } from '@/components/agents/use-session-row-press';
import { AdaptiveHomeCardFrame } from '@/components/home/adaptive-home-card-frame';
import {
  GlanceableActiveCard,
  GlanceableActiveCardSkeleton,
} from '@/components/home/glanceable-active-card';
import { useLiveSessionFeedbackState } from '@/components/home/live-session-feedback-state';
import {
  LiveSessionHeaderNotice,
  useLiveSessionHeaderNotice,
} from '@/components/home/live-session-header-notice';
import { type LiveSessionContext, type LiveSessions } from '@/components/home/live-session-state';
import { LiveSessionFeedback } from '@/components/home/agent-sessions-section';
import { Section } from '@/components/ui/section';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';

/**
 * The briefing that replaces the live card inside the shared adaptive frame.
 * Injected by the screen rather than read here, so the live-card component
 * stays free of the briefing's API and storage imports.
 */
export type HomeBriefingSlot = Readonly<{ visible: boolean; card: ReactNode }>;

export function AgentSessionsSection({
  context,
  sessions,
  briefing,
}: Readonly<{ context: LiveSessionContext; sessions: LiveSessions; briefing?: HomeBriefingSlot }>) {
  const router = useRouter();
  const { t } = useTranslation();
  const { reducedMotion } = useMotionPolicy();
  const handleRowPress = useSessionRowPress();
  const state = useLiveSessionFeedbackState(context, sessions);
  const content = state.content;
  const failureLabel = t('agents.sessionList.couldNotLoadActive');
  const notice = useLiveSessionHeaderNotice(state, failureLabel);
  const showBriefing = briefing?.visible === true;
  const briefingCard = briefing?.card ?? null;
  // Open the Agents tab, with the status filter a count row names. Same tab
  // switch and stack reset as `See all`, so a pushed history screen cannot hide
  // the filtered list. `See all` passes no status, which clears any filter a
  // previous tap left on the route.
  const openAgentsIndex = useCallback(
    (status?: GlanceableStatusKind) => {
      // An object href replaces the route params. A bare string would keep a
      // status param a previous tap left behind, so See all clears them.
      const href: Href = status
        ? { pathname: AGENTS_SESSIONS_PATH, params: { status } }
        : AGENTS_SESSIONS_INDEX_HREF;
      router.navigate(href);
      router.dismissTo(href);
    },
    [router]
  );

  return (
    // The header row stays in every state, so settling never adds or removes
    // it. `See all` keeps its box but hides while nothing runs: it would
    // advertise the Agents live index for sessions that do not exist.
    <Section
      label={showBriefing ? t('agentBriefing.title') : t('home.agentSessions')}
      actionLabel={showBriefing ? t('agentBriefing.history') : t('home.seeAll')}
      actionHidden={!showBriefing && content === 'empty'}
      onActionPress={() => {
        if (showBriefing) {
          router.push('/(app)/agent-briefing' as Href);
          return;
        }
        openAgentsIndex();
      }}
      notice={notice && <LiveSessionHeaderNotice notice={notice} />}
    >
      <View className="gap-2">
        <LiveSessionFeedback
          context={context}
          sessions={sessions}
          failureLabel={failureLabel}
          inlineNotices={false}
          state={state}
        />
        {/* One card, not a row per session. The skeleton shares the loaded
            card's minimum frame; scaled text can grow the loaded content. */}
        <Animated.View layout={LinearTransition}>
          {(briefingCard !== null ||
            content === 'pending' ||
            content === 'empty' ||
            content === 'rows') && (
            <Animated.View
              entering={selectReducedMotionEntrance(reducedMotion, FadeIn.duration(150))}
            >
              <AdaptiveHomeCardFrame
                live={
                  content === 'pending' ? (
                    <GlanceableActiveCardSkeleton />
                  ) : (
                    <GlanceableActiveCard
                      sessions={sessions.activeSessions}
                      onPressSession={handleRowPress}
                      onPressStatus={openAgentsIndex}
                    />
                  )
                }
                briefing={briefingCard ?? undefined}
                showBriefing={showBriefing}
              />
            </Animated.View>
          )}
        </Animated.View>
      </View>
    </Section>
  );
}
