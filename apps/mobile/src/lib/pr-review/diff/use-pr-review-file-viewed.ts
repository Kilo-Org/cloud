// Per-file viewed state for the PR diff list. Each file row subscribes to its
// own path in the viewed-files store, so toggling one file only re-renders that
// row's toggle control and the header count — never the list or sibling rows.

import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';

import {
  applyViewedFilesToggle,
  getViewedFileSnapshot,
  subscribeViewedFile,
} from '@/lib/pr-review/diff/viewed-files-store';
import { viewedFilesKey, type ViewedFilesRef } from '@/lib/pr-review/viewed-files';

/** The provider-scoped PR identity a viewed toggle reads and writes under. */
export type PrReviewViewedScope = {
  readonly ref: ViewedFilesRef;
  readonly headSha: string;
};

/**
 * Subscribe to one path's viewed state for a PR. Re-subscribes when the path
 * changes, so a recycled FlashList cell reads and toggles the live item's path
 * instead of a stale closure.
 */
export function usePrReviewFileViewed(ref: ViewedFilesRef, headSha: string, path: string) {
  // The latest ref, without re-subscribing: a caller may hand a fresh object
  // each render while the identity (and so the store key) is unchanged.
  const refRef = useRef(ref);
  refRef.current = ref;

  const identity = viewedFilesKey(ref);
  const subscribe = useMemo(
    () => (listener: () => void) => subscribeViewedFile(refRef.current, headSha, path, listener),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the identity string, head SHA, and path are the subscription keys
    [identity, headSha, path]
  );
  const getSnapshot = useMemo(
    () => () => getViewedFileSnapshot(refRef.current, headSha, path),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the identity string, head SHA, and path are the subscription keys
    [identity, headSha, path]
  );

  const viewed = useSyncExternalStore(subscribe, getSnapshot);

  const toggle = useCallback(async () => {
    await applyViewedFilesToggle(refRef.current, headSha, path);
  }, [headSha, path]);

  return useMemo(() => ({ viewed, toggle }), [viewed, toggle]);
}
