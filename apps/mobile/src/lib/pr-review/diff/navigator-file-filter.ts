// Pure file-filter helpers for the PR file navigator. Extracted from
// `pr-diff-file-navigator.tsx` so the filter and the "load all" decision
// are testable without mounting the sheet.

import { foldForSearch } from '@/i18n/fold-for-search';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';

export type PreparedNavigatorFiles = {
  readonly files: PrReviewFile[];
  readonly entries: readonly { readonly file: PrReviewFile; readonly foldedPath: string }[];
};

export type NavigatorViewedCount = {
  readonly files: PrReviewFile[];
  readonly isViewed: (path: string) => boolean;
  readonly count: number;
};

// A WeakMap keeps folded paths tied to each file object's lifetime: pages that
// append preserve previously loaded file objects, so only new files are folded,
// and replaced objects for the same path are folded fresh. Unreachable files
// are collected without an explicit size cap or expiry.
const foldedPathByFile = new WeakMap<PrReviewFile, string>();

function foldFilePath(file: PrReviewFile): string {
  const cached = foldedPathByFile.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const folded = foldForSearch(file.path);
  foldedPathByFile.set(file, folded);
  return folded;
}

/** Whether `next` starts with the exact same file objects as `previous`. */
function hasUnchangedFilePrefix(
  previous: readonly PrReviewFile[],
  next: readonly PrReviewFile[]
): boolean {
  if (next.length < previous.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    if (next[index] !== previous[index]) {
      return false;
    }
  }
  return true;
}

/**
 * Pre-fold every file path once for a given file list. Call this when the list
 * changes, then reuse the result across search keystrokes.
 *
 * When `previous` is supplied and `files` only appends to it, the prior entry
 * objects are reused and only the appended suffix is folded. Replacement,
 * reordering, and reset lists rebuild from scratch.
 */
export function prepareNavigatorFiles(
  files: PrReviewFile[],
  previous?: PreparedNavigatorFiles | null
): PreparedNavigatorFiles {
  if (previous !== null && previous !== undefined) {
    if (previous.files === files) {
      return previous;
    }
    if (hasUnchangedFilePrefix(previous.files, files)) {
      if (files.length === previous.files.length) {
        return { files, entries: previous.entries };
      }
      const entries = [...previous.entries];
      for (let index = previous.files.length; index < files.length; index += 1) {
        const file = files[index];
        if (file !== undefined) {
          entries.push({ file, foldedPath: foldFilePath(file) });
        }
      }
      return { files, entries };
    }
  }
  return {
    files,
    entries: files.map(file => ({ file, foldedPath: foldFilePath(file) })),
  };
}

/**
 * Count viewed files while reusing a prior count when only the suffix was
 * appended and the viewed-set predicate identity is unchanged. A viewed-set
 * change or a non-prefix list change recounts every loaded file.
 */
export function countNavigatorViewedFiles(
  previous: NavigatorViewedCount | null,
  files: PrReviewFile[],
  isViewed: (path: string) => boolean
): NavigatorViewedCount {
  if (previous?.isViewed === isViewed && hasUnchangedFilePrefix(previous.files, files)) {
    if (previous.files === files) {
      return previous;
    }
    let count = previous.count;
    for (let index = previous.files.length; index < files.length; index += 1) {
      const file = files[index];
      if (file !== undefined && isViewed(file.path)) {
        count += 1;
      }
    }
    return { files, isViewed, count };
  }
  let count = 0;
  for (const file of files) {
    if (isViewed(file.path)) {
      count += 1;
    }
  }
  return { files, isViewed, count };
}

function filterWithNeedle(prepared: PreparedNavigatorFiles, needle: string): PrReviewFile[] {
  return prepared.entries
    .filter(entry => entry.foldedPath.includes(needle))
    .map(entry => entry.file);
}

/**
 * Case- and diacritic-insensitive substring filter over a prepared file list.
 * An empty or diacritic-only query returns the original files array unchanged.
 */
export function filterPreparedNavigatorFiles(
  prepared: PreparedNavigatorFiles,
  query: string
): PrReviewFile[] {
  const needle = foldForSearch(query.trim());
  if (needle.length === 0) {
    return prepared.files;
  }
  return filterWithNeedle(prepared, needle);
}

/** Case- and diacritic-insensitive substring filter over file paths. An empty query returns the input unchanged. */
export function filterNavigatorFiles(files: PrReviewFile[], query: string): PrReviewFile[] {
  const needle = foldForSearch(query.trim());
  if (needle.length === 0) {
    return files;
  }
  return filterWithNeedle(prepareNavigatorFiles(files), needle);
}
