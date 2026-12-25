// `renderItem` for the diff FlashList (PR review and session changes).
// Extracted out of `pr-diff-file-list.tsx` so that file stays under the
// max-lines limit. Receives the full set of state needed to switch on item
// kind and dispatch to the right row component.

import { type ReviewSide } from '@kilocode/app-shared/pr-review';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { DiffLine } from '@/components/pr-review/diff/diff-line';
import { type FileViewedToggle } from '@/components/pr-review/diff/pr-diff-file-rows';
import {
  ExpandSeparatorRow,
  FileHeaderRow,
  HunkHeaderRow,
  PaginationRow,
  PatchMissingRow,
  TruncationBannerRow,
} from '@/components/pr-review/diff/pr-diff-rows';
import {
  HunkSideBySideHeader,
  SideBySideRow,
} from '@/components/pr-review/diff/pr-diff-side-by-side-row';
import { collapseOnMarkViewed } from '@/lib/pr-review/diff/collapse-on-mark-viewed';
import { type ExpandSeparatorItem, type ListItem } from '@/lib/pr-review/diff/pr-diff-list-items';
import { type ParsedHunk } from '@/lib/pr-review/diff/parse-patch';
import { applyViewedFilesToggle } from '@/lib/pr-review/diff/viewed-files-store';
import { type ViewedFilesRef } from '@/lib/pr-review/viewed-files';
import { type SelectionState, sideForDiffLineType } from '@/lib/pr-review/diff-selection';

/**
 * A PR review list renders viewed toggles, expand separators, pagination rows,
 * and selectable lines. A session diff is read only: its builder emits none of
 * those (see `DiffFileSource`), so it passes no handlers for them.
 */
type UseDiffRenderItemArgs =
  | {
      source: 'pr';
      viewedRef: ViewedFilesRef;
      headSha: string;
      /** Retries the failed next page (pagination row). */
      onRetryPage: () => void;
      /** Drives the query to completion ("Load all"). */
      onFetchAll: () => void;
      handleLoadContext: (item: ExpandSeparatorItem, windowSize: number) => void;
      setExpanded: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
      /** Producer-side tap handler. Receives the parsed data needed to run
       *  the diff-selection reducer. S7a wires this from `PrDiffFileList`. */
      onLineTap: (args: LineTapArgs) => void;
      /** `null` when no selection; otherwise the current selection range. */
      selection: SelectionState | null;
    }
  | {
      source: 'session';
      setExpanded: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
    };

export type LineTapArgs = {
  filePath: string;
  hunkKey: string;
  side: ReviewSide;
  line: number;
  text: string;
  /** The full hunk — the reducer needs the line-number → text map. */
  hunk: ParsedHunk;
};

/** The one item the per-line tap map is keyed on. */
type DiffLineItem = Extract<ListItem, { kind: 'diff-line' }>;

// A thin per-row host whose only job is to release the line's cached tap
// callback + item when FlashList unmounts the row. `DiffLine`'s memo
// comparator stays on the inner element, so the identity stability the parent
// relies on is unchanged.
function DiffLineRow({
  item,
  onTap,
  isSelected,
  register,
  release,
}: Readonly<{
  item: DiffLineItem;
  onTap: (() => void) | undefined;
  isSelected: boolean;
  register: (item: DiffLineItem) => void;
  release: (key: string) => void;
}>) {
  useEffect(() => {
    register(item);
    return () => {
      release(item.key);
    };
    // `item.key` is the row's identity and `register`/`release` are stable.
    // The item itself is re-registered from `lineTapFor` on every render, so a
    // rebuilt item must not re-run this effect: that would release the cached
    // callback the memo comparator depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.key, register, release]);
  return (
    <DiffLine
      line={item.line}
      language={item.language}
      keyId={item.lineKeyId}
      onTap={onTap}
      isSelected={isSelected}
    />
  );
}

export function useDiffRenderItem(args: UseDiffRenderItemArgs) {
  const { setExpanded } = args;
  const review = args.source === 'pr' ? args : null;
  const viewedRef = review?.viewedRef;
  const headSha = review?.headSha;
  const onRetryPage = review?.onRetryPage;
  const onFetchAll = review?.onFetchAll;
  const handleLoadContext = review?.handleLoadContext;
  const onLineTap = review?.onLineTap;
  const linesSelectable = onLineTap !== undefined;
  const selection = review?.selection ?? null;
  // Identity-stable per-line tap callbacks so `DiffLine`'s memo comparator —
  // which compares `onTap` by reference — can hit. A fresh closure per line per
  // render defeated it, so tapping one line re-rendered every mounted diff row
  // instead of only the rows whose `isSelected` changed. Mirrors
  // `pr-diff-file-navigator.tsx`'s `rowCallbacksRef`: the closures read the
  // latest item and the latest `onLineTap` through refs, so they stay
  // identity-stable (the memo keeps hitting) but never go stale when the item
  // is rebuilt or `onLineTap` changes identity. Each row releases its entry
  // when FlashList unmounts it (see `DiffLineRow`), so the maps stay bounded by
  // the rows actually mounted instead of every line ever rendered.
  const onLineTapRef = useRef(onLineTap);
  onLineTapRef.current = onLineTap;

  // Read the latest `setExpanded` through a ref so the viewed descriptor only
  // depends on the viewed target. A caller that passes an inline setter on each
  // render must not invalidate the descriptor for every file row.
  const setExpandedRef = useRef(setExpanded);
  setExpandedRef.current = setExpanded;

  const lineItemRef = useRef(new Map<string, DiffLineItem>());
  const lineTapRef = useRef(new Map<string, () => void>());

  // Bind the row's current item to its line key. Called on every render of a
  // mounted line, so the cached callback always reads the current item.
  const registerLineItem = useCallback((item: DiffLineItem) => {
    lineItemRef.current.set(item.key, item);
  }, []);

  // Release both maps when a row unmounts. FlashList unmounts cells as they
  // scroll out of its render window; without this, one entry per line ever
  // rendered would be kept for the screen's lifetime — and each retained
  // `DiffLineItem` holds its file's whole parsed patch, so a collapsed or
  // refetched file's lines would never be collected.
  const releaseLine = useCallback((key: string) => {
    lineItemRef.current.delete(key);
    lineTapRef.current.delete(key);
  }, []);

  const lineTapFor = useCallback(
    (item: DiffLineItem) => {
      registerLineItem(item);
      let onTap = lineTapRef.current.get(item.key);
      if (!onTap) {
        onTap = () => {
          const current = lineItemRef.current.get(item.key);
          if (!current) {
            return;
          }
          const side = sideForDiffLineType(current.line.type);
          const lineNumber = side === 'LEFT' ? current.line.oldLine : current.line.newLine;
          const hunk = current.parsed.hunks[current.hunkIndex];
          if (lineNumber === undefined || !hunk) {
            return;
          }
          onLineTapRef.current?.({
            filePath: current.filePath,
            hunkKey: `${current.filePath}:${current.hunkIndex}`,
            side,
            line: lineNumber,
            text: current.line.text,
            hunk,
          });
        };
        lineTapRef.current.set(item.key, onTap);
      }
      return onTap;
    },
    [registerLineItem]
  );

  // One stable descriptor for every file row: the row's own button reads its
  // viewed boolean from the store per path, so a toggle never rebuilds the
  // FlashList item list or this render callback.
  const viewedToggle = useMemo<FileViewedToggle>(() => {
    if (!viewedRef || headSha === undefined) {
      return null;
    }
    return {
      ref: viewedRef,
      headSha,
      onToggle: (path, currentlyViewed) => {
        void applyViewedFilesToggle(viewedRef, headSha, path);
        setExpandedRef.current(prev => collapseOnMarkViewed(prev, path, currentlyViewed));
      },
    };
  }, [viewedRef, headSha]);

  return useCallback(
    ({ item }: { item: ListItem }) => {
      switch (item.kind) {
        case 'truncation-banner': {
          return <TruncationBannerRow text={item.text} />;
        }
        case 'file-header': {
          return (
            <FileHeaderRow
              file={item.file}
              expanded={item.expanded}
              hasDiff={item.hasDiff}
              viewedToggle={viewedToggle}
              onToggleExpand={() => {
                setExpanded(prev => ({ ...prev, [item.file.path]: !prev[item.file.path] }));
              }}
            />
          );
        }
        case 'file-patch-missing': {
          return (
            <PatchMissingRow
              file={item.file}
              viewedToggle={viewedToggle}
              githubUrl={item.githubUrl}
            />
          );
        }
        case 'hunk-header': {
          return <HunkHeaderRow header={item.header} />;
        }
        case 'hunk-side-by-side': {
          return <HunkSideBySideHeader hunk={item.hunk} />;
        }
        case 'side-by-side-row': {
          // Commenting is done from the unified view; side-by-side is read-only.
          return <SideBySideRow row={item.row} language={item.language} rowKeyId={item.rowKeyId} />;
        }
        case 'diff-line': {
          const parsedLine = item.line;
          const side = sideForDiffLineType(parsedLine.type);
          const lineNumber = side === 'LEFT' ? parsedLine.oldLine : parsedLine.newLine;
          const hunk = item.parsed.hunks[item.hunkIndex];
          const isSelectable = linesSelectable && item.selectable !== false;
          return (
            <DiffLineRow
              item={item}
              register={registerLineItem}
              release={releaseLine}
              onTap={
                isSelectable && lineNumber !== undefined && hunk ? lineTapFor(item) : undefined
              }
              isSelected={
                selection !== null &&
                selection.path === item.filePath &&
                selection.side === side &&
                lineNumber !== undefined &&
                lineNumber >= selection.startLine &&
                lineNumber <= selection.line
              }
            />
          );
        }
        case 'expand-separator': {
          return handleLoadContext ? (
            <ExpandSeparatorRow
              item={item}
              onLoad={windowSize => {
                handleLoadContext(item, windowSize);
              }}
            />
          ) : null;
        }
        case 'pagination-row': {
          return onRetryPage && onFetchAll ? (
            <PaginationRow
              state={item.state}
              loadedFiles={item.loadedFiles}
              totalFiles={item.totalFiles}
              onRetry={onRetryPage}
              onFetchAll={onFetchAll}
            />
          ) : null;
        }
        default: {
          return null;
        }
      }
    },
    [
      onRetryPage,
      onFetchAll,
      handleLoadContext,
      setExpanded,
      viewedToggle,
      linesSelectable,
      lineTapFor,
      registerLineItem,
      releaseLine,
      selection,
    ]
  );
}
