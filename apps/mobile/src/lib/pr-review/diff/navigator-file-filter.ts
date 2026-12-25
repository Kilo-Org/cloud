// Pure file-filter helpers for the PR file navigator. Extracted from
// `pr-diff-file-navigator.tsx` so the filter and the "load all" decision
// are testable without mounting the sheet.

import { foldForSearch } from '@/i18n/fold-for-search';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';

export type PreparedNavigatorFiles = {
  readonly files: PrReviewFile[];
  readonly entries: readonly { readonly file: PrReviewFile; readonly foldedPath: string }[];
};

/**
 * Pre-fold every file path once for a given file list. Call this when the list
 * changes, then reuse the result across search keystrokes.
 */
export function prepareNavigatorFiles(files: PrReviewFile[]): PreparedNavigatorFiles {
  return {
    files,
    entries: files.map(file => ({ file, foldedPath: foldForSearch(file.path) })),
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
