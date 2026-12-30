// Pure file-filter helpers for the PR file navigator. Extracted from
// `pr-diff-file-navigator.tsx` so the filter and the "load all" decision
// are testable without mounting the sheet.

import { foldForSearch } from '@/i18n/fold-for-search';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';

export type PreparedNavigatorFiles = {
  readonly files: PrReviewFile[];
  readonly entries: readonly { readonly file: PrReviewFile; readonly foldedPath: string }[];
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

/**
 * Pre-fold every file path once for a given file list. Call this when the list
 * changes, then reuse the result across search keystrokes.
 */
export function prepareNavigatorFiles(files: PrReviewFile[]): PreparedNavigatorFiles {
  return {
    files,
    entries: files.map(file => ({ file, foldedPath: foldFilePath(file) })),
  };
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
