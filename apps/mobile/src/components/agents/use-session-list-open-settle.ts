import { useCallback, useEffect, useRef, useState } from 'react';

import {
  getSessionTranscriptItemMessageId,
  type SessionTranscriptItem,
} from '@/components/agents/session-transcript';

/**
 * A transcript does not paint in its final position on its first frame. The
 * list lays the rows out at their natural offsets, applies the bottom-start
 * adjustment margin, and only then scrolls to the newest row. Measured on the
 * device, the time marker above the newest rows, and every row around it, moves
 * by the transcript's whole overflow a beat after the rows were already on
 * screen.
 *
 * This state answers one question for the list and the chrome around it: are
 * the rows final yet? It says no while the content keeps changing height or the
 * viewport keeps changing, and yes once both have been still for a quiet
 * window. The gate stays behind the loading skeleton until then, so the first
 * frame the transcript is seen in is the position it keeps. The host owns this
 * state for a displayed transcript so the gate and the surrounding chrome read
 * the same verdict in the same commit.
 *
 * An anchored open (`?at=`) is not following the tail: it lands on its own row
 * through the resume schedule, so it starts settled and reveals at once.
 */
const OPEN_SETTLE_QUIET_MS = 150;

/**
 * The quiet window is what normally reveals the rows. This cap only exists so a
 * list that never stops measuring cannot hide the transcript.
 */
const OPEN_SETTLE_LIMIT_MS = 1500;

export type SessionListOpenSettleState = Readonly<{
  /** False while the transcript's rows are still measuring. */
  openSettled: boolean;
  reportContentSizeChange: (height: number) => void;
  reportListLayout: (height: number) => void;
}>;

export type SessionMessageListOpenMode = Readonly<{
  /** The trimmed `?at=` anchor the list resumes on, or null when anchored off. */
  resumeAnchor: string | null;
  /** Whether this open follows the newest row (the tail) rather than an anchor. */
  followTailAtMount: boolean;
}>;

/**
 * Resolves whether a transcript open follows the tail or resumes on an anchor.
 * Shared by the host that owns the open-settle state and the list that consumes
 * it, so both initialize from the same decision.
 */
export function resolveSessionMessageListOpenMode(
  resumeAt: string | null | undefined,
  items: readonly unknown[],
  hasOlderMessages: boolean
): SessionMessageListOpenMode {
  const resumeAnchor =
    resumeAt !== undefined && resumeAt !== null && resumeAt.trim().length > 0
      ? resumeAt.trim()
      : null;
  const anchorIsRow =
    resumeAnchor !== null &&
    items.some(
      item => getSessionTranscriptItemMessageId(item as SessionTranscriptItem) === resumeAnchor
    );
  return {
    resumeAnchor,
    followTailAtMount: !(anchorIsRow || (resumeAnchor !== null && hasOlderMessages)),
  };
}

type OpenSettleParams = Readonly<{
  /**
   * The session this state describes. A mounted list can switch sessions (the
   * Chat tab follows a conversation that moved onto a new session), and the new
   * one has to measure from its own first frame.
   */
  sessionId: string;
  /** Whether this open follows the newest row (the tail) rather than an anchor. */
  followTailAtMount: boolean;
  /**
   * Whether the transcript list is currently rendered. While no list is
   * rendered the state stays settled and its timers are cleared; becoming
   * visible starts a fresh settle for the list's first frame.
   */
  visible?: boolean;
  /**
   * False disables the state machine for a list that was handed a host-owned
   * state instead. Defaults to true.
   */
  enabled?: boolean;
}>;

export function useSessionListOpenSettleState({
  sessionId,
  followTailAtMount,
  visible = true,
  enabled = true,
}: OpenSettleParams): SessionListOpenSettleState {
  const [openSettled, setOpenSettled] = useState(!followTailAtMount);
  // Render-phase reset for a list that switched sessions or became visible:
  // the state belongs to the session and open whose rows it describes.
  const [tracked, setTracked] = useState({ sessionId, visible });
  if (tracked.sessionId !== sessionId || tracked.visible !== visible) {
    if (tracked.sessionId !== sessionId || (!tracked.visible && visible)) {
      setOpenSettled(!followTailAtMount);
    }
    setTracked({ sessionId, visible });
  }
  const openSettledValue = !enabled || !visible ? true : openSettled;
  const settledRef = useRef(openSettledValue);
  settledRef.current = openSettledValue;
  const contentHeightRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const quietTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearQuietTimer = useCallback(() => {
    const timer = quietTimerRef.current;
    if (timer !== null) {
      clearTimeout(timer);
      quietTimerRef.current = null;
    }
  }, []);

  const armQuietTimer = useCallback(() => {
    if (!enabled || !visible || settledRef.current) {
      return;
    }
    // Nothing measured yet: the quiet window only means something once the list
    // has reported both a content height and a viewport, or a slow first
    // measurement would let the rows paint before their position is final. The
    // cap in the effect still reveals a list that never reports either.
    const content = contentHeightRef.current;
    const viewport = viewportHeightRef.current;
    if (content <= 0 || viewport <= 0) {
      return;
    }
    // No fast path for a transcript that fits the viewport: the first reported
    // content height is a measurement in progress, not a verdict, and a short
    // transcript can report a fitting height before the rest of its rows land.
    // The quiet window is short enough to cover both cases.
    clearQuietTimer();
    quietTimerRef.current = setTimeout(() => {
      quietTimerRef.current = null;
      setOpenSettled(true);
    }, OPEN_SETTLE_QUIET_MS);
  }, [clearQuietTimer, enabled, visible]);

  useEffect(() => {
    if (!enabled || !visible || openSettled) {
      clearQuietTimer();
      return undefined;
    }
    const cap = setTimeout(() => {
      setOpenSettled(true);
    }, OPEN_SETTLE_LIMIT_MS);
    // A previous session's content height, and any window armed from it, do not
    // describe this one. The viewport survives the switch: React Native fires
    // `onLayout` only when the frame changes, and a list that swaps sessions in
    // place keeps the frame it measured.
    contentHeightRef.current = 0;
    clearQuietTimer();
    return () => {
      clearTimeout(cap);
      clearQuietTimer();
    };
  }, [clearQuietTimer, enabled, openSettled, sessionId, visible]);

  const reportContentSizeChange = useCallback(
    (height: number) => {
      if (!enabled) {
        return;
      }
      contentHeightRef.current = height;
      armQuietTimer();
    },
    [armQuietTimer, enabled]
  );

  const reportListLayout = useCallback(
    (height: number) => {
      if (!enabled) {
        return;
      }
      viewportHeightRef.current = height;
      armQuietTimer();
    },
    [armQuietTimer, enabled]
  );

  return { openSettled: openSettledValue, reportContentSizeChange, reportListLayout };
}
