/* eslint-disable import/no-nodejs-modules, no-new-func, typescript/no-implied-eval, max-classes-per-file, no-plusplus, no-continue, curly, max-params -- vitest-only structural work-count check that interprets the Android TerminalRow lookup helpers from Java source under Node and never bundles them into the app */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const rowSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalRow.java', import.meta.url),
    'utf8'
  )
);

function stripJavaComments(source: string): string {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unbalanced braces in TerminalRow.java');
}

function extractMethodBody(source: string, name: string): string {
  const pattern = new RegExp(`\\b(?:public|private|protected)\\s+[\\w<>\\[\\]]+\\s+${name}\\s*\\(`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing TerminalRow method: ${name}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(open + 1, close);
}

function translateJavaBody(body: string): string {
  return body
    .replaceAll(/\bfinal\s+/g, '')
    .replaceAll(/\bfor\s*\(\s*(?:int|char|long|boolean)\s+/g, 'for (let ')
    .replaceAll(/\b(?:int|char|long|boolean)\s+(\w+)\s*=/g, 'let $1 =')
    .replaceAll(/\b(?:int|char|long|boolean)\s+(\w+)\s*;/g, 'let $1;');
}

type RowLookup = (column: number) => number;

type WideLookup = (column: number) => boolean;

type CellWidthLookup = (column: number) => number;

type NonOneWidthLookup = () => boolean;

const COLUMNS = 160;
const WIDE = 0x4e00;

function createRowFixture(useMetadata: boolean) {
  const text: number[] = [];
  if (useMetadata) {
    text.push(WIDE);
    for (let column = 2; column < COLUMNS; column++) text.push(0x61);
  } else {
    for (let column = 0; column < COLUMNS; column++) text.push(0x61);
  }
  const cellWidth: number[] = Array.from({ length: COLUMNS }, () => 1);
  const columnStart: number[] = Array.from({ length: COLUMNS }, () => 0);
  if (useMetadata) {
    cellWidth[0] = 2;
    cellWidth[1] = 0;
    columnStart[0] = 0;
    columnStart[1] = 0;
    for (let column = 2; column < COLUMNS; column++) {
      columnStart[column] = column - 1;
    }
  }
  return { text, cellWidth, columnStart, spaceUsed: text.length };
}

function buildLookups() {
  const findBody = translateJavaBody(extractMethodBody(rowSource, 'findStartOfColumn'));
  const wideBody = translateJavaBody(
    extractMethodBody(rowSource, 'wideDisplayCharacterStartingAt')
  );
  const cellWidthBody = translateJavaBody(extractMethodBody(rowSource, 'getCellWidth'));
  const nonOneWidthBody = translateJavaBody(
    extractMethodBody(rowSource, 'hasNonOneWidthOrSurrogateChars')
  );

  let widthCalls = 0;
  const WcWidth = {
    width(codePoint: number): number {
      widthCalls++;
      if (codePoint === WIDE) return 2;
      if (codePoint >= 0x20 && codePoint <= 0x7e) return 1;
      return 1;
    },
  };
  const Character = {
    isHighSurrogate(value: number): boolean {
      return value >= 0xd800 && value <= 0xdbff;
    },
    toCodePoint(high: number, low: number): number {
      return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
    },
  };

  function createRunner(useMetadata: boolean) {
    const fixture = createRowFixture(useMetadata);
    const state = {
      mText: fixture.text,
      mColumns: COLUMNS,
      mSpaceUsed: fixture.spaceUsed,
      mHasNonOneWidthOrSurrogateChars: useMetadata,
      mCellWidth: useMetadata ? fixture.cellWidth : null,
      mColumnStart: useMetadata ? fixture.columnStart : null,
    };
    const params = [
      'mText',
      'mColumns',
      'mSpaceUsed',
      'mHasNonOneWidthOrSurrogateChars',
      'mCellWidth',
      'mColumnStart',
      'getSpaceUsed',
      'ensureMetadata',
      'WcWidth',
      'Character',
      'column',
    ];
    const args = [
      state.mText,
      state.mColumns,
      state.mSpaceUsed,
      state.mHasNonOneWidthOrSurrogateChars,
      state.mCellWidth,
      state.mColumnStart,
      () => state.mSpaceUsed,
      () => state.mCellWidth !== null,
      WcWidth,
      Character,
    ];
    const find = new Function(...params, `'use strict';\n${findBody}`) as (
      ...values: unknown[]
    ) => number;
    const wide = new Function(...params, `'use strict';\n${wideBody}`) as (
      ...values: unknown[]
    ) => boolean;
    const cellWidth = new Function(...params, `'use strict';\n${cellWidthBody}`) as (
      ...values: unknown[]
    ) => number;
    const nonOneWidth = new Function(...params, `'use strict';\n${nonOneWidthBody}`) as (
      ...values: unknown[]
    ) => boolean;
    return {
      findStartOfColumn: ((column: number) => find(...args, column)) as RowLookup,
      wideStartingAt: ((column: number) => wide(...args, column)) as WideLookup,
      cellWidthAt: ((column: number) => cellWidth(...args, column)) as CellWidthLookup,
      hasNonOneWidthOrSurrogateChars: (() => nonOneWidth(...args)) as NonOneWidthLookup,
    };
  }
  return { createRunner, getWidthCalls: () => widthCalls, resetWidthCalls: () => (widthCalls = 0) };
}

describe('TerminalRow wide-character column metadata', () => {
  it('keeps single-char ASCII rows on the constant-time path without width lookups', () => {
    const { createRunner, getWidthCalls, resetWidthCalls } = buildLookups();
    const row = createRunner(false);
    resetWidthCalls();

    expect(row.findStartOfColumn(120)).toBe(120);
    expect(row.wideStartingAt(120)).toBe(false);
    expect(row.hasNonOneWidthOrSurrogateChars()).toBe(false);
    expect(row.cellWidthAt(120)).toBe(1);
    expect(getWidthCalls()).toBe(0);
  });

  it('resolves start-of-column and wide-lead queries from metadata in O(1) work', () => {
    const { createRunner, getWidthCalls, resetWidthCalls } = buildLookups();
    const row = createRunner(true);
    const fixture = createRowFixture(true);
    expect(fixture.text[0]).toBe(WIDE);
    resetWidthCalls();

    // Simulates writing N ASCII cells into a row that already contains a wide character:
    // each cell lookup must not rescan the row from column 0.
    const writes = 140;
    for (let column = 2; column < 2 + writes; column++) {
      const expectedStart = column - 1;
      expect(row.findStartOfColumn(column)).toBe(expectedStart);
      expect(row.wideStartingAt(column)).toBe(false);
      expect(row.findStartOfColumn(column + 1)).toBe(expectedStart + 1);
    }

    expect(row.wideStartingAt(0)).toBe(true);
    expect(row.findStartOfColumn(1)).toBe(0);
    expect(row.findStartOfColumn(COLUMNS)).toBe(fixture.spaceUsed);
    expect(row.hasNonOneWidthOrSurrogateChars()).toBe(true);
    expect(row.cellWidthAt(0)).toBe(2);
    expect(row.cellWidthAt(1)).toBe(0);
    expect(row.cellWidthAt(2)).toBe(1);
    // Metadata lookups perform no WcWidth scans; linear rescans would perform O(N^2) width calls.
    expect(getWidthCalls()).toBeLessThanOrEqual(2);
  });
});

type CopyCall = { column: number; codePoint: number; style: number };

type ArrayCopyCall = {
  source: number[];
  sourcePos: number;
  destination: number[];
  destinationPos: number;
  length: number;
};

type AllocationCall = {
  kind: 'copyOf' | 'copyOfRange';
  source: number[];
  sourceLength: number;
  start: number;
  end: number;
  resultLength: number;
};

type CopyStats = {
  widthCalls: number;
  ensureMetadataCalls: number;
  setCharCalls: CopyCall[];
  arrayCopies: ArrayCopyCall[];
  allocations: AllocationCall[];
};

type CopyRow = {
  columns: number;
  mText: number[];
  mStyle: number[];
  mSpaceUsed: number;
  mHasNonOneWidthOrSurrogateChars: boolean;
  mCellWidth: number[] | null;
  mColumnStart: number[] | null;
  findStartOfColumn(column: number): number;
  wideDisplayCharacterStartingAt(column: number): boolean;
  ensureMetadata(): void;
  setChar(column: number, codePoint: number, style: number): void;
  getStyle(column: number): number;
};

const COMBINING = 0x0301;

function replaceBareIdentifier(source: string, name: string, replacement: string): string {
  return source.replaceAll(new RegExp(`(?<![\\w$.])${name}\\b`, 'g'), replacement);
}

function translateCopyIntervalBody(): string {
  let body = extractMethodBody(rowSource, 'copyInterval');
  body = body
    .replaceAll(/\bfinal\s+/g, '')
    .replaceAll(/\bchar\[\]\s+(\w+)\s*=/g, 'let $1 =')
    .replaceAll(/\b(?:int|char|long|boolean)\s+(\w+)\s*=/g, 'let $1 =')
    .replaceAll(/\bthis\b/g, 'dest');
  body = replaceBareIdentifier(body, 'mText', 'dest.mText');
  body = replaceBareIdentifier(body, 'mStyle', 'dest.mStyle');
  body = replaceBareIdentifier(
    body,
    'mHasNonOneWidthOrSurrogateChars',
    'dest.mHasNonOneWidthOrSurrogateChars'
  );
  body = replaceBareIdentifier(body, 'ensureMetadata', 'dest.ensureMetadata');
  body = replaceBareIdentifier(body, 'setChar', 'dest.setChar');
  // Java's boolean |= is a logical OR, while JavaScript's is a bitwise OR that returns a number.
  body = body.replaceAll(/(\b[\w$.]+)\s*\|=\s*([^;]+);/g, '$1 = $1 || $2;');
  // Java char literals are UTF-16 code units; JavaScript has no char type, so map simple literals to numbers.
  body = body.replaceAll(/'([^'\\])'/g, (_, char: string) => String(char.codePointAt(0)));
  return body;
}

function createCopyStats(): CopyStats {
  return {
    widthCalls: 0,
    ensureMetadataCalls: 0,
    setCharCalls: [],
    arrayCopies: [],
    allocations: [],
  };
}

function createBaseRow(columns: number, stats: CopyStats, textLength: number): CopyRow {
  const row: CopyRow = {
    columns,
    mText: Array.from({ length: textLength }, () => 0x20),
    mStyle: Array.from({ length: columns }, () => 0),
    mSpaceUsed: columns,
    mHasNonOneWidthOrSurrogateChars: false,
    mCellWidth: null,
    mColumnStart: null,
    findStartOfColumn(column) {
      if (column === columns) return row.mSpaceUsed;
      if (!row.mHasNonOneWidthOrSurrogateChars) return column;
      return row.mColumnStart?.[column] ?? column;
    },
    wideDisplayCharacterStartingAt(column) {
      if (column < 0 || column >= columns || !row.mHasNonOneWidthOrSurrogateChars) return false;
      return row.mCellWidth?.[column] === 2;
    },
    ensureMetadata() {
      stats.ensureMetadataCalls++;
      if (row.mCellWidth !== null) return;
      row.mCellWidth = Array.from({ length: columns }, () => 1);
      row.mColumnStart = Array.from({ length: columns }, (_, column) => column);
    },
    setChar(column, codePoint, styleValue) {
      stats.setCharCalls.push({ column, codePoint, style: styleValue });
      row.mStyle[column] = styleValue;
      if (row.mHasNonOneWidthOrSurrogateChars) {
        if (row.mCellWidth?.[column] === 1 && codePoint <= 0xffff) {
          const start = row.mColumnStart?.[column];
          if (start !== undefined) row.mText[start] = codePoint;
        }
      } else if (codePoint <= 0xffff) {
        row.mText[column] = codePoint;
      }
    },
    getStyle(column) {
      return row.mStyle[column] ?? 0;
    },
  };
  return row;
}

function createAsciiRow(
  columns: number,
  stats: CopyStats,
  fillBase: number,
  styleBase: number
): CopyRow {
  const row = createBaseRow(columns, stats, Math.floor(columns * 1.5));
  for (let column = 0; column < columns; column++) {
    row.mText[column] = fillBase + column;
    row.mStyle[column] = styleBase + column;
  }
  return row;
}

function runCopyInterval(
  destination: CopyRow,
  source: CopyRow,
  sourceX1: number,
  sourceX2: number,
  destinationX: number,
  stats: CopyStats
): void {
  const WcWidth = {
    width(codePoint: number): number {
      stats.widthCalls++;
      if (codePoint === WIDE) return 2;
      if (codePoint === COMBINING) return 0;
      if (codePoint >= 0x20 && codePoint <= 0x7e) return 1;
      if (codePoint >= 0x10000) return 2;
      return 1;
    },
  };
  const Character = {
    isHighSurrogate(value: number): boolean {
      return value >= 0xd800 && value <= 0xdbff;
    },
    toCodePoint(high: number, low: number): number {
      return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
    },
  };
  const Arrays = {
    copyOf(sourceArray: number[], newLength: number): number[] {
      stats.allocations.push({
        kind: 'copyOf',
        source: sourceArray,
        sourceLength: sourceArray.length,
        start: 0,
        end: newLength,
        resultLength: newLength,
      });
      return sourceArray.slice(0, newLength);
    },
    copyOfRange(sourceArray: number[], from: number, to: number): number[] {
      stats.allocations.push({
        kind: 'copyOfRange',
        source: sourceArray,
        sourceLength: sourceArray.length,
        start: from,
        end: to,
        resultLength: to - from,
      });
      return sourceArray.slice(from, to);
    },
  };
  const System = {
    arraycopy(
      sourceArray: number[],
      sourcePos: number,
      destinationArray: number[],
      destinationPos: number,
      length: number
    ): void {
      stats.arrayCopies.push({
        source: sourceArray,
        sourcePos,
        destination: destinationArray,
        destinationPos,
        length,
      });
      const snapshot = sourceArray.slice(sourcePos, sourcePos + length);
      for (let index = 0; index < length; index++) {
        destinationArray[destinationPos + index] = snapshot[index] ?? 0;
      }
    },
  };
  const copy = new Function(
    'dest',
    'line',
    'sourceX1',
    'sourceX2',
    'destinationX',
    'Arrays',
    'System',
    'WcWidth',
    'Character',
    `'use strict';\n${translateCopyIntervalBody()}`
  ) as (...values: unknown[]) => void;
  copy(destination, source, sourceX1, sourceX2, destinationX, Arrays, System, WcWidth, Character);
}

function createWideSourceRow(stats: CopyStats): CopyRow {
  const row = createBaseRow(8, stats, 12);
  row.mText.splice(0, 8, WIDE, 0x61, COMBINING, 0x62, 0x63, 0x64, 0x65, 0x66);
  row.mStyle.splice(0, 8, 10, 11, 12, 13, 14, 15, 16, 17);
  row.mSpaceUsed = 8;
  row.mHasNonOneWidthOrSurrogateChars = true;
  row.mCellWidth = [2, 0, 1, 1, 1, 1, 1, 1];
  row.mColumnStart = [0, 0, 1, 3, 4, 5, 6, 7];
  return row;
}

function createMetadataDestinationRow(columns: number, stats: CopyStats): CopyRow {
  const row = createBaseRow(columns, stats, Math.floor(columns * 1.5));
  row.mHasNonOneWidthOrSurrogateChars = true;
  row.mCellWidth = Array.from({ length: columns }, () => 1);
  row.mColumnStart = Array.from({ length: columns }, (_, column) => column);
  return row;
}

describe('TerminalRow.copyInterval interval copying', () => {
  it('uses bulk array copies for width-1 rows without per-cell work or allocation', () => {
    const stats = createCopyStats();
    const source = createAsciiRow(16, stats, 0x41, 100);
    const destination = createAsciiRow(16, stats, 0x61, 200);
    stats.widthCalls = 0;
    stats.setCharCalls.length = 0;
    stats.arrayCopies.length = 0;
    stats.allocations.length = 0;

    runCopyInterval(destination, source, 3, 11, 5, stats);

    expect(stats.widthCalls).toBe(0);
    expect(stats.setCharCalls).toHaveLength(0);
    expect(stats.allocations).toHaveLength(0);
    expect(stats.arrayCopies).toHaveLength(2);
    const [textCopy, styleCopy] = stats.arrayCopies;
    expect(textCopy?.source).toBe(source.mText);
    expect(textCopy?.destination).toBe(destination.mText);
    expect(textCopy?.sourcePos).toBe(3);
    expect(textCopy?.destinationPos).toBe(5);
    expect(textCopy?.length).toBe(8);
    expect(styleCopy?.source).toBe(source.mStyle);
    expect(styleCopy?.destination).toBe(destination.mStyle);
    expect(styleCopy?.sourcePos).toBe(3);
    expect(styleCopy?.destinationPos).toBe(5);
    expect(styleCopy?.length).toBe(8);
    expect(destination.mText.slice(5, 13)).toEqual(source.mText.slice(3, 11));
    expect(destination.mStyle.slice(5, 13)).toEqual(source.mStyle.slice(3, 11));
    expect(destination.mText.slice(0, 5)).toEqual([0x61, 0x62, 0x63, 0x64, 0x65]);
    expect(destination.mText.slice(13, 16)).toEqual([0x6e, 0x6f, 0x70]);
    expect(destination.mHasNonOneWidthOrSurrogateChars).toBe(false);
    expect(destination.mCellWidth).toBeNull();
    expect(destination.mColumnStart).toBeNull();
  });

  it('matches snapshot copying for overlapping in-place width-1 intervals', () => {
    for (const destinationX of [0, 8]) {
      const stats = createCopyStats();
      const row = createAsciiRow(16, stats, 0x41, 100);
      const snapshotText = [...row.mText];
      const snapshotStyle = [...row.mStyle];
      const expectedText = [...row.mText];
      const expectedStyle = [...row.mStyle];
      const sourceText = snapshotText.slice(4, 12);
      const sourceStyle = snapshotStyle.slice(4, 12);
      for (let index = 0; index < sourceText.length; index++) {
        expectedText[destinationX + index] = sourceText[index] ?? 0;
        expectedStyle[destinationX + index] = sourceStyle[index] ?? 0;
      }
      stats.widthCalls = 0;
      stats.setCharCalls.length = 0;
      stats.arrayCopies.length = 0;
      stats.allocations.length = 0;

      runCopyInterval(row, row, 4, 12, destinationX, stats);

      expect(row.mText).toEqual(expectedText);
      expect(row.mStyle).toEqual(expectedStyle);
      expect(stats.widthCalls).toBe(0);
      expect(stats.setCharCalls).toHaveLength(0);
      expect(stats.allocations).toHaveLength(0);
      expect(stats.arrayCopies).toHaveLength(2);
    }
  });

  it('preserves wide, continuation, and combining handling on metadata rows', () => {
    const stats = createCopyStats();
    const source = createWideSourceRow(stats);
    const destination = createMetadataDestinationRow(8, stats);

    runCopyInterval(destination, source, 0, 3, 2, stats);

    expect(destination.mHasNonOneWidthOrSurrogateChars).toBe(true);
    expect(stats.setCharCalls).toEqual([
      { column: 2, codePoint: WIDE, style: 10 },
      { column: 4, codePoint: 0x61, style: 12 },
      { column: 4, codePoint: COMBINING, style: 12 },
    ]);
    expect(stats.widthCalls).toBe(3);
  });

  it('copies the continuation of a wide character as a space with aligned styles', () => {
    const stats = createCopyStats();
    const source = createWideSourceRow(stats);
    const destination = createMetadataDestinationRow(8, stats);

    runCopyInterval(destination, source, 1, 3, 0, stats);

    expect(destination.mHasNonOneWidthOrSurrogateChars).toBe(true);
    expect(stats.setCharCalls).toEqual([
      { column: 0, codePoint: 0x20, style: 11 },
      { column: 1, codePoint: 0x61, style: 12 },
      { column: 1, codePoint: COMBINING, style: 12 },
    ]);
  });

  it('clones only the source span for same-row metadata copies', () => {
    const stats = createCopyStats();
    const row = createMetadataDestinationRow(16, stats);
    row.mText[0] = WIDE;
    for (let column = 2; column < 16; column++) {
      row.mText[column - 1] = 0x41 + (column - 2);
    }
    row.mSpaceUsed = 15;
    const cellWidth = row.mCellWidth;
    const columnStart = row.mColumnStart;
    if (!cellWidth || !columnStart) throw new Error('Expected metadata arrays for metadata row');
    cellWidth[0] = 2;
    cellWidth[1] = 0;
    columnStart[0] = 0;
    columnStart[1] = 0;
    for (let column = 2; column < 16; column++) {
      columnStart[column] = column - 1;
    }
    for (let column = 0; column < 16; column++) {
      row.mStyle[column] = column + 1;
    }
    stats.allocations.length = 0;
    stats.setCharCalls.length = 0;
    stats.widthCalls = 0;

    runCopyInterval(row, row, 4, 12, 8, stats);

    expect(stats.allocations).toHaveLength(1);
    const allocation = stats.allocations[0];
    expect(allocation?.kind).toBe('copyOfRange');
    expect(allocation?.source).toBe(row.mText);
    expect(allocation?.sourceLength).toBe(row.mText.length);
    expect(allocation?.start).toBe(3);
    expect(allocation?.end).toBe(11);
    expect(allocation?.resultLength).toBe(8);
    expect(allocation?.resultLength).toBeLessThan(row.mText.length);
    expect(stats.allocations.some(entry => entry.kind === 'copyOf')).toBe(false);
    expect(stats.setCharCalls).toHaveLength(8);
    expect(stats.widthCalls).toBe(8);
    expect(row.mText.slice(0, 7)).toEqual([WIDE, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46]);
    expect(row.mText.slice(7, 15)).toEqual([0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a]);
  });
});

type ClearFillCall = {
  array: number[];
  start: number;
  end: number;
  value: number;
};

type ClearStats = {
  fillCalls: ClearFillCall[];
  spareCapacityWrites: number;
};

function translateClearBody(): string {
  let body = extractMethodBody(rowSource, 'clear');
  body = body
    .replaceAll(/\bfinal\s+/g, '')
    .replaceAll(/\bfor\s*\(\s*(?:int|char|long|boolean)\s+/g, 'for (let ')
    .replaceAll(/\b(?:int|char|long|boolean)\s+(\w+)\s*=/g, 'let $1 =')
    .replaceAll(/'([^'\\])'/g, (_, char: string) => String(char.codePointAt(0)));
  for (const field of [
    'mText',
    'mStyle',
    'mColumns',
    'mSpaceUsed',
    'mHasNonOneWidthOrSurrogateChars',
    'mCellWidth',
    'mColumnStart',
  ]) {
    body = replaceBareIdentifier(body, field, `state.${field}`);
  }
  return body;
}

type ClearRowState = {
  mText: number[];
  mStyle: number[];
  mColumns: number;
  mSpaceUsed: number;
  mHasNonOneWidthOrSurrogateChars: boolean;
  mCellWidth: number[] | null;
  mColumnStart: number[] | null;
};

function runClear(state: ClearRowState, style: number, stats: ClearStats): void {
  const Arrays = {
    fill(array: number[], ...values: number[]): void {
      let start = 0;
      let end = 0;
      let value = 0;
      if (values.length === 1) {
        start = 0;
        end = array.length;
        value = values[0] ?? 0;
      } else if (values.length === 3) {
        start = values[0] ?? 0;
        end = values[1] ?? 0;
        value = values[2] ?? 0;
      } else {
        throw new Error('Unexpected Arrays.fill overload');
      }
      if (array === state.mText && end > state.mColumns) {
        stats.spareCapacityWrites += end - Math.max(start, state.mColumns);
      }
      stats.fillCalls.push({ array, start, end, value });
      for (let index = start; index < end; index++) array[index] = value;
    },
  };
  const clear = new Function(
    'state',
    'Arrays',
    'style',
    `'use strict';\n${translateClearBody()}`
  ) as (stateValue: ClearRowState, arrays: typeof Arrays, styleValue: number) => void;
  clear(state, Arrays, style);
}

describe('TerminalRow.clear active-column work', () => {
  it('clears only active columns and reuses metadata arrays without reallocating', () => {
    const columns = 8;
    const text = Array.from({ length: columns + 3 }, () => 0x20);
    text[columns] = 0x78;
    text[columns + 1] = 0x79;
    text[columns + 2] = 0x7a;
    const style = Array.from({ length: columns }, () => 99);
    const cellWidth = [2, 0, 1, 1, 1, 1, 1, 1];
    const columnStart = [0, 0, 2, 3, 4, 5, 6, 7];
    const state: ClearRowState = {
      mText: text,
      mStyle: style,
      mColumns: columns,
      mSpaceUsed: 5,
      mHasNonOneWidthOrSurrogateChars: true,
      mCellWidth: cellWidth,
      mColumnStart: columnStart,
    };
    const stats: ClearStats = { fillCalls: [], spareCapacityWrites: 0 };

    runClear(state, 42, stats);

    expect(state.mText.slice(0, columns)).toEqual(Array.from({ length: columns }, () => 0x20));
    expect(state.mText.slice(columns)).toEqual([0x78, 0x79, 0x7a]);
    expect(stats.spareCapacityWrites).toBe(0);
    expect(state.mStyle).toEqual(Array.from({ length: columns }, () => 42));
    expect(state.mSpaceUsed).toBe(columns);
    expect(state.mHasNonOneWidthOrSurrogateChars).toBe(false);
    expect(state.mCellWidth).toBe(cellWidth);
    expect(state.mColumnStart).toBe(columnStart);
    expect(cellWidth).toEqual(Array.from({ length: columns }, () => 1));
    expect(columnStart).toEqual(Array.from({ length: columns }, (_, column) => column));
    expect(stats.fillCalls).toEqual([
      { array: text, start: 0, end: columns, value: 0x20 },
      { array: style, start: 0, end: columns, value: 42 },
      { array: cellWidth, start: 0, end: columns, value: 1 },
    ]);

    // A recycled row cleared while metadata exists must not allocate replacements on the next wide write.
    let ensureMetadataAllocations = 0;
    const ensureMetadata = () => {
      if (state.mCellWidth !== null) return;
      ensureMetadataAllocations++;
      state.mCellWidth = Array.from({ length: columns }, () => 1);
      state.mColumnStart = Array.from({ length: columns }, (_, column) => column);
    };
    state.mHasNonOneWidthOrSurrogateChars = true;
    ensureMetadata();
    expect(ensureMetadataAllocations).toBe(0);
    expect(state.mCellWidth).toBe(cellWidth);
    expect(state.mColumnStart).toBe(columnStart);

    const reusedCellWidth = state.mCellWidth;
    const reusedColumnStart = state.mColumnStart;
    if (!reusedCellWidth || !reusedColumnStart) {
      throw new Error('Expected clear to retain existing metadata arrays');
    }
    cellWidth[0] = 2;
    cellWidth[1] = 0;
    columnStart[1] = 0;
    state.mSpaceUsed = columns - 1;
    expect(reusedCellWidth[0]).toBe(2);
    expect(reusedCellWidth[1]).toBe(0);
    expect(reusedColumnStart[1]).toBe(0);
    expect(state.mSpaceUsed).toBe(columns - 1);
  });

  it('keeps metadata arrays null when clearing rows that never allocated them', () => {
    const columns = 4;
    const state: ClearRowState = {
      mText: Array.from({ length: 6 }, () => 0x61),
      mStyle: Array.from({ length: columns }, () => 5),
      mColumns: columns,
      mSpaceUsed: columns,
      mHasNonOneWidthOrSurrogateChars: false,
      mCellWidth: null,
      mColumnStart: null,
    };
    const stats: ClearStats = { fillCalls: [], spareCapacityWrites: 0 };

    runClear(state, 0, stats);

    expect(state.mCellWidth).toBeNull();
    expect(state.mColumnStart).toBeNull();
    expect(stats.fillCalls).toHaveLength(2);
    expect(stats.spareCapacityWrites).toBe(0);
  });
});
