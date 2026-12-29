'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type {
  SessionManager,
  PreparationAttempt,
  SessionCommit,
  OlderMessagesError,
} from '@kilocode/cloud-agent-sdk';
import type { StoredMessage } from '../types';
import {
  OLDER_MESSAGES_NEAR_BOTTOM_PX,
  shouldAnnounceOlderMessagesArrival,
  useOlderMessagesPagination,
} from '../older-messages-scroll';
import {
  planResumeAttempt,
  resumeAnchorForTranscript,
  sendTakesOverResume,
  type ResumeAnchor,
} from '../resume-anchor';
import { useTranscriptAutoScroll } from '../transcript-auto-scroll';
const MAX_RESUME_OLDER_PAGES = 8;

function pauseWhenAwayOrScrolledUp({
  scrolledUp,
  distanceFromBottom,
}: {
  scrolledUp: boolean;
  distanceFromBottom: number;
}) {
  return scrolledUp || distanceFromBottom >= OLDER_MESSAGES_NEAR_BOTTOM_PX;
}

type ResumeState = {
  key: string;
  attempts: number;
  done: boolean;
};

/**
 * The scroll target for a resolved anchor: the first of the anchor's candidate
 * ids that is in the DOM. A group can render no element at all — an
 * all-invisible assistant turn draws nothing — and such a group is invisible by
 * design, so the anchor falls to the nearest rendered group after it instead of
 * looking like an unloaded message. Every probed group is already in the loaded
 * window, so a hit never needs an older page.
 *
 * Scan `[data-message-id]` once and resolve every candidate against the map,
 * keeping the first element per id in document order.
 */
export function findAnchorElement(
  container: HTMLElement,
  selectorIds: readonly string[]
): HTMLElement | null {
  if (selectorIds.length === 0) return null;

  const elementsById = new Map<string, HTMLElement>();
  for (const element of container.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const messageId = element.dataset.messageId;
    if (messageId !== undefined && !elementsById.has(messageId)) {
      elementsById.set(messageId, element);
    }
  }
  for (const selectorId of selectorIds) {
    const element = elementsById.get(selectorId);
    if (element) return element;
  }
  return null;
}

export type ResumeAnchorCache = {
  readonly staticMessages: readonly StoredMessage[];
  readonly dynamicMessages: readonly StoredMessage[];
  readonly preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>;
  readonly commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>;
  readonly anchorMessageId: string | null;
  readonly anchor: ResumeAnchor | null;
};

/**
 * Single-entry memo for the resume-anchor resolution: reuse the cached anchor
 * only while every input that shapes transcript grouping is referentially
 * unchanged, and recompute otherwise.
 */
export function cachedResumeAnchorForTranscript(
  cached: ResumeAnchorCache | null,
  staticMessages: readonly StoredMessage[],
  dynamicMessages: readonly StoredMessage[],
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>,
  anchorMessageId: string | null
): ResumeAnchorCache {
  if (
    cached &&
    cached.anchorMessageId === anchorMessageId &&
    cached.staticMessages === staticMessages &&
    cached.dynamicMessages === dynamicMessages &&
    cached.preparationByMessageId === preparationByMessageId &&
    cached.commitsAfterMessage === commitsAfterMessage
  ) {
    return cached;
  }
  return {
    staticMessages,
    dynamicMessages,
    preparationByMessageId,
    commitsAfterMessage,
    anchorMessageId,
    anchor: resumeAnchorForTranscript(
      [...staticMessages, ...dynamicMessages],
      preparationByMessageId,
      commitsAfterMessage,
      anchorMessageId
    ),
  };
}

type CloudThreadScrollInput = {
  manager: SessionManager;
  sessionIdFromParams: string | null;
  anchorMessageIdFromParams: string | null;
  chatTabActive: boolean;
  transcriptVisible: boolean;
  transcriptReady: boolean;
  staticMessages: StoredMessage[];
  dynamicMessages: StoredMessage[];
  hasOlderMessages: boolean;
  isLoadingOlderMessages: boolean;
  olderMessagesError: OlderMessagesError | null;
  isLoading: boolean;
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>;
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>;
};
export function useCloudThreadScroll({
  manager,
  sessionIdFromParams,
  anchorMessageIdFromParams,
  chatTabActive,
  transcriptVisible,
  transcriptReady,
  staticMessages,
  dynamicMessages,
  hasOlderMessages,
  isLoadingOlderMessages,
  olderMessagesError,
  isLoading,
  preparationByMessageId,
  commitsAfterMessage,
}: CloudThreadScrollInput) {
  const transcriptMessageCount = staticMessages.length + dynamicMessages.length;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatUI = useAtomValue(manager.atoms.chatUI);
  const setChatUI = useSetAtom(manager.atoms.chatUI);
  const transcriptPositionedRef = useRef(false);
  const wasNearBottomRef = useRef(true);
  const olderArrivalInitializedRef = useRef(false);
  const olderArrivalCountRef = useRef(0);
  const olderArrivalNewestKeyRef = useRef<string | null>(null);
  const [olderArrivalAnnouncement, setOlderArrivalAnnouncement] = useState('');
  const resumeStateRef = useRef<ResumeState | null>(null);
  const resumeAnchorCacheRef = useRef<ResumeAnchorCache | null>(null);

  const setTranscriptFollow = useCallback(
    (follow: boolean) => setChatUI({ shouldAutoScroll: follow }),
    [setChatUI]
  );
  const handleBeforeUserScroll = useCallback(() => {
    // A real user scroll takes over from a resume that is still looking for its
    // anchor, so the transcript stops moving under the user.
    const resumeState = resumeStateRef.current;
    if (resumeState && !resumeState.done) {
      resumeState.done = true;
      resumeAnchorCacheRef.current = null;
    }
  }, []);
  const {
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
    handleScroll: handleTranscriptScroll,
    setFollow,
  } = useTranscriptAutoScroll({
    scrollContainerRef,
    setFollow: setTranscriptFollow,
    pauseWhen: pauseWhenAwayOrScrolledUp,
    resumeDistancePx: OLDER_MESSAGES_NEAR_BOTTOM_PX,
    scrollEnabled: transcriptVisible,
    onBeforeUserScroll: handleBeforeUserScroll,
  });

  const loadOlderMessages = useCallback(() => manager.loadOlderMessages(), [manager]);
  const { requestOlderMessages, tryLoadOlderFromScroll } = useOlderMessagesPagination({
    scrollElementRef: scrollContainerRef,
    scrollContentRef: messagesContentRef,
    hasOlderMessages,
    isLoadingOlderMessages,
    olderMessagesError,
    onLoad: loadOlderMessages,
    isProgrammaticScrollRef: isAutoScrollingRef,
    lastScrollTopRef,
    resetKey: sessionIdFromParams,
    overflowCheckKey: `${chatTabActive}:${staticMessages.length + dynamicMessages.length}`,
    ready: transcriptReady,
    initialPositionedRef: transcriptPositionedRef,
  });

  const handleScroll = useCallback(() => {
    handleTranscriptScroll(({ scrollElement, distanceFromBottom }) => {
      tryLoadOlderFromScroll(scrollElement.scrollTop);

      const isNearBottom = distanceFromBottom < OLDER_MESSAGES_NEAR_BOTTOM_PX;
      if (isNearBottom && !wasNearBottomRef.current) {
        manager.trimRetainedHistory();
      }
      wasNearBottomRef.current = isNearBottom;
    });
  }, [handleTranscriptScroll, manager, tryLoadOlderFromScroll]);

  useLayoutEffect(() => {
    // An in-progress resume has already paused auto-scroll and owns the
    // position; do not let an atom write (e.g. a session reset) re-enable it.
    const resumeState = resumeStateRef.current;
    if (resumeState && !resumeState.done) return;
    shouldAutoScrollRef.current = chatUI.shouldAutoScroll;
  }, [chatUI.shouldAutoScroll]);

  useLayoutEffect(() => {
    resetAutoScroll();
    transcriptPositionedRef.current = false;
    resumeStateRef.current =
      sessionIdFromParams && anchorMessageIdFromParams
        ? {
            key: `${sessionIdFromParams}\u0000${anchorMessageIdFromParams}`,
            attempts: 0,
            done: false,
          }
        : null;
    setFollow(!resumeStateRef.current);
    lastScrollTopRef.current = 0;
    wasNearBottomRef.current = true;
    olderArrivalInitializedRef.current = false;
    olderArrivalCountRef.current = 0;
    olderArrivalNewestKeyRef.current = null;
    resumeAnchorCacheRef.current = null;
    setOlderArrivalAnnouncement('');
    setShowScrollButton(false);
  }, [
    anchorMessageIdFromParams,
    lastScrollTopRef,
    resetAutoScroll,
    sessionIdFromParams,
    setFollow,
    setShowScrollButton,
  ]);

  useLayoutEffect(() => {
    if (!chatTabActive || !transcriptVisible) {
      cancelScheduledAutoScroll();
      transcriptPositionedRef.current = false;
    }
  }, [cancelScheduledAutoScroll, chatTabActive, transcriptVisible]);

  useLayoutEffect(() => {
    if (!transcriptVisible || !chatTabActive || transcriptMessageCount === 0) return;
    if (transcriptPositionedRef.current) return;
    transcriptPositionedRef.current = true;
    scrollToBottomNow();
  }, [
    anchorMessageIdFromParams,
    chatTabActive,
    scrollToBottomNow,
    sessionIdFromParams,
    transcriptMessageCount,
    transcriptVisible,
  ]);

  useLayoutEffect(() => {
    if (!transcriptVisible || !chatTabActive || !chatUI.shouldAutoScroll) return;
    scrollToBottomNow();
  }, [
    staticMessages,
    dynamicMessages,
    chatTabActive,
    chatUI.shouldAutoScroll,
    scrollToBottomNow,
    transcriptVisible,
  ]);

  useEffect(() => {
    if (!transcriptVisible || !chatTabActive || !chatUI.shouldAutoScroll) return;
    if (typeof ResizeObserver === 'undefined') return;

    const content = messagesContentRef.current;
    if (!content) return;

    // Resize callbacks run after layout and before paint, so pinning here keeps
    // growth that bypasses the message effect (status rows, late layout) from
    // showing for a frame; the scheduled pass still catches later layout.
    const observer = new ResizeObserver(() => {
      scrollToBottomNow();
      scheduleScrollToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [
    chatTabActive,
    chatUI.shouldAutoScroll,
    scheduleScrollToBottom,
    scrollToBottomNow,
    transcriptVisible,
  ]);

  const newestTranscriptMessageId =
    dynamicMessages.at(-1)?.info.id ?? staticMessages.at(-1)?.info.id ?? null;

  useEffect(() => {
    if (!transcriptReady) return;
    if (
      shouldAnnounceOlderMessagesArrival({
        wasInitialized: olderArrivalInitializedRef.current,
        previousCount: olderArrivalCountRef.current,
        nextCount: transcriptMessageCount,
        previousNewestKey: olderArrivalNewestKeyRef.current,
        nextNewestKey: newestTranscriptMessageId,
      })
    ) {
      setOlderArrivalAnnouncement('Earlier messages loaded');
    }
    olderArrivalInitializedRef.current = true;
    olderArrivalCountRef.current = transcriptMessageCount;
    olderArrivalNewestKeyRef.current = newestTranscriptMessageId;
  }, [newestTranscriptMessageId, transcriptMessageCount, transcriptReady]);

  // One shot per (session, anchor): land the anchor message at the top of the
  // transcript, loading older pages while it still sits before the loaded
  // window. A real user scroll or a send ends the attempt, and so does an
  // anchor the run cannot reach: an id absent from the loaded window after 8
  // pages, no older history to search, a failed older page, or a group that
  // renders no element. Each ends it by opening exactly as an anchor-less link
  // does: at the bottom, following new output. The transcript container starts
  // at `scrollTop = 0`, so leaving the paused resume behind would strand the
  // reader on the oldest loaded message with follow off.
  useLayoutEffect(() => {
    if (!transcriptVisible) return;
    if (!chatTabActive || !sessionIdFromParams || !anchorMessageIdFromParams) return;
    if (isLoading) return;

    const key = `${sessionIdFromParams}\u0000${anchorMessageIdFromParams}`;
    const previous = resumeStateRef.current;
    const state: ResumeState =
      previous && previous.key === key ? previous : { key, attempts: 0, done: false };
    resumeStateRef.current = state;
    if (state.done) {
      resumeAnchorCacheRef.current = null;
      return;
    }

    // The resume owns the scroll for this view: pause auto-scroll now, and
    // cancel anything already scheduled, so neither an in-flight frame nor the
    // auto-scroll effect can snap the transcript to the bottom while older
    // pages load toward the anchor.
    setFollow(false);
    cancelScheduledAutoScroll();

    // The page the resume requested is still in flight. Wait for it to land
    // without regrouping the transcript or scanning the DOM; the status change
    // reruns this effect once the page resolves or fails.
    if (isLoadingOlderMessages && state.attempts > 0) return;

    // The snapshot for this session has not painted yet; wait for its commit.
    if (staticMessages.length === 0 && dynamicMessages.length === 0 && !hasOlderMessages) return;

    // Group exactly as the transcript renders (same preparation rows and commit
    // anchors), or the anchor resolves against boundaries the renderer does not
    // have and lands on an earlier rendered group. Reuse the previous anchor
    // while those grouping inputs are unchanged.
    const anchorCache = cachedResumeAnchorForTranscript(
      resumeAnchorCacheRef.current,
      staticMessages,
      dynamicMessages,
      preparationByMessageId,
      commitsAfterMessage,
      anchorMessageIdFromParams
    );
    resumeAnchorCacheRef.current = anchorCache;
    const anchor = anchorCache.anchor;
    const container = scrollContainerRef.current;
    const element = anchor && container ? findAnchorElement(container, anchor.selectorIds) : null;
    if (!element && !transcriptReady) return;

    const step = planResumeAttempt({
      anchorRendered: element !== null && container !== null,
      anchorResolved: anchor !== null,
      attempts: state.attempts,
      maxOlderPages: MAX_RESUME_OLDER_PAGES,
      hasOlderMessages,
      isLoadingOlderMessages,
      hasOlderMessagesError: olderMessagesError !== null,
    });

    if (step === 'scroll' && element && container) {
      state.done = true;
      resumeAnchorCacheRef.current = null;
      scrollToProgrammaticPosition(element.offsetTop);
      return;
    }

    if (step === 'follow-tail') {
      // The anchor cannot be reached — a deleted or trimmed message, an id past
      // the page bound, an older page that failed to load, or a group that
      // renders no element — so no later attempt can reach it. Give up the way
      // an anchor-less link opens: follow the tail again, so the reader lands
      // at the bottom instead of staying paused on the oldest loaded message
      // with follow off (the mobile `?at=` contract).
      setFollow(true);
      scheduleScrollToBottom();
      state.done = true;
      resumeAnchorCacheRef.current = null;
      return;
    }

    if (step === 'load-older') {
      state.attempts += 1;
      requestOlderMessages();
    }
  }, [
    anchorMessageIdFromParams,
    cancelScheduledAutoScroll,
    chatTabActive,
    commitsAfterMessage,
    dynamicMessages,
    hasOlderMessages,
    isLoading,
    isLoadingOlderMessages,
    olderMessagesError,
    preparationByMessageId,
    requestOlderMessages,
    scheduleScrollToBottom,
    scrollToProgrammaticPosition,
    sessionIdFromParams,
    setFollow,
    staticMessages,
    transcriptReady,
    transcriptVisible,
  ]);

  const captureSendPosition = useCallback(() => resumeStateRef.current, []);
  const followAcceptedSend = useCallback(
    (previous: ResumeState | null) => {
      if (!sendTakesOverResume(previous, resumeStateRef.current)) return;
      if (previous) previous.done = true;
      resumeAnchorCacheRef.current = null;
      setFollow(true);
      scheduleScrollToBottom();
    },
    [scheduleScrollToBottom, setFollow]
  );
  return {
    scrollContainerRef,
    messagesContentRef,
    messagesEndRef,
    showScrollButton,
    olderArrivalAnnouncement,
    requestOlderMessages,
    handleScroll,
    scrollToBottom,
    scheduleScrollToBottom,
    captureSendPosition,
    followAcceptedSend,
  };
}
