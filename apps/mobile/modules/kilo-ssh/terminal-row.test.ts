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
