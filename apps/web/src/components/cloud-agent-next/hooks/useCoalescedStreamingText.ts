'use client';

import { useEffect, useRef, useState } from 'react';

export const STREAMING_COALESCE_MS = 64;

/**
 * Coalesces rapid streaming text updates onto a trailing cadence while returning
 * the full text immediately once streaming completes.
 */
export function useCoalescedStreamingText(text: string, isStreaming = false): string {
  const streaming = Boolean(isStreaming);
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
