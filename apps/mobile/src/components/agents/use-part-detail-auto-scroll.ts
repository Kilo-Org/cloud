import { useCallback, useEffect, useRef } from 'react';
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';

import {
  isSessionListAtBottom,
  shouldFollowSessionContentSize,
  shouldScheduleSessionAutoScroll,
} from './use-session-auto-scroll-state';
import { motionIsMoving, useSessionListScrollTimeouts } from './use-session-list-scroll-timeouts';

const settleMotion = (): void => undefined;

type UsePartDetailAutoScrollParams = {
  /** True only while the sheet shows a streaming reasoning part. */
  enabled: boolean;
  /** Flips on sheet open/close; each flip resets the follow state to "at bottom". */
  resetKey: string;
};

/**
 * ScrollView companion to `useSessionListAutoScroll` for the part detail
 * sheet: follow content growth while the user is at the bottom, stop on
 * drag or momentum, resume when the user returns to the bottom. Decisions
 * live in `use-session-auto-scroll-state`; this hook only wires ScrollView
 * events to refs, so streaming ticks cause no re-render churn. Motion and the
 * programmatic-scroll timer share `useSessionListScrollTimeouts` with the
 * transcript list, so a dropped momentum-end still settles at the bounded
 * timeout. Unlike the FlashList hook there is no 80ms retry: a plain ScrollView
 * `scrollToEnd({ animated: false })` lands in one frame. The
 * `isAutoScrollingRef` guard is kept: a scroll event emitted by the
 * programmatic follow (or landing between two rapid content growths) can
 * report a not-at-bottom offset, and without the guard it would silently
 * turn follow off mid-stream.
 */
export function usePartDetailAutoScroll({ enabled, resetKey }: UsePartDetailAutoScrollParams) {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const shouldAutoScrollRef = useRef(true);
  const isAutoScrollingRef = useRef(false);
  const lastContentHeightRef = useRef(0);
  const timeouts = useSessionListScrollTimeouts();

  const scrollToLatest = useCallback(() => {
    isAutoScrollingRef.current = true;
    timeouts.clearReset();
    scrollRef.current?.scrollToEnd({ animated: false });
    timeouts.resetRef.current = setTimeout(() => {
      isAutoScrollingRef.current = false;
      timeouts.resetRef.current = null;
    }, 150);
  }, [timeouts]);

  useEffect(() => {
    timeouts.endMotion();
    timeouts.clearReset();
    shouldAutoScrollRef.current = true;
    isAutoScrollingRef.current = false;
    lastContentHeightRef.current = 0;
  }, [resetKey, timeouts]);

  const updateFromEvent = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    shouldAutoScrollRef.current = isSessionListAtBottom({
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
      offsetY: contentOffset.y,
    });
  }, []);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (isAutoScrollingRef.current) {
        return;
      }
      updateFromEvent(event);
    },
    [updateFromEvent]
  );

  const handleScrollBeginDrag = useCallback(() => {
    timeouts.beginDrag();
    isAutoScrollingRef.current = false;
    timeouts.clearReset();
  }, [timeouts]);

  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      updateFromEvent(event);
      // onMomentumScrollEnd is not guaranteed for short or slow drags, so the
      // shared 100ms settle ends the drag unless a real fling replaces it.
      timeouts.endDrag(settleMotion);
    },
    [timeouts, updateFromEvent]
  );

  const handleMomentumScrollBegin = useCallback(() => {
    // The fling is bounded by MOMENTUM_BOUND_MS so a dropped momentum end
    // cannot leave the sheet stuck in user-scrolling state forever.
    timeouts.beginMomentum(settleMotion);
  }, [timeouts]);

  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      timeouts.endMomentum(settleMotion);
      updateFromEvent(event);
    },
    [updateFromEvent, timeouts]
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const didContentHeightChange = height !== lastContentHeightRef.current;
      lastContentHeightRef.current = height;
      if (!enabled) {
        return;
      }
      if (
        shouldFollowSessionContentSize({
          isUserScrolling: motionIsMoving(timeouts.motionRef.current),
          shouldAutoScroll: shouldAutoScrollRef.current,
          didContentHeightChange,
        })
      ) {
        scrollToLatest();
      }
    },
    [enabled, scrollToLatest, timeouts]
  );

  // Pins the first paint to the bottom when the modal shows: onLayout fires
  // when the ScrollView's own frame settles, even if no content-size change
  // is delivered for the already-present text.
  const handleLayout = useCallback(() => {
    if (!enabled) {
      return;
    }
    if (
      shouldScheduleSessionAutoScroll({
        isAutoScrolling: isAutoScrollingRef.current,
        isUserScrolling: motionIsMoving(timeouts.motionRef.current),
        shouldAutoScroll: shouldAutoScrollRef.current,
      })
    ) {
      scrollToLatest();
    }
  }, [enabled, scrollToLatest, timeouts]);

  return {
    scrollRef,
    handleScroll,
    handleScrollBeginDrag,
    handleScrollEndDrag,
    handleMomentumScrollBegin,
    handleMomentumScrollEnd,
    handleContentSizeChange,
    handleLayout,
  };
}
