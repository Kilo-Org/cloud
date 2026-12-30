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

const COLUMNS = 160;
const WIDE = 0x4e00;

type StatefulRowState = {
  mColumns: number;
  mText: unknown[];
  mStyle: number[];
  mSpaceUsed: number;
  mHasNonOneWidthOrSurrogateChars: boolean;
  mCellWidth: Int32Array | null;
  mColumnStart: Int32Array | null;
  mMetadataStale: boolean;
};

const STATE_FIELDS = [
  'mColumns',
  'mText',
  'mStyle',
  'mSpaceUsed',
  'mHasNonOneWidthOrSurrogateChars',
  'mCellWidth',
  'mColumnStart',
  'mMetadataStale',
];

function translateStatefulBody(body: string): string {
  let js = translateJavaBody(body)
    .replaceAll(/\b(?:int|char|long|boolean)\s*\[\]\s+(\w+)\s*=/g, 'let $1 =')
    .replaceAll(/\bnew\s+int\s*\[([^\]]+)\]/g, 'new Int32Array($1)')
    .replaceAll(
      /\bArrays\.fill\(\s*mText\s*,\s*0\s*,\s*mColumns\s*,\s*' '\s*\)/g,
      "fill(mText, 0, mColumns, ' ')"
    )
    .replaceAll(/\bArrays\.fill\(\s*mText\s*,\s*' '\s*\)/g, "fill(mText, 0, mText.length, ' ')")
    .replaceAll(
      /\bArrays\.fill\(\s*mStyle\s*,\s*style\s*\)/g,
      'fill(mStyle, 0, mStyle.length, style)'
    );
  for (const field of STATE_FIELDS) {
    js = js.replaceAll(new RegExp(`\\b${field}\\b`, 'g'), `state.${field}`);
  }
  return js;
}

function fillRange(array: unknown[], start: number, end: number, value: unknown): void {
  for (let i = start; i < end; i++) array[i] = value;
}

function buildStatefulRowOperations() {
  const clearBody = translateStatefulBody(extractMethodBody(rowSource, 'clear'));
  const ensureBody = translateStatefulBody(extractMethodBody(rowSource, 'ensureMetadata'));
  const WcWidth = {
    width(codePoint: number): number {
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
  const clearRaw = new Function('state', 'style', 'fill', `'use strict';\n${clearBody}`) as (
    state: StatefulRowState,
    style: number,
    fill: typeof fillRange
  ) => void;
  const ensureRaw = new Function(
    'state',
    'fill',
    'WcWidth',
    'Character',
    `'use strict';\n${ensureBody}`
  ) as (
    state: StatefulRowState,
    fill: typeof fillRange,
    width: typeof WcWidth,
    character: typeof Character
  ) => void;

  function createState(columns: number): StatefulRowState {
    const text: unknown[] = [];
    for (let i = 0; i < Math.floor(columns * 1.5); i++) text.push(' ');
    return {
      mColumns: columns,
      mText: text,
      mStyle: Array.from({ length: columns }, () => 0),
      mSpaceUsed: columns,
      mHasNonOneWidthOrSurrogateChars: false,
      mCellWidth: null,
      mColumnStart: null,
      mMetadataStale: false,
    };
  }

  return {
    createState,
    clear: (state: StatefulRowState, style: number) => {
      clearRaw(state, style, fillRange);
    },
    ensureMetadata: (state: StatefulRowState) => {
      ensureRaw(state, fillRange, WcWidth, Character);
    },
  };
}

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
      mMetadataStale: false,
    };
    const params = [
      'mText',
      'mColumns',
      'mSpaceUsed',
      'mHasNonOneWidthOrSurrogateChars',
      'mCellWidth',
      'mColumnStart',
      'mMetadataStale',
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
      state.mMetadataStale,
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
    return {
      findStartOfColumn: ((column: number) => find(...args, column)) as RowLookup,
      wideStartingAt: ((column: number) => wide(...args, column)) as WideLookup,
    };
  }
  return {
    createRunner: (useMetadata: boolean) => createRunner(useMetadata),
    getWidthCalls: () => widthCalls,
    resetWidthCalls: () => {
      widthCalls = 0;
    },
  };
}

function buildStatefulRowLookups() {
  const ops = buildStatefulRowOperations();
  const findBody = translateStatefulBody(extractMethodBody(rowSource, 'findStartOfColumn'))
    .replaceAll(/\bgetSpaceUsed\(\)/g, 'state.mSpaceUsed')
    .replaceAll(/\bensureMetadata\(\)/g, 'ensureMetadata(state)');
  const wideBody = translateStatefulBody(
    extractMethodBody(rowSource, 'wideDisplayCharacterStartingAt')
  ).replaceAll(/\bensureMetadata\(\)/g, 'ensureMetadata(state)');
  const find = new Function('state', 'ensureMetadata', 'column', `'use strict';\n${findBody}`) as (
    state: StatefulRowState,
    ensureMetadata: typeof ops.ensureMetadata,
    column: number
  ) => number;
  const wide = new Function('state', 'ensureMetadata', 'column', `'use strict';\n${wideBody}`) as (
    state: StatefulRowState,
    ensureMetadata: typeof ops.ensureMetadata,
    column: number
  ) => boolean;
  return {
    ...ops,
    findStartOfColumn: (state: StatefulRowState, column: number) =>
      find(state, ops.ensureMetadata, column),
    wideStartingAt: (state: StatefulRowState, column: number) =>
      wide(state, ops.ensureMetadata, column),
  };
}

describe('TerminalRow wide-character column metadata', () => {
  it('keeps single-char ASCII rows on the constant-time path without width lookups', () => {
    const { createRunner, getWidthCalls, resetWidthCalls } = buildLookups();
    const row = createRunner(false);
    resetWidthCalls();

    expect(row.findStartOfColumn(120)).toBe(120);
    expect(row.wideStartingAt(120)).toBe(false);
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
    // Metadata lookups perform no WcWidth scans; linear rescans would perform O(N^2) width calls.
    expect(getWidthCalls()).toBeLessThanOrEqual(2);
  });

  it('clears only active columns, preserves spare text cells, and reuses metadata arrays', () => {
    const { createState, clear } = buildStatefulRowOperations();
    const state = createState(6);
    state.mText.fill('Z', 6);
    state.mStyle.fill(1);
    state.mCellWidth = new Int32Array([2, 0, 1, 1, 1, 1]);
    state.mColumnStart = new Int32Array([0, 0, 2, 3, 4, 5]);
    state.mHasNonOneWidthOrSurrogateChars = true;
    const cellWidth = state.mCellWidth;
    const columnStart = state.mColumnStart;

    clear(state, 7);

    expect(state.mText.slice(0, 6)).toEqual(Array.from({ length: 6 }, () => ' '));
    expect(state.mText.slice(6)).toEqual(['Z', 'Z', 'Z']);
    expect(state.mStyle).toEqual(Array.from({ length: 6 }, () => 7));
    expect(state.mSpaceUsed).toBe(6);
    expect(state.mHasNonOneWidthOrSurrogateChars).toBe(false);
    expect(state.mCellWidth).toBe(cellWidth);
    expect(state.mColumnStart).toBe(columnStart);

    const fresh = createState(6);
    clear(fresh, 0);
    expect(fresh.mCellWidth).toBeNull();
    expect(fresh.mColumnStart).toBeNull();
  });

  it('rebuilds retained metadata in place from a cleared row before lookups rely on it', () => {
    const { createState, clear, ensureMetadata } = buildStatefulRowOperations();
    const state = createState(6);
    state.mCellWidth = new Int32Array([2, 0, 1, 1, 1, 1]);
    state.mColumnStart = new Int32Array([0, 0, 3, 4, 5, 5]);
    state.mHasNonOneWidthOrSurrogateChars = true;
    const cellWidth = state.mCellWidth;
    const columnStart = state.mColumnStart;

    clear(state, 0);
    state.mText[0] = 'x';
    state.mText[2] = 'y';
    state.mHasNonOneWidthOrSurrogateChars = true;
    ensureMetadata(state);

    expect(state.mCellWidth).toBe(cellWidth);
    expect(state.mColumnStart).toBe(columnStart);
    expect([...state.mCellWidth]).toEqual([1, 1, 1, 1, 1, 1]);
    expect([...state.mColumnStart]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('rebuilds stale retained metadata in place when a lookup needs it after clear', () => {
    const { createState, clear, findStartOfColumn, wideStartingAt } = buildStatefulRowLookups();
    const state = createState(6);
    state.mCellWidth = new Int32Array([2, 0, 1, 1, 1, 1]);
    state.mColumnStart = new Int32Array([0, 0, 3, 4, 5, 5]);
    state.mHasNonOneWidthOrSurrogateChars = true;
    const cellWidth = state.mCellWidth;
    const columnStart = state.mColumnStart;

    clear(state, 0);
    // Cleared rows are single-width spaces, so lookups stay on the fast path
    // until content that actually needs metadata is present.
    expect(findStartOfColumn(state, 2)).toBe(2);
    expect(wideStartingAt(state, 0)).toBe(false);
    expect(state.mMetadataStale).toBe(true);

    state.mHasNonOneWidthOrSurrogateChars = true;
    expect(findStartOfColumn(state, 2)).toBe(2);
    expect(findStartOfColumn(state, 6)).toBe(6);
    expect(wideStartingAt(state, 1)).toBe(false);
    expect(state.mCellWidth).toBe(cellWidth);
    expect(state.mColumnStart).toBe(columnStart);
    expect(state.mMetadataStale).toBe(false);
    expect([...state.mCellWidth]).toEqual([1, 1, 1, 1, 1, 1]);
    expect([...state.mColumnStart]).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
