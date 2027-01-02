/* eslint-disable import/no-nodejs-modules, no-new-func, typescript/no-implied-eval, max-classes-per-file, no-plusplus, no-continue, curly, max-params -- vitest-only behavior check that interprets the Android wide-character wrap guard from TerminalEmulator.java under Node and never bundles it into the app */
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
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unbalanced braces in TerminalEmulator.java');
}

function extractEmitTail(source: string): string {
  const methodIndex = source.indexOf('private void emitCodePoint(int codePoint)');
  if (methodIndex === -1) throw new Error('Missing TerminalEmulator.emitCodePoint');
  const methodOpen = source.indexOf('{', methodIndex);
  const methodClose = findClosingBrace(source, methodOpen);
  const marker = 'final boolean autoWrap';
  const markerIndex = source.indexOf(marker, methodOpen);
  if (markerIndex === -1 || markerIndex > methodClose) {
    throw new Error(`Missing wide-character wrap guard in emitCodePoint: ${marker}`);
  }
  return source.slice(markerIndex, methodClose).trim();
}

function translateJava(code: string): string {
  let output = code;
  output = output.replaceAll(/\bfinal\s+/g, '');
  output = output.replaceAll(
    /\b(?:boolean|int|long)\s+(\w+)\s*=/g,
    (_match, name: string) => `let ${name} =`
  );
  output = output.replaceAll(/\bm([A-Z]\w*)\b/g, 'state.m$1');
  return output;
}

const WIDE = 19968;
const width = (codePoint: number): number => {
  if (codePoint === WIDE) return 2;
  if (codePoint === 0) return 0;
  return 1;
};
const CANNOT_PUT_WIDE_IN_LAST_COLUMN = 'Cannot put wide character in last column';

function createRunner(): {
  run: (
    overrides?: Partial<{
      columns: number;
      leftMargin: number;
      rightMargin: number;
      bottomMargin: number;
      row: number;
      col: number;
      autoWrap: boolean;
      codePoint: number;
    }>
  ) => {
    state: {
      mColumns: number;
      mLeftMargin: number;
      mRightMargin: number;
      mBottomMargin: number;
      mCursorRow: number;
      mCursorCol: number;
      mAboutToAutoWrap: boolean;
      mInsertMode: boolean;
      mScreen: {
        setLineWrap: (row: number) => void;
        blockCopy: (...args: number[]) => void;
        setChar: (col: number, row: number, codePoint: number, style: number) => void;
      };
    };
    setChars: { col: number; row: number; codePoint: number }[];
    lineWraps: number[];
    scrolls: number;
  };
} {
  const body = translateJava(extractEmitTail(emulatorSource));
  const runEmit = new Function(
    'state',
    'codePoint',
    'isDecsetInternalBitSet',
    'DECSET_BIT_AUTOWRAP',
    'WcWidth',
    'getStyle',
    'scrollDownOneLine',
    `'use strict';\n${body}`
  ) as (
    state: unknown,
    codePoint: number,
    isDecsetInternalBitSet: (bit: number) => boolean,
    autowrapBit: number,
    wcWidth: { width(codePoint: number): number },
    getStyle: () => number,
    scrollDownOneLine: () => void
  ) => void;

  return {
    run(overrides = {}) {
      const columns = overrides.columns ?? 10;
      const leftMargin = overrides.leftMargin ?? 0;
      const rightMargin = overrides.rightMargin ?? 5;
      const bottomMargin = overrides.bottomMargin ?? 4;
      const setChars: { col: number; row: number; codePoint: number }[] = [];
      const lineWraps: number[] = [];
      const state = {
        mColumns: columns,
        mLeftMargin: leftMargin,
        mRightMargin: rightMargin,
        mBottomMargin: bottomMargin,
        mCursorRow: overrides.row ?? 0,
        mCursorCol: overrides.col ?? columns - 1,
        mAboutToAutoWrap: false,
        mInsertMode: false,
        mScreen: {
          setLineWrap(row: number) {
            lineWraps.push(row);
          },
          blockCopy(...args: number[]) {
            void args;
          },
          setChar(col: number, row: number, codePoint: number) {
            if (codePoint === WIDE && col === state.mColumns - 1) {
              throw new Error(CANNOT_PUT_WIDE_IN_LAST_COLUMN);
            }
            setChars.push({ col, row, codePoint });
          },
        },
      };
      let scrolls = 0;
      const autoWrap = overrides.autoWrap ?? true;
      runEmit(
        state,
        overrides.codePoint ?? WIDE,
        (bit: number) => bit === 7 && autoWrap,
        7,
        { width },
        () => 0,
        () => {
          scrolls++;
        }
      );
      return { state, setChars, lineWraps, scrolls };
    },
  };
}

describe('TerminalEmulator emitCodePoint wide-character last-column guard', () => {
  it('wraps to the left margin instead of placing a wide character in the last screen column', () => {
    const result = createRunner().run({
      columns: 10,
      leftMargin: 1,
      rightMargin: 5,
      row: 0,
      col: 9,
      autoWrap: true,
    });

    expect(result.lineWraps).toEqual([0]);
    expect(result.state.mCursorRow).toBe(1);
    expect(result.setChars).toEqual([{ col: 1, row: 1, codePoint: WIDE }]);
  });

  it('scrolls at the bottom margin when wrapping a wide character from the last screen column', () => {
    const result = createRunner().run({
      columns: 10,
      leftMargin: 0,
      rightMargin: 5,
      bottomMargin: 4,
      row: 3,
      col: 9,
      autoWrap: true,
    });

    expect(result.lineWraps).toEqual([3]);
    expect(result.scrolls).toBe(1);
    expect(result.state.mCursorRow).toBe(3);
    expect(result.setChars).toEqual([{ col: 0, row: 3, codePoint: WIDE }]);
  });

  it('ignores a wide character in the last screen column when autowrap is disabled', () => {
    const result = createRunner().run({
      columns: 10,
      leftMargin: 0,
      rightMargin: 5,
      row: 0,
      col: 9,
      autoWrap: false,
    });

    expect(result.setChars).toEqual([]);
    expect(result.lineWraps).toEqual([]);
    expect(result.scrolls).toBe(0);
  });

  it('still writes wide characters between the right margin and the last screen column', () => {
    const result = createRunner().run({
      columns: 10,
      leftMargin: 0,
      rightMargin: 5,
      row: 0,
      col: 7,
      autoWrap: false,
    });

    expect(result.setChars).toEqual([{ col: 7, row: 0, codePoint: WIDE }]);
    expect(result.lineWraps).toEqual([]);
  });

  it('keeps last-column behavior unchanged when the right margin equals the screen width', () => {
    const wrapped = createRunner().run({
      columns: 10,
      leftMargin: 0,
      rightMargin: 10,
      row: 0,
      col: 9,
      autoWrap: true,
    });
    expect(wrapped.lineWraps).toEqual([0]);
    expect(wrapped.setChars).toEqual([{ col: 0, row: 1, codePoint: WIDE }]);

    const ignored = createRunner().run({
      columns: 10,
      leftMargin: 0,
      rightMargin: 10,
      row: 0,
      col: 9,
      autoWrap: false,
    });
    expect(ignored.setChars).toEqual([]);
  });
});
