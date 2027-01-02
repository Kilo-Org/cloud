'use client';

import { useEffect, useRef, useState } from 'react';

export const STREAMING_COALESCE_MS = 64;

/**
 * Displays a bounded snapshot of rapidly changing streaming text.
 * While streaming, updates render at most once per coalescing window. When
 * streaming ends, the latest text renders immediately and pending timers clear.
 */
export function useStreamingCoalescedText(text: string, streaming: boolean): string {
  const [displayedText, setDisplayedText] = useState(text);
  const latestTextRef = useRef(text);
  const streamingRef = useRef(streaming);
  const lastFlushRef = useRef(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    latestTextRef.current = text;
    streamingRef.current = streaming;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!streaming) {
      clearTimer();
      lastFlushRef.current = Date.now();
      if (displayedText !== text) setDisplayedText(text);
      return;
    }

    if (displayedText === text) {
      clearTimer();
      return;
    }

    const now = Date.now();
    const elapsed = now - lastFlushRef.current;
    if (elapsed >= STREAMING_COALESCE_MS) {
      clearTimer();
      lastFlushRef.current = now;
      setDisplayedText(text);
      return;
    }

    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!streamingRef.current) return;
        lastFlushRef.current = Date.now();
        setDisplayedText(latestTextRef.current);
      }, STREAMING_COALESCE_MS - elapsed);
    }
  }, [displayedText, streaming, text]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    []
  );

  return streaming ? displayedText : text;
}
