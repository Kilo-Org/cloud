import { useCallback, useEffect, useRef } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { type SharedValue } from 'react-native-reanimated';

import { useKeyboardMotionTransition } from '@/components/keyboard-motion-provider';
import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * Shared focused-input keyboard reveal state machine for the detail and tab
 * scroll views: tracks the frame size, the scroll offset and occlusion, re-arms
 * the settle timer on keyboard transitions and frame size changes while the
 * keyboard is up, and cancels it when the keyboard closes or the view unmounts.
 */
export function useFocusedInputKeyboardReveal({
  scrollRef,
  keyboardHeight,
  windowHeight,
  enabled = true,
  onKeyboardOcclusionChange,
  onMeasureFrame,
  onLayout,
  onScroll,
}: {
  scrollRef: { current: ScrollViewInstance | null };
  keyboardHeight: SharedValue<number>;
  windowHeight: number;
  /**
   * Whether the scroll view relies on this reveal for keyboard insets. When
   * false, neither keyboard transitions nor frame changes schedule a reveal.
   */
  enabled?: boolean;
  /** Reports the settled IME occlusion, `0` when the keyboard is down. */
  onKeyboardOcclusionChange?: (occlusion: number) => void;
  /** Runs during layout handling before the reveal trigger is evaluated. */
  onMeasureFrame?: (event: LayoutChangeEvent) => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onScroll?: (event: ScrollEvent) => void;
}) {
  const lastFrameRef = useRef<{ width: number; height: number } | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const offsetRef = useRef(0);
  const occlusionRef = useRef(0);
  const keyboardOcclusionChangeRef = useRef(onKeyboardOcclusionChange);
  useEffect(() => {
    keyboardOcclusionChangeRef.current = onKeyboardOcclusionChange;
  }, [onKeyboardOcclusionChange]);
  const scheduleReveal = useCallback(() => {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = undefined;
      occlusionRef.current = Math.max(keyboardHeight.value, 0);
      scrollFocusedInputAboveKeyboard({
        current: scrollRef.current,
        offsetRef,
        occlusionRef,
        windowHeight,
      });
    }, 400);
  }, [keyboardHeight, scrollRef, windowHeight]);
  // The reveal must follow the settled keyboard, including a height-only change
  // while it stays visible (keyboard type, emoji, QuickType bar, or a slow
  // interactive hide). The provider reports settled transitions on the JS
  // thread without notifying per animation frame, so every transition re-arms
  // the reveal timer while the inset still runs on the UI thread with no React
  // renders here.
  const handleKeyboardTransition = useCallback(
    (settledHeight: number) => {
      const occlusion = Math.max(settledHeight, 0);
      occlusionRef.current = occlusion;
      keyboardOcclusionChangeRef.current?.(occlusion);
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
  const handleFrameLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      const last = lastFrameRef.current;
      lastFrameRef.current = { width, height };
      onMeasureFrame?.(event);
      if (
        enabled &&
        keyboardHeight.value > 0 &&
        last != null &&
        (last.width !== width || last.height !== height)
      ) {
        // The layout event fires before the scroll view has re-laid out its
        // content at the new frame, so revealing synchronously scrolls against
        // stale geometry. The reveal timer defers past it.
        scheduleReveal();
      }
      onLayout?.(event);
    },
    [enabled, keyboardHeight, onLayout, onMeasureFrame, scheduleReveal]
  );
  const handleScroll = useCallback(
    (event: ScrollEvent) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
      onScroll?.(event);
    },
    [onScroll]
  );
  return { handleFrameLayout, handleScroll };
}
