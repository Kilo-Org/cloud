import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ParsedDiffLine, type ParsedHunk, parsePatch } from '@/lib/pr-review/diff/parse-patch';
import {
  buildSideBySideRows,
  clearSideBySideRowCache,
  invalidateSideBySideRows,
  SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS,
  SIDE_BY_SIDE_ROW_CACHE_MAX_ENTRIES,
  SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS,
  SIDE_BY_SIDE_ROW_CACHE_TTL_MS,
  type SideBySideRow,
  sideBySideRowCacheStatsForTests,
} from '@/lib/pr-review/diff/side-by-side';

function firstHunk(patch: string): ParsedHunk {
  const result = parsePatch(patch);
  const hunk = result.hunks[0];
  if (!hunk) {
    throw new Error('expected at least one hunk');
  }
  return hunk;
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

function makeHunk(texts: string[]): ParsedHunk {
  return {
    header: '@@ -1,1 +1,1 @@',
    oldStart: 1,
    oldLines: texts.length,
    newStart: 1,
    newLines: texts.length,
    lines: texts.map((text, index): ParsedDiffLine => ({
      type: 'context',
      oldLine: index + 1,
      newLine: index + 1,
      text,
      noNewlineAtEndOfFile: false,
    })),
  };
}

beforeEach(() => {
  clearSideBySideRowCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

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

describe('buildSideBySideRows cache', () => {
  it('returns cached row and cell references without rescanning hunk.lines', () => {
    const hunk = firstHunk(
      ['diff --git a/a.ts b/a.ts', '@@ -1,3 +1,3 @@', ' ctx', '-a', '+b'].join('\n')
    );
    const lines = hunk.lines;
    let scans = 0;
    Object.defineProperty(hunk, 'lines', {
      configurable: true,
      get() {
        scans += 1;
        return lines;
      },
    });

    const first = buildSideBySideRows(hunk);
    const second = buildSideBySideRows(hunk);
    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[0]?.left).toBe(first[0]?.left);
    expect(second[0]?.right).toBe(first[0]?.right);
    expect(scans).toBe(1);
  });

  it('reuses entries until the fixed TTL expires, then prunes lazily', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const expired = makeHunk(['expired']);
    const live = makeHunk(['live']);
    const expiredRows = buildSideBySideRows(expired);
    const liveRows = buildSideBySideRows(live);

    now += SIDE_BY_SIDE_ROW_CACHE_TTL_MS - 1;
    expect(buildSideBySideRows(live)).toBe(liveRows);
    now += 1;
    expect(sideBySideRowCacheStatsForTests()).toEqual({ entries: 2, rows: 2, characters: 11 });
    expect(buildSideBySideRows(live)).not.toBe(liveRows);
    expect(sideBySideRowCacheStatsForTests().entries).toBe(1);
    expect(buildSideBySideRows(expired)).not.toBe(expiredRows);
  });

  it('evicts the least recently used entry at the entry cap', () => {
    const hunks = Array.from({ length: SIDE_BY_SIDE_ROW_CACHE_MAX_ENTRIES }, (_, index) =>
      makeHunk([`line-${index}`])
    );
    const built = hunks.map(hunk => buildSideBySideRows(hunk));
    const first = hunks[0];
    const second = hunks[1];
    const firstRows = built[0];
    const secondRows = built[1];
    if (!first || !second || !firstRows || !secondRows) {
      throw new Error('Expected cached hunks');
    }
    // Touch `first` so `second` becomes the least recently used entry.
    expect(buildSideBySideRows(first)).toBe(firstRows);
    buildSideBySideRows(makeHunk(['newest']));
    expect(sideBySideRowCacheStatsForTests().entries).toBe(SIDE_BY_SIDE_ROW_CACHE_MAX_ENTRIES);
    expect(buildSideBySideRows(first)).toBe(firstRows);
    expect(buildSideBySideRows(second)).not.toBe(secondRows);
  });

  it('bounds retained rows and returns oversized hunks uncached', () => {
    const halfRows = Math.floor(SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS / 2) + 100;
    const first = makeHunk(Array.from({ length: halfRows }, () => 'a'));
    const second = makeHunk(Array.from({ length: halfRows }, () => 'b'));
    buildSideBySideRows(first);
    buildSideBySideRows(second);
    expect(sideBySideRowCacheStatsForTests().rows).toBe(halfRows);

    const oversized = makeHunk(
      Array.from({ length: SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS + 1 }, () => 'c')
    );
    expect(buildSideBySideRows(oversized)).toHaveLength(SIDE_BY_SIDE_ROW_CACHE_MAX_ROWS + 1);
    expect(sideBySideRowCacheStatsForTests()).toEqual({
      entries: 1,
      rows: halfRows,
      characters: halfRows,
    });
  });

  it('bounds retained characters and returns oversized hunks uncached', () => {
    const half = Math.floor(SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS / 2) + 100;
    const first = makeHunk(['a'.repeat(half)]);
    const second = makeHunk(['b'.repeat(half)]);
    buildSideBySideRows(first);
    buildSideBySideRows(second);
    expect(sideBySideRowCacheStatsForTests()).toEqual({
      entries: 1,
      rows: 1,
      characters: half,
    });

    const oversized = makeHunk(['c'.repeat(SIDE_BY_SIDE_ROW_CACHE_MAX_CHARACTERS + 1)]);
    expect(buildSideBySideRows(oversized)).toHaveLength(1);
    expect(sideBySideRowCacheStatsForTests()).toEqual({
      entries: 1,
      rows: 1,
      characters: half,
    });
  });

  it('supports explicit invalidation and clearing', () => {
    const first = makeHunk(['first']);
    const second = makeHunk(['second']);
    const firstRows = buildSideBySideRows(first);
    buildSideBySideRows(second);
    expect(sideBySideRowCacheStatsForTests().entries).toBe(2);

    invalidateSideBySideRows(first);
    expect(sideBySideRowCacheStatsForTests().entries).toBe(1);
    expect(buildSideBySideRows(first)).not.toBe(firstRows);
    expect(sideBySideRowCacheStatsForTests().entries).toBe(2);

    clearSideBySideRowCache();
    expect(sideBySideRowCacheStatsForTests()).toEqual({ entries: 0, rows: 0, characters: 0 });
  });
});
