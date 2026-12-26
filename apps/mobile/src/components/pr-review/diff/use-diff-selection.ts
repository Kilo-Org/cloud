// Selection state hook for the PR diff file list. Encapsulates the
// reducer-driven line selection, the bridge mirror, the selection view
// used for row highlight, and the side-by-side mode guard that clears
// the selection. Extracted to keep `pr-diff-file-list.tsx` under the
// max-lines limit.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { type LineTapArgs } from '@/components/pr-review/diff/pr-diff-file-list-render';
import {
  clearDiffSelection,
  type DiffSelection,
  getDiffSelection,
  setDiffSelection,
  subscribeDiffSelection,
} from '@/lib/pr-review/diff-selection-bridge';
import { type SelectionState, selectLine } from '@/lib/pr-review/diff-selection';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';
import { type DiffViewMode } from '@/lib/pr-review/diff/pr-diff-list-items';

type UseDiffSelectionArgs = {
  owner: string;
  repo: string;
  number: number;
  /** The provider ref (identity rule 17) the selection bridge keys under. */
  ref?: ProviderPrRef;
  viewMode: DiffViewMode;
  isTablet: boolean;
};

type UseDiffSelectionResult = {
  selection: SelectionState | null;
  selectionView: SelectionState | null;
  handleLineTap: (args: LineTapArgs) => void;
  clearSelection: () => void;
};

export function useDiffSelection({
  owner,
  repo,
  number,
  ref,
  viewMode,
  isTablet,
}: UseDiffSelectionArgs): UseDiffSelectionResult {
  const getSnapshot = useCallback(
    () => getDiffSelection({ owner, repo, number, ref }),
    [owner, repo, number, ref]
  );
  const bridgeSelection = useSyncExternalStore(subscribeDiffSelection, getSnapshot);
  const selection = useMemo(
    () => (bridgeSelection ? selectionStateFromBridge(bridgeSelection) : null),
    [bridgeSelection]
  );

  // Selection/commenting is a unified-view interaction; switching to
  // side-by-side drops any active selection so a stale unified
  // selection doesn't leave the floating affordance up.
  useEffect(() => {
    if (isTablet && viewMode === 'side-by-side') {
      clearDiffSelection({ owner, repo, number, ref });
    }
  }, [isTablet, viewMode, owner, repo, number, ref]);

  // Drop this PR's bridge entry when the diff unmounts or its identity
  // changes so a stale selection can never leak into the composer.
  useEffect(
    () => () => {
      clearDiffSelection({ owner, repo, number, ref });
    },
    [owner, repo, number, ref]
  );

  // Diff-line tap producer: build the per-side line-number → text map
  // for this hunk, run the reducer against the bridge's current entry,
  // and write the result back as the single source of truth.
  const handleLineTap = useCallback(
    (args: LineTapArgs) => {
      const map = new Map<number, string>();
      for (const hunkLine of args.hunk.lines) {
        const key = args.side === 'LEFT' ? hunkLine.oldLine : hunkLine.newLine;
        if (key !== undefined) {
          map.set(key, hunkLine.text);
        }
      }
      const identity = { owner, repo, number, ref };
      const current = getDiffSelection(identity);
      const next = selectLine(
        current ? selectionStateFromBridge(current) : null,
        {
          path: args.filePath,
          side: args.side,
          line: args.line,
          hunkKey: args.hunkKey,
          text: args.text,
        },
        map
      );
      const nextSelection: DiffSelection = {
        owner,
        repo,
        number,
        ref,
        path: next.path,
        side: next.side,
        line: next.line,
        ...(next.startLine !== next.line ? { startLine: next.startLine } : {}),
        hunkKey: next.hunkKey,
        selectedText: next.selectedText,
      };
      setDiffSelection(nextSelection);
    },
    [owner, repo, number, ref]
  );

  const clearSelection = useCallback(() => {
    clearDiffSelection({ owner, repo, number, ref });
  }, [owner, repo, number, ref]);

  return { selection, selectionView: selection, handleLineTap, clearSelection };
}

function selectionStateFromBridge(selection: DiffSelection): SelectionState {
  return {
    path: selection.path,
    side: selection.side,
    hunkKey: selection.hunkKey ?? '',
    startLine: selection.startLine ?? selection.line,
    line: selection.line,
    selectedText: selection.selectedText,
  };
}
