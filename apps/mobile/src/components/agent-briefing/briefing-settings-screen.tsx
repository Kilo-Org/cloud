import { type Href } from 'expo-router';
import { type ComponentRef, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, Platform, ScrollView, View } from 'react-native';

import { BriefingContextSettings } from './briefing-context-settings';
import { BriefingNotificationToggle } from './briefing-notification-toggle';
import { ScheduleSettings } from './briefing-schedule-settings';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { FilterChip } from '@/components/ui/filter-chip';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  BRIEFING_PATH,
  useBriefingAccess,
  useBriefingInvalidation,
  useBriefingPreferences,
} from '@/lib/agent-briefing';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { briefingAccessDenied, selectBriefingSettingsPhase } from '@/lib/agent-briefing-state';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useSideInsetMarginStyle, useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

export function BriefingSettingsScreen() {
  const { t } = useTranslation();
  // Landscape clears the notch/sensor housing with a side safe area. The ready
  // body is the scroller, whose content container carries the page gutter, so
  // the inset goes on the scroller's own style as a margin; the loading body is
  // a plain padded View, so it takes the inset as padding on a wrapper outside
  // that gutter. Both collapse to `undefined` at the zero portrait insets.
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const sideInsetStyle = useSideInsetStyle();
  const access = useBriefingAccess();
  const preferences = useBriefingPreferences();
  const offline = useOfflineBannerState();
  useBriefingInvalidation(preferences.error);
  const phase = selectBriefingSettingsPhase({
    hasPreferences: preferences.data !== undefined,
    offline,
    isPending: preferences.isPending,
    isError: preferences.isError,
    accessDenied: briefingAccessDenied(preferences.error),
  });
  // The ready branch renders from these preferences alone, so its body takes
  // them by name instead of re-checking the query on every field.
  const readyPreferences = phase === 'ready' ? preferences.data : undefined;
  const readableContexts =
    readyPreferences?.contexts.filter(item => access.canRead(item.context.organizationId)) ?? [];
  const [selectedContextId, setSelectedContextId] = useState<string | null>(null);
  const selectedStillReadable = readableContexts.some(
    item => item.context.id === selectedContextId
  );
  useEffect(() => {
    if (selectedContextId !== null && !selectedStillReadable) {
      setSelectedContextId(null);
    }
  }, [selectedContextId, selectedStillReadable]);
  const activeContext =
    readableContexts.find(item => item.context.id === selectedContextId) ?? readableContexts[0];
  // iOS anchors a horizontal scroller's content to the physical left edge, so a
  // chip row wider than its box hides its start chip past the box in a
  // right-to-left interface; once sized, move the row to the interface's start.
  const contextScroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const contextRowWidth = useRef(0);
  const contextContentWidth = useRef(0);
  const alignContextRowToStartEdge = useCallback(() => {
    if (Platform.OS !== 'ios' || !I18nManager.isRTL) {
      return;
    }
    const offset = contextContentWidth.current - contextRowWidth.current;
    if (offset > 0) {
      contextScroller.current?.scrollTo({ x: offset, animated: false });
    }
  }, []);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentBriefing.settings')}
        showBackButton
        backFallback={BRIEFING_PATH as Href}
      />
      {readyPreferences !== undefined && (
        <ScrollView
          style={sideInsetMarginStyle}
          automaticallyAdjustKeyboardInsets
          contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-12')}
        >
          {offline ? <Text variant="caption">{t('agentBriefing.offline')}</Text> : null}
          {/* The keys name the slot, not the saved values: a card that remounts
              when a save lands would drop the text a person is still typing in
              its fields. */}
          <Section>
            <ScheduleSettings key="schedule" preferences={readyPreferences} />
          </Section>
          <Section>
            <BriefingNotificationToggle />
          </Section>
          {readableContexts.length > 1 && (
            <ScrollView
              ref={contextScroller}
              horizontal
              showsHorizontalScrollIndicator={false}
              className="-mx-4 grow-0"
              contentContainerClassName="items-center gap-2 px-4"
              accessibilityRole="tablist"
              accessibilityLabel={t('agentBriefing.filterByContext')}
              onLayout={event => {
                contextRowWidth.current = event.nativeEvent.layout.width;
                alignContextRowToStartEdge();
              }}
              onContentSizeChange={width => {
                contextContentWidth.current = width;
                alignContextRowToStartEdge();
              }}
            >
              {readableContexts.map(item => {
                const selected = activeContext?.context.id === item.context.id;
                return (
                  <FilterChip
                    key={item.context.id}
                    {...tabEntryA11y({ selected })}
                    selected={selected}
                    label={
                      item.context.organizationId === null
                        ? t('common.personal')
                        : item.context.name
                    }
                    onPress={() => {
                      setSelectedContextId(item.context.id);
                    }}
                  />
                );
              })}
            </ScrollView>
          )}
          {activeContext !== undefined && (
            <Section
              key={`ctx-${activeContext.context.id}`}
              label={t('agentBriefing.scheduledContextSettings', {
                context:
                  activeContext.context.organizationId === null
                    ? t('common.personal')
                    : activeContext.context.name,
              })}
            >
              <BriefingContextSettings
                key={`ctx-${activeContext.context.id}`}
                preference={activeContext}
                defaultModel={readyPreferences.defaultModel}
                timezone={readyPreferences.timezone}
              />
            </Section>
          )}
        </ScrollView>
      )}
      {phase === 'loading' && (
        <View style={sideInsetStyle}>
          <View className={SCREEN_BODY_CLASS}>
            <Skeleton className="h-96 rounded-xl" />
          </View>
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
            void preferences.refetch();
          }}
        />
      )}
    </View>
  );
}
