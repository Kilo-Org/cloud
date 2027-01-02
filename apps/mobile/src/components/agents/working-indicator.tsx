import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatDurationIncludingZero } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SESSION_FOOTER_ROW_ITEM_PADDING } from './session-working-state';
import { computeBlockingAskStatus, computeMessageStatus } from './compute-status';
import { type BlockingInteraction } from './agent-interaction-policy';

type WorkingIndicatorProps = {
  messages: StoredMessage[];
  /** The live assistant message, when an answer is arriving and visible. */
  liveMessage?: StoredMessage | null;
  isStreaming: boolean;
  /**
   * The ask on screen that blocks the agent, when there is one. A blocked agent
   * names the ask instead of the tool activity whose part the transcript holds
   * unfinished, because the command has not started.
   */
  blockingInteraction?: BlockingInteraction;
  /**
   * Whether the status channel should speak the row's opening status. Callers
   * that announce the reply start themselves pass false so the shared channel
   * only speaks later transitions.
   */
  announceInitial?: boolean;
};

export function WorkingIndicator({
  messages,
  liveMessage = null,
  isStreaming,
  blockingInteraction = 'none',
  announceInitial = true,
}: Readonly<WorkingIndicatorProps>) {
  const colors = useThemeColors();
  const [elapsed, setElapsed] = useState(0);
  const startTimeRef = useRef<number | null>(null);
  // Work time of the segments that already ended, in milliseconds. An ask banks
  // the segment it interrupts here, so the counter holds still while nothing
  // works and resumes from the banked value once the ask is answered.
  const bankedMsRef = useRef(0);

  useEffect(() => {
    if (!isStreaming) {
      startTimeRef.current = null;
      bankedMsRef.current = 0;
      setElapsed(0);
      return undefined;
    }

    if (blockingInteraction !== 'none') {
      const startedAt = startTimeRef.current;
      if (startedAt !== null) {
        bankedMsRef.current += Date.now() - startedAt;
        startTimeRef.current = null;
        setElapsed(Math.floor(bankedMsRef.current / 1000));
      }
      return undefined;
    }

    startTimeRef.current = Date.now();
    const interval = setInterval(() => {
      const segmentStart = startTimeRef.current;
      if (segmentStart !== null) {
        setElapsed(Math.floor((bankedMsRef.current + Date.now() - segmentStart) / 1000));
      }
    }, 1000);

    return () => {
      clearInterval(interval);
    };
  }, [isStreaming, blockingInteraction]);

  // Find the last assistant message and its status part for the label.
  // `computeMessageStatus` skips the empty text placeholder opencode creates
  // before the response block, so a reasoning stream reads "Thinking" instead
  // of "Writing response".
  let messageStatus = i18n.t('agentChat.computeStatus.consideringNextSteps');
  if (liveMessage !== null && liveMessage.parts.length > 0) {
    messageStatus = computeMessageStatus(liveMessage.parts);
  } else {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.info.role === 'assistant' && msg.parts.length > 0) {
        messageStatus = computeMessageStatus(msg.parts);
        break;
      }
    }
  }
  const statusText =
    blockingInteraction === 'none' ? messageStatus : computeBlockingAskStatus(blockingInteraction);

  // A status that changes once has left its opening state for good; returning
  // to the opening label is still a change and is announced again.
  const initialStatusRef = useRef(statusText);
  const [hasStatusChanged, setHasStatusChanged] = useState(false);
  useEffect(() => {
    if (statusText !== initialStatusRef.current) {
      setHasStatusChanged(true);
    }
  }, [statusText]);

  if (!isStreaming) {
    return null;
  }

  // The blocking card announces itself and focuses its title, so the row stays
  // silent while an ask owns the screen. The ask's return to work is a real
  // transition and rides the status channel again.
  const announcementMessage =
    blockingInteraction !== 'none' || (!announceInitial && !hasStatusChanged) ? null : statusText;
  const hiddenStatusIsLiveRegion = Platform.OS === 'android' && announcementMessage !== null;

  const time = formatDurationIncludingZero(elapsed, i18n.language);

  return (
    <Animated.View
      entering={FadeIn.duration(200)}
      exiting={FadeOut.duration(150)}
      className={`flex-row items-center gap-2 ${SESSION_FOOTER_ROW_ITEM_PADDING}`}
    >
      <ActivityIndicator size="small" color={colors.mutedForeground} />
      <Text
        className="text-sm text-muted-foreground"
        accessible={hiddenStatusIsLiveRegion ? false : undefined}
        importantForAccessibility={hiddenStatusIsLiveRegion ? 'no' : undefined}
      >
        {statusText} · {time}
      </Text>
      {/* The elapsed time ticks every second, so only the status label rides
          the shared status channel; the visible line keeps both. The hidden
          node is only the Android live region; iOS announces imperatively and
          hides it from the tree, where the visible line already exposes the
          status once. */}
      <AccessibleStatus
        message={announcementMessage}
        tone="status"
        className="absolute size-px overflow-hidden"
        accessibilityElementsHidden={Platform.OS === 'ios'}
        importantForAccessibility={Platform.OS === 'ios' ? 'no-hide-descendants' : undefined}
      />
    </Animated.View>
  );
}
