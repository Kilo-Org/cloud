'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export const WORKTREE_REVIEW_DRAFT_DEBOUNCE_MS = 250;

export type WorktreeReviewDraftControls = {
  flush: () => void;
  cancel: () => void;
};

function clearPendingTimer(timer: { current: ReturnType<typeof setTimeout> | null }) {
  if (timer.current !== null) {
    clearTimeout(timer.current);
    timer.current = null;
  }
}

export function useWorktreeReviewDraft<Identity = undefined>({
  value,
  identity,
  sameIdentity = Object.is,
  disabled = false,
  onCommit,
  controls,
  flushOnUnmount = true,
}: {
  value: string;
  identity?: Identity;
  sameIdentity?: (left: Identity, right: Identity) => boolean;
  disabled?: boolean;
  onCommit: (value: string) => void;
  controls?: { current: WorktreeReviewDraftControls | null };
  flushOnUnmount?: boolean | (() => boolean);
}) {
  const [localValue, setLocalValue] = useState(value);
  const syncedValue = useRef(value);
  const committedValue = useRef(value);
  const latestValue = useRef(value);
  const identityRef = useRef<Identity | undefined>(identity);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const flushOnUnmountRef = useRef(flushOnUnmount);
  flushOnUnmountRef.current = flushOnUnmount;
  const commitRef = useRef<() => void>(() => {});
  const cancelRef = useRef<() => void>(() => {});

  commitRef.current = () => {
    clearPendingTimer(timer);
    const next = latestValue.current;
    if (disabledRef.current || next === committedValue.current) return;
    committedValue.current = next;
    onCommitRef.current(next);
  };

  cancelRef.current = () => {
    clearPendingTimer(timer);
    latestValue.current = committedValue.current;
    setLocalValue(previous =>
      previous === committedValue.current ? previous : committedValue.current
    );
  };

  useEffect(() => {
    if (identity !== undefined) {
      if (!sameIdentity(identityRef.current as Identity, identity)) {
        identityRef.current = identity;
        clearPendingTimer(timer);
        syncedValue.current = value;
        committedValue.current = value;
        latestValue.current = value;
        setLocalValue(value);
        return;
      }
      identityRef.current = identity;
    }
    if (value === syncedValue.current) return;
    syncedValue.current = value;
    if (value === committedValue.current) return;
    clearPendingTimer(timer);
    committedValue.current = value;
    latestValue.current = value;
    setLocalValue(value);
  }, [identity, sameIdentity, value]);

  useEffect(() => {
    if (!disabled) return;
    clearPendingTimer(timer);
    latestValue.current = committedValue.current;
    setLocalValue(previous =>
      previous === committedValue.current ? previous : committedValue.current
    );
  }, [disabled]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const commitPending = () => commitRef.current();
    const commitIfHidden = () => {
      if (document.visibilityState === 'hidden') commitRef.current();
    };
    window.addEventListener('pagehide', commitPending);
    document.addEventListener('visibilitychange', commitIfHidden);
    return () => {
      window.removeEventListener('pagehide', commitPending);
      document.removeEventListener('visibilitychange', commitIfHidden);
    };
  }, []);

  useEffect(() => {
    if (!controls) return;
    const handle: WorktreeReviewDraftControls = {
      flush: () => commitRef.current(),
      cancel: () => cancelRef.current(),
    };
    controls.current = handle;
    return () => {
      if (controls.current === handle) controls.current = null;
    };
  }, [controls]);

  useEffect(
    () => () => {
      const shouldFlush =
        typeof flushOnUnmountRef.current === 'function'
          ? flushOnUnmountRef.current()
          : flushOnUnmountRef.current;
      if (shouldFlush) commitRef.current();
      else clearPendingTimer(timer);
    },
    []
  );

  const handleChange = useCallback((next: string) => {
    if (disabledRef.current) return;
    setLocalValue(next);
    latestValue.current = next;
    clearPendingTimer(timer);
    timer.current = setTimeout(() => {
      timer.current = null;
      commitRef.current();
    }, WORKTREE_REVIEW_DRAFT_DEBOUNCE_MS);
  }, []);

  const flush = useCallback(() => commitRef.current(), []);
  const cancel = useCallback(() => cancelRef.current(), []);

  return { value: localValue, onChange: handleChange, flush, cancel };
}
