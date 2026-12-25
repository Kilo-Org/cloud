import { beforeEach, describe, expect, it } from 'vitest';

import { type ParsedDiffLine, type ParsedHunk, parsePatch } from '@/lib/pr-review/diff/parse-patch';
import { clearDiffFileSliceCache } from '@/lib/pr-review/diff/pr-diff-file-slice-cache';
import {
  buildSideBySideRows,
  clearSideBySideRowsCache,
  SIDE_BY_SIDE_ROWS_CACHE_MAX_CHARACTERS,
  SIDE_BY_SIDE_ROWS_CACHE_MAX_ENTRIES,
  SIDE_BY_SIDE_ROWS_CACHE_MAX_ROWS,
  SIDE_BY_SIDE_ROWS_CACHE_TTL_MS,
  type SideBySideRow,
  sideBySideRowsFor,
} from '@/lib/pr-review/diff/side-by-side';

function firstHunk(patch: string): ParsedHunk {
  const result = parsePatch(patch);
  const hunk = result.hunks[0];
  if (!hunk) {
    throw new Error('expected at least one hunk');
  }
  return hunk;
}

function syntheticHunk(rowCount: number, tag: string, textLength?: number): ParsedHunk {
  const lines: ParsedDiffLine[] = Array.from({ length: rowCount }, (_, index) => {
    const text = `${tag}-${index}`;
    return {
      type: 'context',
      oldLine: index + 1,
      newLine: index + 1,
      text: textLength === undefined ? text : text.padEnd(textLength, 'x'),
      noNewlineAtEndOfFile: false,
    };
  });
  return {
    header: `@@ -1,${rowCount} +1,${rowCount} @@`,
    oldStart: 1,
    oldLines: rowCount,
    newStart: 1,
    newLines: rowCount,
    lines,
  };
}

function typesOf(rows: SideBySideRow[]): string[] {
  return rows.map(row => {
    if (row.left && row.right) {
      if (row.left.line === row.right.line) {
        return 'context';
      }
      return 'replace';
    }
    if (row.left) {
      return 'del';
    }
    if (row.right) {
      return 'add';
    }
    return 'empty';
  });
}

describe('buildSideBySideRows', () => {
  it('pairs a one-line replacement: -a / +b', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,1 +1,1 @@', '-old', '+new'].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['replace']);
    expect(rows[0]?.left?.line.text).toBe('old');
    expect(rows[0]?.left?.line.type).toBe('del');
    expect(rows[0]?.right?.line.text).toBe('new');
    expect(rows[0]?.right?.line.type).toBe('add');
  });

  it('pairs a multi-line replacement: -a -b / +c +d', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,2 +1,2 @@', '-a', '-b', '+c', '+d'].join(
      '\n'
    );
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['replace', 'replace']);
    expect(rows.map(r => r.left?.line.text)).toEqual(['a', 'b']);
    expect(rows.map(r => r.right?.line.text)).toEqual(['c', 'd']);
  });

  it('pairs an uneven replacement: -a -b -c / +x, leaving b and c as left-only', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,3 +1,1 @@', '-a', '-b', '-c', '+x'].join(
      '\n'
    );
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['replace', 'del', 'del']);
    expect(rows[0]?.left?.line.text).toBe('a');
    expect(rows[0]?.right?.line.text).toBe('x');
    expect(rows[1]?.left?.line.text).toBe('b');
    expect(rows[1]?.right).toBeNull();
    expect(rows[2]?.left?.line.text).toBe('c');
    expect(rows[2]?.right).toBeNull();
  });

  it('pairs an uneven replacement: -a / +x +y +z, leaving y and z as right-only', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,1 +1,3 @@', '-a', '+x', '+y', '+z'].join(
      '\n'
    );
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['replace', 'add', 'add']);
    expect(rows[0]?.left?.line.text).toBe('a');
    expect(rows[0]?.right?.line.text).toBe('x');
    expect(rows[1]?.left).toBeNull();
    expect(rows[1]?.right?.line.text).toBe('y');
    expect(rows[2]?.left).toBeNull();
    expect(rows[2]?.right?.line.text).toBe('z');
  });

  it('renders a pure-add line as right-only (left null)', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -0,0 +1,1 @@', '+new'].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['add']);
    expect(rows[0]?.left).toBeNull();
    expect(rows[0]?.right?.line.text).toBe('new');
  });

  it('renders a pure-del line as left-only (right null)', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,1 +0,0 @@', '-gone'].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['del']);
    expect(rows[0]?.left?.line.text).toBe('gone');
    expect(rows[0]?.right).toBeNull();
  });

  it('renders context on both sides and does not pair it with del/add', () => {
    const patch = [
      'diff --git a/foo.ts b/foo.ts',
      '@@ -1,3 +1,3 @@',
      ' ctx',
      '-a',
      '+b',
      ' end',
    ].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['context', 'replace', 'context']);
    expect(rows[0]?.left?.line.text).toBe('ctx');
    expect(rows[0]?.right?.line.text).toBe('ctx');
    expect(rows[2]?.left?.line.text).toBe('end');
    expect(rows[2]?.right?.line.text).toBe('end');
  });

  it('keeps context as a single row shared by both columns (same reference)', () => {
    const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,1 +1,1 @@', ' same'].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['context']);
    expect(rows[0]?.left?.line).toBe(rows[0]?.right?.line);
  });

  it('keeps leftover lines after a del/add run as separate rows (no fusion with later context)', () => {
    const patch = [
      'diff --git a/foo.ts b/foo.ts',
      '@@ -1,3 +1,3 @@',
      '-a',
      '+b',
      '-c',
      ' end',
    ].join('\n');
    const rows = buildSideBySideRows(firstHunk(patch));
    expect(typesOf(rows)).toEqual(['replace', 'del', 'context']);
    expect(rows[1]?.left?.line.text).toBe('c');
    expect(rows[1]?.right).toBeNull();
    expect(rows[2]?.left?.line.text).toBe('end');
    expect(rows[2]?.right?.line.text).toBe('end');
  });
});

describe('sideBySideRowsFor', () => {
  beforeEach(() => {
    clearSideBySideRowsCache();
  });

  const patch = ['diff --git a/foo.ts b/foo.ts', '@@ -1,1 +1,1 @@', ' same'].join('\n');

  it('reuses rows for the same hunk and isolates distinct hunk instances', () => {
    const hunk = firstHunk(patch);
    const other = firstHunk(patch);
    const now = 1_000_000;
    const rows = sideBySideRowsFor(hunk, now);
    expect(sideBySideRowsFor(hunk, now + 1)).toBe(rows);
    expect(rows).toEqual(buildSideBySideRows(hunk));
    const otherRows = sideBySideRowsFor(other, now + 1);
    expect(otherRows).not.toBe(rows);
    expect(otherRows).toEqual(rows);
  });

  it('expires entries at the fixed TTL', () => {
    const hunk = firstHunk(patch);
    const now = 1_000_000;
    const rows = sideBySideRowsFor(hunk, now);
    expect(sideBySideRowsFor(hunk, now + SIDE_BY_SIDE_ROWS_CACHE_TTL_MS - 1)).toBe(rows);
    expect(sideBySideRowsFor(hunk, now + SIDE_BY_SIDE_ROWS_CACHE_TTL_MS)).not.toBe(rows);
  });

  it('prunes expired entries even when the requested entry is still live', () => {
    const now = 1_000_000;
    const expiredHunk = syntheticHunk(1, 'expired');
    const liveHunk = syntheticHunk(1, 'live');
    const expiredRows = sideBySideRowsFor(expiredHunk, now);
    const liveAt = now + SIDE_BY_SIDE_ROWS_CACHE_TTL_MS - 1;
    const liveRows = sideBySideRowsFor(liveHunk, liveAt);
    expect(sideBySideRowsFor(liveHunk, liveAt + 1)).toBe(liveRows);
    expect(sideBySideRowsFor(expiredHunk, liveAt + 1)).not.toBe(expiredRows);
  });

  it('evicts the least recently used entry at the entry cap', () => {
    const now = 1_000_000;
    const hunks = Array.from({ length: SIDE_BY_SIDE_ROWS_CACHE_MAX_ENTRIES }, (_, index) =>
      syntheticHunk(1, `entry-${index}`)
    );
    const storedRows = hunks.map(hunk => sideBySideRowsFor(hunk, now));
    const firstHunkEntry = hunks[0];
    const secondHunkEntry = hunks[1];
    const firstRows = storedRows[0];
    const secondRows = storedRows[1];
    if (!firstHunkEntry || !secondHunkEntry || !firstRows || !secondRows) {
      throw new Error('Expected cached hunks');
    }
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRows);
    sideBySideRowsFor(syntheticHunk(1, 'new-entry'), now);
    expect(sideBySideRowsFor(secondHunkEntry, now)).not.toBe(secondRows);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRows);
  });

  it('bounds retained rows and keeps oversized hunks out of the cache', () => {
    const now = 1_000_000;
    const half = Math.floor(SIDE_BY_SIDE_ROWS_CACHE_MAX_ROWS / 2) + 100;
    const firstHunkEntry = syntheticHunk(half, 'first');
    const secondHunkEntry = syntheticHunk(half, 'second');
    const firstRows = sideBySideRowsFor(firstHunkEntry, now);
    const secondRows = sideBySideRowsFor(secondHunkEntry, now);
    expect(secondRows).toHaveLength(half);
    const firstRecomputed = sideBySideRowsFor(firstHunkEntry, now);
    expect(firstRecomputed).not.toBe(firstRows);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRecomputed);

    const oversized = syntheticHunk(SIDE_BY_SIDE_ROWS_CACHE_MAX_ROWS + 1, 'oversized');
    const oversizedRows = sideBySideRowsFor(oversized, now);
    expect(sideBySideRowsFor(oversized, now)).not.toBe(oversizedRows);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRecomputed);
  });

  it('bounds retained hunk text characters and keeps oversized hunks out of the cache', () => {
    const now = 1_000_000;
    const textLength = Math.floor(SIDE_BY_SIDE_ROWS_CACHE_MAX_CHARACTERS * 0.4);
    const firstHunkEntry = syntheticHunk(1, 'first', textLength);
    const secondHunkEntry = syntheticHunk(1, 'second', textLength);
    const thirdHunkEntry = syntheticHunk(1, 'third', textLength);
    const firstRows = sideBySideRowsFor(firstHunkEntry, now);
    const secondRows = sideBySideRowsFor(secondHunkEntry, now);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRows);
    const thirdRows = sideBySideRowsFor(thirdHunkEntry, now);
    expect(sideBySideRowsFor(thirdHunkEntry, now)).toBe(thirdRows);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRows);
    expect(sideBySideRowsFor(secondHunkEntry, now)).not.toBe(secondRows);

    const oversized = syntheticHunk(1, 'oversized', SIDE_BY_SIDE_ROWS_CACHE_MAX_CHARACTERS + 1);
    const oversizedRows = sideBySideRowsFor(oversized, now);
    expect(sideBySideRowsFor(oversized, now)).not.toBe(oversizedRows);
    expect(sideBySideRowsFor(firstHunkEntry, now)).toBe(firstRows);
  });

  it('clears all entries on explicit invalidation or diff slice cache clear', () => {
    const hunk = firstHunk(patch);
    const now = 1_000_000;
    const rows = sideBySideRowsFor(hunk, now);
    clearSideBySideRowsCache();
    const afterClear = sideBySideRowsFor(hunk, now);
    expect(afterClear).not.toBe(rows);
    clearDiffFileSliceCache();
    expect(sideBySideRowsFor(hunk, now)).not.toBe(afterClear);
  });
});
