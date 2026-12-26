'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

const DEFAULT_SHOW_BUTTON_DISTANCE_PX = 20;

export type TranscriptUserScrollContext = {
  scrollElement: HTMLDivElement;
  distanceFromBottom: number;
};

type UseTranscriptAutoScrollOptions = {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  setFollow: (follow: boolean) => void;
  pauseWhen: (context: { scrolledUp: boolean; distanceFromBottom: number }) => boolean;
  resumeDistancePx: number;
  showButtonDistancePx?: number;
  scrollEnabled?: boolean;
  initialFollow?: boolean;
  onBeforeUserScroll?: () => void;
};

/**
 * Shared transcript auto-scroll controller: follow intent, programmatic-scroll
 * tracking, the scheduled rAF/timeout passes, and user-scroll follow
 * transitions. Callers supply their surface-specific follow policy and state.
 */
export function useTranscriptAutoScroll({
  scrollContainerRef,
  setFollow: setFollowValue,
  pauseWhen,
  resumeDistancePx,
  showButtonDistancePx = DEFAULT_SHOW_BUTTON_DISTANCE_PX,
  scrollEnabled = true,
  initialFollow = true,
  onBeforeUserScroll,
}: UseTranscriptAutoScrollOptions) {
  const [showScrollButton, setShowScrollButton] = useState(false);

  // Flag to distinguish programmatic scrolls from user scrolls.
  // Without this, auto-scroll's scrollTo fires handleScroll which re-enables
  // shouldAutoScroll, making it impossible for the user to scroll away during streaming.
  const isAutoScrollingRef = useRef(false);
  const autoScrollRunRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  // Mirrors the follow state so a scroll already scheduled (rAF or timeout)
  // re-checks the latest intent when it runs, not the value captured when it
  // was scheduled. Callers can reset this synchronously before a state update
  // lands, so an in-flight auto-scroll cannot override the new position.
  const shouldAutoScrollRef = useRef(initialFollow);

  const autoScrollFrameRef = useRef(0);
  const followUpAutoScrollFrameRef = useRef(0);
  const delayedAutoScrollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelScheduledAutoScroll = useCallback(() => {
    cancelAnimationFrame(autoScrollFrameRef.current);
    cancelAnimationFrame(followUpAutoScrollFrameRef.current);
    autoScrollFrameRef.current = 0;
    followUpAutoScrollFrameRef.current = 0;
    if (delayedAutoScrollRef.current !== null) {
      clearTimeout(delayedAutoScrollRef.current);
      delayedAutoScrollRef.current = null;
    }
  }, []);

  const resetAutoScroll = useCallback(() => {
    cancelScheduledAutoScroll();
    autoScrollRunRef.current += 1;
    isAutoScrollingRef.current = false;
  }, [cancelScheduledAutoScroll]);

  const setFollow = useCallback(
    (follow: boolean) => {
      shouldAutoScrollRef.current = follow;
      setFollowValue(follow);
    },
    [setFollowValue]
  );

  const scrollProgrammatically = useCallback((el: HTMLDivElement, scroll: () => void) => {
    const scrollRun = autoScrollRunRef.current + 1;
    autoScrollRunRef.current = scrollRun;
    isAutoScrollingRef.current = true;
    scroll();
    lastScrollTopRef.current = el.scrollTop;

    requestAnimationFrame(() => {
      if (autoScrollRunRef.current === scrollRun) {
        isAutoScrollingRef.current = false;
      }
    });
  }, []);

  const scrollToBottomNow = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || el.hidden) return;
    if (!shouldAutoScrollRef.current) return;

    setShowScrollButton(false);
    // Already pinned: no scroll event will follow, so do not mark the next
    // frame's scroll as programmatic or a reader's scroll in it is ignored.
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    scrollProgrammatically(el, () => {
      el.scrollTop = el.scrollHeight;
    });
  }, [scrollContainerRef, scrollProgrammatically]);

  const scheduleScrollToBottom = useCallback(() => {
    if (!shouldAutoScrollRef.current) return;

    cancelScheduledAutoScroll();

    autoScrollFrameRef.current = requestAnimationFrame(() => {
      autoScrollFrameRef.current = 0;
      if (!shouldAutoScrollRef.current) return;
      scrollToBottomNow();
      followUpAutoScrollFrameRef.current = requestAnimationFrame(() => {
        followUpAutoScrollFrameRef.current = 0;
        if (shouldAutoScrollRef.current) scrollToBottomNow();
      });
      delayedAutoScrollRef.current = setTimeout(() => {
        delayedAutoScrollRef.current = null;
        if (shouldAutoScrollRef.current) scrollToBottomNow();
      }, 100);
    });
  }, [cancelScheduledAutoScroll, scrollToBottomNow]);

  useEffect(
    () => () => {
      resetAutoScroll();
    },
    [resetAutoScroll]
  );

  const scrollToProgrammaticPosition = useCallback(
    (top: number) => {
      const el = scrollContainerRef.current;
      if (!el || el.hidden) return;
      scrollProgrammatically(el, () => {
        el.scrollTop = top;
      });
    },
    [scrollContainerRef, scrollProgrammatically]
  );

  const handleScroll = useCallback(
    (onUserScroll?: (context: TranscriptUserScrollContext) => void) => {
      const el = scrollContainerRef.current;
      if (!el) return;
      if (!scrollEnabled) {
        lastScrollTopRef.current = el.scrollTop;
        return;
      }
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowScrollButton(distanceFromBottom > showButtonDistancePx);

      if (isAutoScrollingRef.current) {
        lastScrollTopRef.current = el.scrollTop;
        return;
      }

      onBeforeUserScroll?.();

      const scrolledUp = el.scrollTop < lastScrollTopRef.current;
      lastScrollTopRef.current = el.scrollTop;

      if (pauseWhen({ scrolledUp, distanceFromBottom })) {
        if (shouldAutoScrollRef.current) setFollow(false);
        cancelScheduledAutoScroll();
      } else if (distanceFromBottom < resumeDistancePx) {
        if (!shouldAutoScrollRef.current) setFollow(true);
      }

      onUserScroll?.({ scrollElement: el, distanceFromBottom });
    },
    [
      cancelScheduledAutoScroll,
      onBeforeUserScroll,
      pauseWhen,
      resumeDistancePx,
      scrollContainerRef,
      scrollEnabled,
      setFollow,
      showButtonDistancePx,
    ]
  );

  const scrollToBottom = useCallback(() => {
    setFollow(true);
    scheduleScrollToBottom();
  }, [scheduleScrollToBottom, setFollow]);

  return {
    showScrollButton,
    setShowScrollButton,
    shouldAutoScrollRef,
    isAutoScrollingRef,
    lastScrollTopRef,
    scrollToBottomNow,
    scheduleScrollToBottom,
    scrollToBottom,
    cancelScheduledAutoScroll,
    resetAutoScroll,
    scrollToProgrammaticPosition,
    handleScroll,
    setFollow,
  };
}
