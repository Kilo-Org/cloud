/* eslint-disable import/no-nodejs-modules, max-lines-per-function, max-params, no-plusplus, no-continue, curly, no-new-func, typescript/no-implied-eval -- vitest-only behavior check, interprets the Android DECDC branch from TerminalEmulator.java under Node and never bundles it into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const emulatorSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalEmulator.java', import.meta.url),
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
    const ch = source[i];
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unbalanced braces in TerminalEmulator.java');
}

function extractDecdcBranch(source: string): string {
  const marker = "else if (b == '~') {";
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Missing DECDC branch: ${marker}`);
  const open = source.indexOf('{', start);
  const close = findClosingBrace(source, open);
  return source.slice(open + 1, close);
}

function translateJava(code: string): string {
  return code.replaceAll(/\bint\s+(\w+)\s*=/g, 'let $1 =');
}

function safeJava(code: string): string {
  if (
    !code.includes('mScreen.blockCopy(') ||
    !code.includes('blockClear(') ||
    !code.includes('mCursorCol') ||
    !code.includes('mRightMargin')
  ) {
    throw new Error('DECDC branch shape changed');
  }
  return code;
}

type DecdcRunner = (
  mScreen: {
    blockCopy(sx: number, sy: number, w: number, h: number, dx: number, dy: number): void;
    blockSet(sx: number, sy: number, w: number, h: number, val: number, style: number): void;
  },
  getArg0: (defaultValue: number) => number,
  blockClear: (sx: number, sy: number, w: number, h: number) => void,
  mCursorRow: number,
  mCursorCol: number,
  mRightMargin: number,
  mRows: number
) => void;

function createRunner(): DecdcRunner {
  const body = translateJava(extractDecdcBranch(emulatorSource));
  return new Function(
    'mScreen',
    'getArg0',
    'blockClear',
    'mCursorRow',
    'mCursorCol',
    'mRightMargin',
    'mRows',
    `'use strict';\n${safeJava(body)}`
  ) as DecdcRunner;
}

function createScreen(columns: number, rows: number, initialRow: string) {
  const grid = Array.from({ length: rows }, () =>
    Array.from({ length: columns }, (_unused, column) => initialRow[column] ?? ' ')
  );

  return {
    grid,
    blockCopy(sx: number, sy: number, w: number, h: number, dx: number, dy: number) {
      if (w === 0) return;
      if (
        sx < 0 ||
        sx + w > columns ||
        sy < 0 ||
        sy + h > rows ||
        dx < 0 ||
        dx + w > columns ||
        dy < 0 ||
        dy + h > rows
      ) {
        throw new Error('IllegalArgumentException');
      }
      const snapshot = Array.from({ length: h }, (_unused, y) =>
        (grid[sy + y] ?? []).slice(sx, sx + w)
      );
      for (let y = 0; y < h; y++) {
        const target = grid[dy + y];
        const source = snapshot[y];
        if (!target || !source) continue;
        for (let x = 0; x < w; x++) {
          const value = source[x];
          if (value !== undefined) target[dx + x] = value;
        }
      }
    },
    blockSet(sx: number, sy: number, w: number, h: number, val: number) {
      if (sx < 0 || sx + w > columns || sy < 0 || sy + h > rows) {
        throw new Error('IllegalArgumentException');
      }
      for (let y = 0; y < h; y++) {
        const target = grid[sy + y];
        if (!target) continue;
        for (let x = 0; x < w; x++) {
          target[sx + x] = String.fromCodePoint(val);
        }
      }
    },
  };
}

function runDecdc(options: {
  rows: number;
  cursorRow: number;
  cursorCol: number;
  rightMargin: number;
  arg?: number;
  initialRow?: string;
}) {
  const columns = options.initialRow?.length ?? 10;
  const screen = createScreen(columns, options.rows, options.initialRow ?? 'ABCDEFGHIJ');
  const runner = createRunner();
  runner(
    screen,
    defaultValue => options.arg ?? defaultValue,
    (sx, sy, w, h) => {
      screen.blockSet(sx, sy, w, h, 32);
    },
    options.cursorRow,
    options.cursorCol,
    options.rightMargin,
    options.rows
  );
  return screen.grid.map(row => row.join(''));
}

describe('TerminalEmulator DECDC handling', () => {
  it('clears deleted columns at the cursor column when the cursor row is greater', () => {
    const rows = runDecdc({
      rows: 4,
      cursorRow: 2,
      cursorCol: 1,
      rightMargin: 10,
      arg: 2,
    });
    expect(rows[0]).toBe('ADEFGHIJ  ');
    expect(rows[2]).toBe('ADEFGHIJ  ');
  });

  it('clears trailing columns near the right margin when the cursor row is smaller', () => {
    const rows = runDecdc({
      rows: 4,
      cursorRow: 0,
      cursorCol: 3,
      rightMargin: 10,
      arg: 2,
    });
    expect(rows[0]).toBe('ABCFGHIJ  ');
  });

  it('clears within active horizontal margins without touching columns outside them', () => {
    const rows = runDecdc({
      rows: 4,
      cursorRow: 2,
      cursorCol: 3,
      rightMargin: 8,
      arg: 2,
      initialRow: '0123456789',
    });
    expect(rows[2]).toBe('012567  89');
    expect(rows[0]).toBe('012567  89');
  });
});
