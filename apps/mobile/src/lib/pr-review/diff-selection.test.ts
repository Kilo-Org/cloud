import { describe, expect, it } from 'vitest';

import { type SelectionTap, selectLine, sideForDiffLineType } from '@/lib/pr-review/diff-selection';

function tap(overrides: Partial<SelectionTap> = {}): SelectionTap {
  return {
    path: 'src/foo.ts',
    side: 'RIGHT',
    line: 5,
    hunkKey: 'src/foo.ts:0',
    text: 'line 5',
    ...overrides,
  };
}

function hunkLines(entries: [number, string][]): Map<number, string> {
  return new Map(entries);
}

describe('selectLine', () => {
  it('starts a new single-line selection when state is null', () => {
    const result = selectLine(null, tap({ line: 5, text: 'a' }), hunkLines([]));
    expect(result).toEqual({
      path: 'src/foo.ts',
      side: 'RIGHT',
      hunkKey: 'src/foo.ts:0',
      startLine: 5,
      line: 5,
      selectedText: 'a',
    });
  });

  it('extends the range when tapping the same path/side/hunk in ascending order', () => {
    const first = selectLine(null, tap({ line: 5, text: 'a' }), hunkLines([]));
    const second = selectLine(
      first,
      tap({ line: 7, text: 'c' }),
      hunkLines([
        [5, 'a'],
        [6, 'b'],
        [7, 'c'],
      ])
    );
    expect(second.startLine).toBe(5);
    expect(second.line).toBe(7);
    expect(second.selectedText).toBe('a\nb\nc');
  });

  it('extends the range in descending order, taking min(startLine) and max(line)', () => {
    const first = selectLine(null, tap({ line: 8, text: 'd' }), hunkLines([]));
    const second = selectLine(
      first,
      tap({ line: 5, text: 'a' }),
      hunkLines([
        [5, 'a'],
        [6, 'b'],
        [7, 'c'],
        [8, 'd'],
      ])
    );
    expect(second.startLine).toBe(5);
    expect(second.line).toBe(8);
    expect(second.selectedText).toBe('a\nb\nc\nd');
  });

  it('replaces the selection when tapping the other side (LEFT ↔ RIGHT)', () => {
    const first = selectLine(null, tap({ side: 'RIGHT', line: 5, text: 'a' }), hunkLines([]));
    const second = selectLine(
      first,
      tap({ side: 'LEFT', line: 12, text: 'del-12' }),
      hunkLines([])
    );
    expect(second).toEqual({
      path: 'src/foo.ts',
      side: 'LEFT',
      hunkKey: 'src/foo.ts:0',
      startLine: 12,
      line: 12,
      selectedText: 'del-12',
    });
  });

  it('replaces the selection when crossing to a different hunk', () => {
    const first = selectLine(
      null,
      tap({ line: 5, hunkKey: 'src/foo.ts:0', text: 'a' }),
      hunkLines([])
    );
    const second = selectLine(
      first,
      tap({ line: 30, hunkKey: 'src/foo.ts:1', text: 'x' }),
      hunkLines([])
    );
    expect(second).toEqual({
      path: 'src/foo.ts',
      side: 'RIGHT',
      hunkKey: 'src/foo.ts:1',
      startLine: 30,
      line: 30,
      selectedText: 'x',
    });
  });

  it('replaces the selection when tapping a different file', () => {
    const first = selectLine(null, tap({ path: 'src/a.ts', line: 1, text: 'a' }), hunkLines([]));
    const second = selectLine(first, tap({ path: 'src/b.ts', line: 10, text: 'b' }), hunkLines([]));
    expect(second.path).toBe('src/b.ts');
    expect(second.startLine).toBe(10);
    expect(second.line).toBe(10);
  });

  it('uses the hunk line map for selected text, not the tap text, when the map is complete', () => {
    const first = selectLine(null, tap({ line: 5, text: 'tap-text' }), hunkLines([[5, 'a']]));
    const second = selectLine(
      first,
      tap({ line: 7, text: 'tap-text' }),
      hunkLines([
        [5, 'a'],
        [6, 'b'],
        [7, 'c'],
      ])
    );
    expect(second.selectedText).toBe('a\nb\nc');
  });

  it('returns the current selection unchanged when tapping an invalid line number', () => {
    const first = selectLine(null, tap({ line: 5, text: 'a' }), hunkLines([]));
    for (const invalidLine of [Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity, -Infinity, 1.5]) {
      const result = selectLine(first, tap({ line: invalidLine, text: 'x' }), hunkLines([]));
      expect(result).toBe(first);
    }
    const otherFile = tap({ path: 'src/bar.ts', line: Number.MAX_SAFE_INTEGER + 1, text: 'x' });
    expect(selectLine(first, otherFile, hunkLines([]))).toBe(first);
  });

  it('resets to a single-line selection when existing state has invalid line numbers', () => {
    const invalidState = {
      path: 'src/foo.ts',
      side: 'RIGHT' as const,
      hunkKey: 'src/foo.ts:0',
      startLine: 1,
      line: Number.MAX_SAFE_INTEGER + 1,
      selectedText: 'x',
    };
    const result = selectLine(invalidState, tap({ line: 5, text: 'a' }), hunkLines([]));
    expect(result).toEqual({
      path: 'src/foo.ts',
      side: 'RIGHT',
      hunkKey: 'src/foo.ts:0',
      startLine: 5,
      line: 5,
      selectedText: 'a',
    });
  });

  it('resets to a single-line selection when the range span is not safe or too large', () => {
    const first = selectLine(null, tap({ line: 1, text: 'a' }), hunkLines([]));

    // Huge safe-integer span (1 to MAX_SAFE_INTEGER) must not run the range loop.
    const hugeSpan = selectLine(
      first,
      tap({ line: Number.MAX_SAFE_INTEGER, text: 'z' }),
      hunkLines([])
    );
    expect(hugeSpan.line).toBe(Number.MAX_SAFE_INTEGER);
    expect(hugeSpan.selectedText).toBe('z');

    // Span computed across negative-to-max is not a safe integer.
    const negativeState = {
      ...first,
      startLine: -10,
      line: -10,
    };
    const invalidSpan = selectLine(
      negativeState,
      tap({ line: Number.MAX_SAFE_INTEGER, text: 'z' }),
      hunkLines([])
    );
    expect(invalidSpan.line).toBe(Number.MAX_SAFE_INTEGER);
    expect(invalidSpan.selectedText).toBe('z');

    // Span just above MAX_SELECTION_SPAN resets as well.
    const overLimit = selectLine(first, tap({ line: 10_002, text: 'z' }), hunkLines([]));
    expect(overLimit.line).toBe(10_002);
    expect(overLimit.selectedText).toBe('z');

    // Boundary: a span of exactly MAX_SELECTION_SPAN still builds range text.
    const atLimit = selectLine(
      first,
      tap({ line: 10_001, text: 'z' }),
      hunkLines([
        [1, 'a'],
        [10_001, 'z'],
      ])
    );
    expect(atLimit.startLine).toBe(1);
    expect(atLimit.line).toBe(10_001);
    expect(atLimit.selectedText.split('\n')).toHaveLength(10_001);
  });

  it('keeps the range bounded when a valid state is extended near Number.MAX_SAFE_INTEGER', () => {
    const baseLine = Number.MAX_SAFE_INTEGER - 1;
    const first = selectLine(null, tap({ line: baseLine, text: 'a' }), hunkLines([]));
    const second = selectLine(
      first,
      tap({ line: Number.MAX_SAFE_INTEGER, text: 'b' }),
      hunkLines([
        [baseLine, 'a'],
        [Number.MAX_SAFE_INTEGER, 'b'],
      ])
    );
    expect(second.startLine).toBe(baseLine);
    expect(second.line).toBe(Number.MAX_SAFE_INTEGER);
    expect(second.selectedText).toBe('a\nb');
  });
});

describe('sideForDiffLineType', () => {
  it('classifies add lines as RIGHT', () => {
    expect(sideForDiffLineType('add')).toBe('RIGHT');
  });

  it('classifies context lines as RIGHT', () => {
    expect(sideForDiffLineType('context')).toBe('RIGHT');
  });

  it('classifies del lines as LEFT', () => {
    expect(sideForDiffLineType('del')).toBe('LEFT');
  });
});
