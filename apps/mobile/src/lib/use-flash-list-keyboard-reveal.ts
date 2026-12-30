import { type FlashListRef } from '@shopify/flash-list';
import { type RefObject, useCallback, useEffect, useRef } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  useWindowDimensions,
} from 'react-native';

import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';

/**
 * Owns the focused-field keyboard reveal for a FlashList that replaced a
 * `TabScreenScrollView`: re-run the reveal after the IME opens and after a
 * frame size change (rotation) while the keyboard is up.
 */
export function useFlashListKeyboardReveal<T>(
  listRef: RefObject<FlashListRef<T> | null>,
  keyboardOcclusion: number,
  measureFrame: (event: LayoutChangeEvent) => void
) {
  const offsetRef = useRef(0);
  const occlusionRef = useRef(0);
  occlusionRef.current = keyboardOcclusion;
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastFrameRef = useRef<{ width: number; height: number } | null>(null);
  const { height: windowHeight } = useWindowDimensions();
  const scheduleReveal = useCallback(() => {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = undefined;
      const list = listRef.current;
      if (!list) {
        return;
      }
      scrollFocusedInputAboveKeyboard({
        current: {
          scrollTo: ({ y = 0, animated }) => {
            list.scrollToOffset({ offset: y, animated });
          },
        },
        offsetRef,
        occlusionRef,
        windowHeight,
      });
    }, 400);
  }, [listRef, windowHeight]);
  useEffect(() => {
    if (keyboardOcclusion > 0) {
      scheduleReveal();
    }
    return () => {
      clearTimeout(revealTimerRef.current);
    };
  }, [keyboardOcclusion, scheduleReveal]);
  return {
    onLayout: (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      const last = lastFrameRef.current;
      lastFrameRef.current = { width, height };
      measureFrame(event);
      if (
        keyboardOcclusion > 0 &&
        last != null &&
        (last.width !== width || last.height !== height)
      ) {
        scheduleReveal();
      }
    },
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
    },
  };
}
