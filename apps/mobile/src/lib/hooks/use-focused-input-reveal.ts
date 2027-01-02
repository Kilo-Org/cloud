import { useCallback, useEffect, useRef } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  useWindowDimensions,
} from 'react-native';

import {
  useKeyboardMotionHeight,
  useKeyboardMotionTransition,
} from '@/components/keyboard-motion-provider';
import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';

const REVEAL_DELAY_MS = 400;

type ScrollableTarget = {
  scrollTo: (options: { y: number; animated?: boolean }) => void;
};

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

type UseFocusedInputRevealOptions = {
  /** Whether this surface owns the keyboard transition and reveal behavior. */
  enabled: boolean;
  /** Reads the surface's current scrollable target at reveal time. */
  getScrollable: () => ScrollableTarget | null;
  /** Receives the settled IME occlusion height, `0` while the keyboard is down. */
  onKeyboardOcclusionChange?: (occlusion: number) => void;
  /** Chained after the hook records the frame and schedules any reveal. */
  onLayout?: (event: LayoutChangeEvent) => void;
  /** Chained after the hook records the latest scroll offset. */
  onScroll?: (event: ScrollEvent) => void;
};

/**
 * Runs the focused-input reveal once the keyboard transition settles or the
 * frame changes while the keyboard is up. One copy of the timer, transition
 * subscription, occlusion/offset refs, and frame-size tracking is shared by
 * every scroll surface that needs it.
 */
export function useFocusedInputReveal({
  enabled,
  getScrollable,
  onKeyboardOcclusionChange,
  onLayout,
  onScroll,
}: UseFocusedInputRevealOptions) {
  const keyboardHeight = useKeyboardMotionHeight();
  const { height: windowHeight } = useWindowDimensions();
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const offsetRef = useRef(0);
  const occlusionRef = useRef(0);
  const lastFrameRef = useRef<{ width: number; height: number } | null>(null);
  const onKeyboardOcclusionChangeRef = useRef(onKeyboardOcclusionChange);
  useEffect(() => {
    onKeyboardOcclusionChangeRef.current = onKeyboardOcclusionChange;
  }, [onKeyboardOcclusionChange]);

  const scheduleReveal = useCallback(() => {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = undefined;
      occlusionRef.current = Math.max(keyboardHeight.value, 0);
      scrollFocusedInputAboveKeyboard({
        current: getScrollable(),
        offsetRef,
        occlusionRef,
        windowHeight,
      });
    }, REVEAL_DELAY_MS);
  }, [getScrollable, keyboardHeight, windowHeight]);

  // The settled transition, not an animation frame, reports the occlusion and
  // re-arms the focused-input reveal. A transition back to 0 cancels any timer
  // still waiting to reveal against a keyboard that is already gone.
  const handleKeyboardTransition = useCallback(
    (settledHeight: number) => {
      const occlusion = Math.max(settledHeight, 0);
      occlusionRef.current = occlusion;
      onKeyboardOcclusionChangeRef.current?.(occlusion);
      if (occlusion > 0) {
        scheduleReveal();
      } else {
        clearTimeout(revealTimerRef.current);
        revealTimerRef.current = undefined;
      }
    },
    [scheduleReveal]
  );
  useKeyboardMotionTransition(handleKeyboardTransition, enabled);

  useEffect(
    () => () => {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = undefined;
    },
    []
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      const last = lastFrameRef.current;
      lastFrameRef.current = { width, height };
      if (
        enabled &&
        keyboardHeight.value > 0 &&
        last != null &&
        (last.width !== width || last.height !== height)
      ) {
        // The layout event fires before the scrollable has re-laid out its
        // content at the new frame, so revealing synchronously scrolls against
        // stale geometry. The reveal timer defers past it.
        scheduleReveal();
      }
      onLayout?.(event);
    },
    [enabled, keyboardHeight, onLayout, scheduleReveal]
  );

  const handleScroll = useCallback(
    (event: ScrollEvent) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
      onScroll?.(event);
    },
    [onScroll]
  );

  return { handleLayout, handleScroll };
}
