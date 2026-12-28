// Side-by-side rendering helper for the tablet PR diff viewer.
//
// A side-by-side view splits each parsed hunk into two columns:
//   - LEFT: old (context) + deleted lines, with their old line numbers
//   - RIGHT: new (context) + added lines, with their new line numbers
//
// A "replacement" hunk is a contiguous run of `-…` lines followed by
// `+…` lines (in any combination of counts). Each pair of one del + one
// add becomes a single row with both columns populated. Leftover dels
// become left-only rows; leftover adds become right-only rows. Context
// lines (which appear with both old and new line numbers) become rows
// with both columns set to the same text. The result is a fixed grid
// of equal-height rows the FlashList can virtualize without measuring.
//
// The built rows are memoized per immutable parsed hunk in a bounded LRU
// cache with a fixed TTL. Rebuilding a file's diff list slice (marking it
// viewed, expanding a gap, switching view mode) reuses the same row and
// cell references, so the row component's memo comparator can hit.
//
// This module is pure data — no React, no React Native — so it is
// testable in plain Node and reusable by any future non-mobile surface
// (web, CLI). The visual rendering of these rows lives in
// `pr-diff-side-by-side-row.tsx` so this file stays under the max-lines
// limit.

import { type ParsedDiffLine, type ParsedHunk } from '@/lib/pr-review/diff/parse-patch';

type SideBySideCell = {
  line: ParsedDiffLine;
};

export type SideBySideRow = {
  left: SideBySideCell | null;
  right: SideBySideCell | null;
};

export const SIDE_BY_SIDE_ROW_CACHE_TTL_MS = 5 * 60 * 1000;
export const SIDE_BY_SIDE_ROW_CACHE_MAX_ENTRIES = 512;
export const SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS = 50_000;
export const SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS = 4_000_000;

type SideBySideRowCacheEntry = {
  rows: SideBySideRow[];
  rowCount: number;
  characterCount: number;
  expiresAt: number;
};

const rowCache = new Map<ParsedHunk, SideBySideRowCacheEntry>();
let retainedRowCount = 0;
let retainedCharacterCount = 0;
// Lower bound on the earliest expiration in the cache; stale after explicit
// eviction, which only causes one extra prune scan.
let nextExpiryAt = Number.POSITIVE_INFINITY;

function pushReplacementPair(
  rows: SideBySideRow[],
  del: ParsedDiffLine,
  add: ParsedDiffLine
): void {
  rows.push({ left: { line: del }, right: { line: add } });
}

function pushLeftOnly(rows: SideBySideRow[], del: ParsedDiffLine): void {
  rows.push({ left: { line: del }, right: null });
}

function pushRightOnly(rows: SideBySideRow[], add: ParsedDiffLine): void {
  rows.push({ left: null, right: { line: add } });
}

function pushContextPair(rows: SideBySideRow[], context: ParsedDiffLine): void {
  const cell: SideBySideCell = { line: context };
  rows.push({ left: cell, right: cell });
}

function flushRun(rows: SideBySideRow[], dels: ParsedDiffLine[], adds: ParsedDiffLine[]): void {
  const pairs = Math.min(dels.length, adds.length);
  for (let i = 0; i < pairs; i += 1) {
    const del = dels[i];
    const add = adds[i];
    if (!del || !add) {
      break;
    }
    pushReplacementPair(rows, del, add);
  }
  for (let i = pairs; i < dels.length; i += 1) {
    const del = dels[i];
    if (!del) {
      break;
    }
    pushLeftOnly(rows, del);
  }
  for (let i = pairs; i < adds.length; i += 1) {
    const add = adds[i];
    if (!add) {
      break;
    }
    pushRightOnly(rows, add);
  }
}

function buildRowsUncached(hunk: ParsedHunk): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let dels: ParsedDiffLine[] = [];
  let adds: ParsedDiffLine[] = [];

  const flush = () => {
    if (dels.length > 0 || adds.length > 0) {
      flushRun(rows, dels, adds);
      dels = [];
      adds = [];
    }
  };

  for (const line of hunk.lines) {
    if (line.type === 'context') {
      flush();
      pushContextPair(rows, line);
    } else if (line.type === 'del') {
      dels.push(line);
    } else {
      adds.push(line);
    }
  }
  flush();

  return rows;
}

function rowCharacters(row: SideBySideRow): number {
  const left = row.left?.line.text.length ?? 0;
  const right = row.right === row.left ? 0 : (row.right?.line.text.length ?? 0);
  return left + right;
}

function deleteEntry(hunk: ParsedHunk): void {
  const entry = rowCache.get(hunk);
  if (!entry) {
    return;
  }
  rowCache.delete(hunk);
  retainedRowCount -= entry.rowCount;
  retainedCharacterCount -= entry.characterCount;
}

function pruneExpiredEntries(now: number): void {
  if (now < nextExpiryAt) {
    return;
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const [hunk, entry] of rowCache) {
    if (entry.expiresAt <= now) {
      deleteEntry(hunk);
    } else if (entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  nextExpiryAt = earliest;
}

export function invalidateSideBySideRows(hunk: ParsedHunk): void {
  deleteEntry(hunk);
}

export function clearSideBySideRowCache(): void {
  rowCache.clear();
  retainedRowCount = 0;
  retainedCharacterCount = 0;
  nextExpiryAt = Number.POSITIVE_INFINITY;
}

export function sideBySideRowCacheStatsForTests() {
  return {
    entries: rowCache.size,
    rows: retainedRowCount,
    characters: retainedCharacterCount,
  };
}

export function buildSideBySideRows(hunk: ParsedHunk): SideBySideRow[] {
  const now = Date.now();
  pruneExpiredEntries(now);
  const cached = rowCache.get(hunk);
  if (cached) {
    // Refresh the entry's LRU position on every hit.
    rowCache.delete(hunk);
    rowCache.set(hunk, cached);
    return cached.rows;
  }

  const rows = buildRowsUncached(hunk);
  let characterCount = 0;
  for (const row of rows) {
    characterCount += rowCharacters(row);
  }
  // A single hunk over the whole row or character budget is returned uncached
  // so it cannot evict every other hunk's rows.
  if (
    rows.length > SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS ||
    characterCount > SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS
  ) {
    return rows;
  }

  while (
    rowCache.size >= SIDE_BY_SIDE_ROW_CACHE_MAX_ENTRIES ||
    retainedRowCount + rows.length > SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS ||
    retainedCharacterCount + characterCount > SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS
  ) {
    const oldest = rowCache.keys().next();
    if (oldest.done) {
      break;
    }
    deleteEntry(oldest.value);
  }

  const expiresAt = now + SIDE_BY_SIDE_ROW_CACHE_TTL_MS;
  rowCache.set(hunk, {
    rows,
    rowCount: rows.length,
    characterCount,
    expiresAt,
  });
  retainedRowCount += rows.length;
  retainedCharacterCount += characterCount;
  nextExpiryAt = Math.min(nextExpiryAt, expiresAt);
  return rows;
}
