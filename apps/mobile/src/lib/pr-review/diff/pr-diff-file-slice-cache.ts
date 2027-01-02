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
// Items are cheap to count but hold arbitrary-length patch and line strings, so
// the cache also bounds the characters it retains, like the highlight cache.
export const DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS = 8_000_000;
export const DIFF_FILE_SLICE_CACHE_MAX_ENTRIES = PR_REVIEW_MAX_LISTED_FILES;

type SliceCacheEntry = {
  file: PrReviewFile;
  expanded: boolean;
  viewMode: DiffViewMode | null;
  sourceKind: DiffFileSource['kind'] | null;
  owner: string | null;
  repo: string | null;
  number: number | null;
  headSha: string | null;
  expandedContextEntry: Record<number, ExpandSeparatorState> | null;
  items: readonly ListItem[];
  itemCount: number;
  characterCount: number;
  expiresAt: number;
  accessSequence: number;
};

export type DiffFileSliceRequest = {
  file: PrReviewFile;
  expanded: boolean;
  viewMode: DiffViewMode;
  source: DiffFileSource;
  now: number;
  build: () => readonly ListItem[];
};

const sliceCache = new Map<string, SliceCacheEntry>();
let retainedItemCount = 0;
let retainedCharacterCount = 0;
// Lower bound on the earliest expiration in the cache. It may be stale after an
// explicit eviction, which only causes one extra prune scan.
let nextExpiryAt = Number.POSITIVE_INFINITY;
// Monotonic recency sequence stored on each entry. Cache hits update the
// sequence in place instead of deleting and reinserting the Map entry.
let lastAccessSequence = 0;

function entryMatchesRequest(entry: SliceCacheEntry, args: DiffFileSliceRequest): boolean {
  if (!Object.is(entry.file, args.file) || entry.expanded !== args.expanded) {
    return false;
  }
  if (!args.expanded) {
    return true;
  }
  const sourceKind = args.source.kind;
  if (entry.viewMode !== args.viewMode || entry.sourceKind !== sourceKind) {
    return false;
  }
  const pr = sourceKind === 'pr' ? args.source : null;
  return (
    entry.owner === (pr ? pr.owner : null) &&
    entry.repo === (pr ? pr.repo : null) &&
    entry.number === (pr ? pr.number : null) &&
    entry.headSha === (pr ? pr.headSha : null) &&
    Object.is(entry.expandedContextEntry, pr ? (pr.expandedContext[args.file.path] ?? null) : null)
  );
}

function fileCharacters(file: PrReviewFile): number {
  return (
    file.path.length +
    (file.previousPath?.length ?? 0) +
    (file.patch?.length ?? 0) +
    file.status.length
  );
}

function expandedContextCharacters(entry: Record<number, ExpandSeparatorState> | null): number {
  if (!entry) {
    return 0;
  }
  let total = 0;
  for (const state of Object.values(entry)) {
    if ('lines' in state) {
      for (const line of state.lines) {
        total += line.length;
      }
    }
  }
  return total;
}

function itemCharacters(item: ListItem): number {
  switch (item.kind) {
    case 'truncation-banner': {
      return item.key.length + item.text.length;
    }
    case 'file-header': {
      return item.key.length;
    }
    case 'file-patch-missing': {
      return item.key.length + (item.githubUrl?.length ?? 0);
    }
    case 'hunk-header': {
      return item.key.length + item.header.length;
    }
    case 'diff-line': {
      return (
        item.key.length +
        item.lineKey.length +
        item.lineKeyId.length +
        item.filePath.length +
        item.line.text.length +
        (item.language?.length ?? 0)
      );
    }
    case 'side-by-side-row': {
      return (
        item.key.length +
        item.rowKey.length +
        item.rowKeyId.length +
        item.filePath.length +
        (item.row.left?.line.text.length ?? 0) +
        (item.row.right?.line.text.length ?? 0) +
        (item.language?.length ?? 0)
      );
    }
    case 'hunk-side-by-side': {
      return item.key.length + item.hunk.header.length + (item.language?.length ?? 0);
    }
    case 'expand-separator': {
      return (
        item.key.length +
        item.filePath.length +
        item.ref.owner.length +
        item.ref.repo.length +
        item.ref.ref.length
      );
    }
    case 'pagination-row': {
      return item.key.length;
    }
    default: {
      return 0;
    }
  }
}

function sliceCharacters(
  file: PrReviewFile,
  expandedContextEntry: Record<number, ExpandSeparatorState> | null,
  items: readonly ListItem[]
): number {
  let total = fileCharacters(file) + expandedContextCharacters(expandedContextEntry);
  for (const item of items) {
    total += itemCharacters(item);
  }
  return total;
}

function leastRecentlyUsedKey(): string | undefined {
  let oldestKey: string | undefined = undefined;
  let oldestSequence = Number.POSITIVE_INFINITY;
  for (const [key, entry] of sliceCache) {
    if (entry.accessSequence < oldestSequence) {
      oldestKey = key;
      oldestSequence = entry.accessSequence;
    }
  }
  return oldestKey;
}

function deleteEntry(key: string): void {
  const entry = sliceCache.get(key);
  if (!entry) {
    return;
  }
  sliceCache.delete(key);
  retainedItemCount -= entry.itemCount;
  retainedCharacterCount -= entry.characterCount;
}

function pruneExpiredEntries(now: number): void {
  if (now < nextExpiryAt) {
    return;
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const [key, entry] of sliceCache) {
    if (entry.expiresAt <= now) {
      deleteEntry(key);
    } else if (entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  nextExpiryAt = earliest;
}

export function clearDiffFileSliceCache(): void {
  sliceCache.clear();
  retainedItemCount = 0;
  retainedCharacterCount = 0;
  nextExpiryAt = Number.POSITIVE_INFINITY;
  lastAccessSequence = 0;
}

export type DiffFileSliceCacheStats = {
  entries: number;
  items: number;
};

export function diffFileSliceCacheStatsForTests(): DiffFileSliceCacheStats {
  return { entries: sliceCache.size, items: retainedItemCount };
}

export function getOrBuildDiffFileSlice(args: DiffFileSliceRequest): readonly ListItem[] {
  pruneExpiredEntries(args.now);
  const key = args.file.path;
  const cached = sliceCache.get(key);
  if (cached) {
    if (cached.expiresAt > args.now && entryMatchesRequest(cached, args)) {
      // Refresh recency in place without reinserting the Map entry.
      lastAccessSequence += 1;
      cached.accessSequence = lastAccessSequence;
      return cached.items;
    }
    deleteEntry(key);
  }

  const items = args.build();
  const expanded = args.expanded;
  const sourceKind = expanded ? args.source.kind : null;
  const pr = expanded && args.source.kind === 'pr' ? args.source : null;
  const expandedContextEntry = pr ? (pr.expandedContext[args.file.path] ?? null) : null;
  const characterCount = sliceCharacters(args.file, expandedContextEntry, items);
  // A single file over the whole item or character budget is returned uncached
  // so it cannot evict every other file's slice.
  if (
    items.length > DIFF_FILE_SLICE_CACHE_MAX_ITEMS ||
    characterCount > DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS
  ) {
    return items;
  }

  while (
    sliceCache.size >= DIFF_FILE_SLICE_CACHE_MAX_ENTRIES ||
    retainedItemCount + items.length > DIFF_FILE_SLICE_CACHE_MAX_ITEMS ||
    retainedCharacterCount + characterCount > DIFF_FILE_SLICE_CACHE_MAX_CHARACTERS
  ) {
    const oldestKey = leastRecentlyUsedKey();
    if (oldestKey === undefined) {
      break;
    }
    deleteEntry(oldestKey);
  }

  const expiresAt = args.now + DIFF_FILE_SLICE_CACHE_TTL_MS;
  lastAccessSequence += 1;
  sliceCache.set(key, {
    file: args.file,
    expanded,
    viewMode: expanded ? args.viewMode : null,
    sourceKind,
    owner: pr ? pr.owner : null,
    repo: pr ? pr.repo : null,
    number: pr ? pr.number : null,
    headSha: pr ? pr.headSha : null,
    expandedContextEntry,
    items,
    itemCount: items.length,
    characterCount,
    expiresAt,
    accessSequence: lastAccessSequence,
  });
  retainedItemCount += items.length;
  retainedCharacterCount += characterCount;
  nextExpiryAt = Math.min(nextExpiryAt, expiresAt);
  return items;
}
