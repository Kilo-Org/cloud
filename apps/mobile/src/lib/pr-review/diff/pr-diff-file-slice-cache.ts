// Bounded per-file diff list item slice cache. A single-file state change in
// the PR diff list should rebuild only that file's items, not every loaded
// file. Entries are keyed by file path and validated against the file object
// identity plus every input that affects that file's slice.

import { parsePatch } from '@/lib/pr-review/diff/parse-patch';
import {
  type DiffFileSource,
  type DiffViewMode,
  type ExpandSeparatorState,
  type ListItem,
} from '@/lib/pr-review/diff/pr-diff-list-items';
import {
  PR_REVIEW_MAX_LISTED_FILES,
  type PrReviewFile,
} from '@/lib/pr-review/diff/pr-review-file-types';

type ParsedFile = ReturnType<typeof parsePatch>;

// Parsed patches keyed by file-object identity. The file DTOs come straight
// from the query pages and are immutable for their lifetime, so a WeakMap
// cannot go stale and is released with the pages when a refetch replaces them.
// Returning the same `ParsedFile` object across rebuilds also keeps
// `item.parsed` / `item.line` reference-stable so `DiffLine`'s memo comparator
// can hit.
const parsedPatchCache = new WeakMap<object, ParsedFile>();

export function parsedPatchFor(file: PrReviewFile): ParsedFile {
  const cached = parsedPatchCache.get(file);
  if (cached) {
    return cached;
  }
  const parsed: ParsedFile = file.patch ? parsePatch(file.patch) : { isRename: false, hunks: [] };
  parsedPatchCache.set(file, parsed);
  return parsed;
}

export const DIFF_FILE_SLICE_CACHE_TTL_MS = 5 * 60 * 1000;
export const DIFF_FILE_SLICE_CACHE_MAX_ITEMS = 100_000;
export const DIFF_FILE_SLICE_CACHE_MAX_ENTRIES = PR_REVIEW_MAX_LISTED_FILES;

type SliceFingerprint = {
  file: PrReviewFile;
  expanded: boolean;
  viewed: boolean | null;
  viewMode: DiffViewMode | null;
  sourceKind: DiffFileSource['kind'] | null;
  owner: string | null;
  repo: string | null;
  number: number | null;
  headSha: string | null;
  expandedContextEntry: Record<number, ExpandSeparatorState> | null;
};

type SliceCacheEntry = {
  fingerprint: SliceFingerprint;
  items: readonly ListItem[];
  itemCount: number;
  expiresAt: number;
};

export type DiffFileSliceRequest = {
  file: PrReviewFile;
  expanded: boolean;
  viewed: boolean | null;
  viewMode: DiffViewMode;
  source: DiffFileSource;
  now: number;
  build: () => readonly ListItem[];
};

const sliceCache = new Map<string, SliceCacheEntry>();
let retainedItemCount = 0;

function fingerprintFor(args: DiffFileSliceRequest): SliceFingerprint {
  const { file, expanded, viewed, source } = args;
  if (!expanded) {
    return {
      file,
      expanded,
      viewed,
      viewMode: null,
      sourceKind: null,
      owner: null,
      repo: null,
      number: null,
      headSha: null,
      expandedContextEntry: null,
    };
  }
  const pr = source.kind === 'pr' ? source : null;
  return {
    file,
    expanded,
    viewed,
    viewMode: args.viewMode,
    sourceKind: source.kind,
    owner: pr ? pr.owner : null,
    repo: pr ? pr.repo : null,
    number: pr ? pr.number : null,
    headSha: pr ? pr.headSha : null,
    expandedContextEntry: pr ? (pr.expandedContext[file.path] ?? null) : null,
  };
}

function fingerprintsMatch(left: SliceFingerprint, right: SliceFingerprint): boolean {
  return (
    Object.is(left.file, right.file) &&
    left.expanded === right.expanded &&
    left.viewed === right.viewed &&
    left.viewMode === right.viewMode &&
    left.sourceKind === right.sourceKind &&
    left.owner === right.owner &&
    left.repo === right.repo &&
    left.number === right.number &&
    left.headSha === right.headSha &&
    Object.is(left.expandedContextEntry, right.expandedContextEntry)
  );
}

function deleteEntry(key: string): void {
  const entry = sliceCache.get(key);
  if (!entry) {
    return;
  }
  sliceCache.delete(key);
  retainedItemCount -= entry.itemCount;
}

export function clearDiffFileSliceCache(): void {
  sliceCache.clear();
  retainedItemCount = 0;
}

export type DiffFileSliceCacheStats = {
  entries: number;
  items: number;
};

export function diffFileSliceCacheStatsForTests(): DiffFileSliceCacheStats {
  return { entries: sliceCache.size, items: retainedItemCount };
}

export function getOrBuildDiffFileSlice(args: DiffFileSliceRequest): readonly ListItem[] {
  const key = args.file.path;
  const fingerprint = fingerprintFor(args);
  const cached = sliceCache.get(key);
  if (cached) {
    if (cached.expiresAt > args.now && fingerprintsMatch(cached.fingerprint, fingerprint)) {
      // Refresh the entry's LRU position on every hit.
      sliceCache.delete(key);
      sliceCache.set(key, cached);
      return cached.items;
    }
    deleteEntry(key);
  }

  const items = args.build();
  // A single file over the whole item budget is returned uncached so it cannot
  // evict every other file's slice.
  if (items.length > DIFF_FILE_SLICE_CACHE_MAX_ITEMS) {
    return items;
  }

  while (
    sliceCache.size >= DIFF_FILE_SLICE_CACHE_MAX_ENTRIES ||
    retainedItemCount + items.length > DIFF_FILE_SLICE_CACHE_MAX_ITEMS
  ) {
    const oldestKey = sliceCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    deleteEntry(oldestKey);
  }

  sliceCache.set(key, {
    fingerprint,
    items,
    itemCount: items.length,
    expiresAt: args.now + DIFF_FILE_SLICE_CACHE_TTL_MS,
  });
  retainedItemCount += items.length;
  return items;
}
