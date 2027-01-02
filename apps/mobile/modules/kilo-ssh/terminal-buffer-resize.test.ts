/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, no-new-func, typescript/no-implied-eval, no-plusplus, no-continue, curly, max-params, unicorn/prefer-code-point -- vitest-only behavior and structural work-count check that interprets the Android TerminalBuffer methods from Java source under Node and never bundles them into the app */
/* oxlint-disable eslint/init-declarations, eslint/no-bitwise, typescript/no-unsafe-call, typescript/prefer-readonly, typescript/prefer-string-starts-ends-with, typescript/switch-exhaustiveness-check, unicorn/no-new-array, unicorn/number-literal-case, unicorn/prefer-math-trunc, unicorn/prefer-ternary, unicorn/switch-case-braces -- mirrors Java bit/switch semantics while interpreting the Android terminal buffer in a deterministic test harness */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const bufferSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalBuffer.java', import.meta.url),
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
  throw new Error('Unbalanced braces in TerminalBuffer.java');
}

function extractMethodBody(source: string, name: string, signatureHint?: string): string {
  const pattern = new RegExp(
    `\\b(?:public|private|protected)\\s+[\\w<>\\[\\]]+\\s+${name}\\s*\\(`,
    'g'
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const openParen = source.indexOf('(', match.index);
    const closeParen = source.indexOf(')', openParen);
    const header = source.slice(match.index, closeParen + 1);
    if (signatureHint && !header.includes(signatureHint)) continue;
    const open = source.indexOf('{', closeParen);
    const close = findClosingBrace(source, open);
    return source.slice(open + 1, close);
  }
  throw new Error(`Missing TerminalBuffer method: ${name}`);
}

function translateJava(body: string): string {
  let code = body;
  code = code.replace(/'(?:\\.|[^'\\])'/g, literal => {
    const inner = literal.slice(1, -1);
    if (inner[0] === '\\') {
      switch (inner[1]) {
        case 'n':
          return '10';
        case 't':
          return '9';
        case 'r':
          return '13';
        case '\\':
          return '92';
        case "'":
          return '39';
        default:
          return String(inner.charCodeAt(1));
      }
    }
    return String(inner.charCodeAt(0));
  });
  code = code.replace(/new\s+TerminalRow\s*\[\s*([^\]]+?)\s*\]/g, 'new Array($1).fill(null)');
  code = code.replace(/\(\s*(?:int|long|char|boolean)\s*\)\s*/g, '');
  code = code.replace(/\bfor\s*\(\s*(?:int|long|char|boolean)\s+/g, 'for (let ');
  code = code.replace(
    /\b(?:final\s+)?(?:int|long|char|boolean|TerminalRow|StringBuilder|String)(?:\[\])?\s+(\w+)\s*=/g,
    'let $1 ='
  );
  code = code.replace(
    /\b(?:final\s+)?(?:int|long|char|boolean|TerminalRow|StringBuilder|String)(?:\[\])?\s+(\w+)\s*;/g,
    'let $1;'
  );
  for (const field of [
    'mLines',
    'mTotalRows',
    'mScreenRows',
    'mColumns',
    'mActiveTranscriptRows',
    'mScreenFirstRow',
  ]) {
    code = code.replace(new RegExp(`(?<![\\w.])${field}\\b`, 'g'), `this.${field}`);
  }
  for (const method of [
    'externalToInternalRow',
    'setLineWrap',
    'getLineWrap',
    'clearLineWrap',
    'setChar',
    'scrollDownOneLine',
    'blockCopyLinesDown',
    'allocateFullLineIfNecessary',
    'getSelectedText',
    'getActiveTranscriptRows',
  ]) {
    code = code.replace(new RegExp(`(?<![\\w.])${method}\\s*\\(`, 'g'), `this.${method}(`);
  }
  return code;
}

type AllocationCounter = { value: number };

function createTerminalRowClass(counter: AllocationCounter) {
  return class TerminalRow {
    mColumns: number;
    mText: number[];
    mStyle: number[];
    mLineWrap = false;
    mSpaceUsed: number;

    constructor(columns: number, style: number) {
      counter.value++;
      this.mColumns = columns;
      this.mText = new Array<number>(columns).fill(32);
      this.mStyle = new Array<number>(columns);
      this.mSpaceUsed = columns;
      this.clear(style);
    }

    clear(style: number): void {
      this.mText.fill(32);
      this.mStyle.fill(style);
      this.mSpaceUsed = this.mColumns;
    }

    getSpaceUsed(): number {
      return this.mSpaceUsed;
    }

    findStartOfColumn(column: number): number {
      if (column === this.mColumns) return this.mSpaceUsed;
      return column;
    }

    setChar(column: number, codePoint: number, style: number): void {
      this.mStyle[column] = style;
      this.mText[column] = codePoint;
    }

    getStyle(column: number): number {
      return this.mStyle[column] ?? 0;
    }

    isBlank(): boolean {
      for (let i = 0; i < this.mSpaceUsed; i++) if (this.mText[i] !== 32) return false;
      return true;
    }
  };
}

function createTextStyle() {
  const toBig = (value: number): bigint => BigInt(Math.trunc(value));
  return {
    encode(foreground: number, background: number, effect: number): number {
      const fore = foreground >>> 0;
      const back = background >>> 0;
      let result = BigInt(effect >>> 0) & 0b111111111n;
      if ((0xff000000 & fore) === 0xff000000) {
        result |= (1n << 9n) | ((BigInt(fore) & 0x00ffffffn) << 40n);
      } else {
        result |= (BigInt(fore) & 0b111111111n) << 40n;
      }
      if ((0xff000000 & back) === 0xff000000) {
        result |= (1n << 10n) | ((BigInt(back) & 0x00ffffffn) << 16n);
      } else {
        result |= (BigInt(back) & 0b111111111n) << 16n;
      }
      return Number(result);
    },
    decodeForeColor(style: number): number {
      const value = toBig(style);
      if ((value & (1n << 9n)) === 0n) return Number((value >> 40n) & 0b111111111n);
      return 0xff000000 | Number((value >> 40n) & 0x00ffffffn) | 0;
    },
    decodeBackColor(style: number): number {
      const value = toBig(style);
      if ((value & (1n << 10n)) === 0n) return Number((value >> 16n) & 0b111111111n);
      return 0xff000000 | Number((value >> 16n) & 0x00ffffffn) | 0;
    },
    decodeEffect(style: number): number {
      return Number(toBig(style) & 0b111111111n);
    },
  };
}

class FakeStringBuilder {
  private parts: string[] = [];

  append(value: number[] | number | string, start?: number, end?: number): this {
    if (Array.isArray(value)) {
      let text = '';
      for (let i = start ?? 0; i < (end ?? 0); i++) text += String.fromCharCode(value[i] ?? 0);
      this.parts.push(text);
    } else if (typeof value === 'number') {
      this.parts.push(String.fromCharCode(value));
    } else {
      this.parts.push(value);
    }
    return this;
  }

  toString(): string {
    return this.parts.join('');
  }
}

const methodSpecs: [string, string, string?][] = [
  ['externalToInternalRow', 'externalRow'],
  ['setLineWrap', 'row'],
  ['getLineWrap', 'row'],
  ['clearLineWrap', 'row'],
  ['resize', 'newColumns,newRows,newTotalRows,cursor,currentStyle,altScreen'],
  ['blockCopyLinesDown', 'srcInternal,len'],
  ['scrollDownOneLine', 'topMargin,bottomMargin,style'],
  ['blockSet', 'sx,sy,w,h,val,style'],
  ['allocateFullLineIfNecessary', 'row'],
  ['getActiveTranscriptRows', ''],
  ['setChar', 'column,row,codePoint,style'],
  [
    'setOrClearEffect',
    'bits,setOrClear,reverse,rectangular,leftMargin,rightMargin,top,left,bottom,right',
  ],
  ['getSelectedText', 'selX1,selY1,selX2,selY2,joinBackLines,joinFullLines', 'joinFullLines'],
];

const compiledMethods = methodSpecs
  .map(([name, params, hint]) => {
    const body = translateJava(extractMethodBody(bufferSource, name, hint));
    return `${name}(${params}) {\n${body}\n}`;
  })
  .join('\n');

type Buffers = {
  mLines: (TransactionRow | null)[];
  mTotalRows: number;
  mScreenRows: number;
  mColumns: number;
  mActiveTranscriptRows: number;
  mScreenFirstRow: number;
  externalToInternalRow(row: number): number;
  resize(
    newColumns: number,
    newRows: number,
    newTotalRows: number,
    cursor: number[],
    currentStyle: number,
    altScreen: boolean
  ): void;
  setChar(column: number, row: number, codePoint: number, style: number): void;
  setLineWrap(row: number): void;
  getLineWrap(row: number): boolean;
  clearLineWrap(row: number): void;
  getSelectedText(
    selX1: number,
    selY1: number,
    selX2: number,
    selY2: number,
    joinBackLines: boolean,
    joinFullLines: boolean
  ): string;
  setOrClearEffect(
    bits: number,
    setOrClear: boolean,
    reverse: boolean,
    rectangular: boolean,
    leftMargin: number,
    rightMargin: number,
    top: number,
    left: number,
    bottom: number,
    right: number
  ): void;
};

type TransactionRow = {
  mText: number[];
  mLineWrap: boolean;
  getStyle(column: number): number;
  isBlank(): boolean;
};

function createHarness() {
  const counter: AllocationCounter = { value: 0 };
  let wcWidthCalls = 0;
  let externalToInternalRowCalls = 0;
  const TerminalRow = createTerminalRowClass(counter);
  const WcWidth = {
    width(codePoint: number): number {
      wcWidthCalls++;
      if (codePoint === 0x4e00) {
        return 2;
      }
      if (codePoint === 0x0301) {
        return 0;
      }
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
  const factory = new Function(
    'TerminalRow',
    'WcWidth',
    'Character',
    'StringBuilder',
    'TextStyle',
    `'use strict'; return class TerminalBufferImpl {\n${compiledMethods}\n};`
  );
  const Impl = factory(TerminalRow, WcWidth, Character, FakeStringBuilder, createTextStyle());
  const buffer = new Impl() as Buffers;
  const baseExternalToInternalRow = buffer.externalToInternalRow.bind(buffer);
  buffer.externalToInternalRow = (externalRow: number) => {
    externalToInternalRowCalls++;
    return baseExternalToInternalRow(externalRow);
  };
  return {
    create(columns: number, totalRows: number, screenRows: number): Buffers {
      buffer.mColumns = columns;
      buffer.mTotalRows = totalRows;
      buffer.mScreenRows = screenRows;
      buffer.mLines = new Array(totalRows).fill(null);
      buffer.mActiveTranscriptRows = 0;
      buffer.mScreenFirstRow = 0;
      (buffer as unknown as { blockSet: (...args: number[]) => void }).blockSet(
        0,
        0,
        columns,
        screenRows,
        32,
        0
      );
      return buffer;
    },
    get allocations(): number {
      return counter.value;
    },
    resetAllocations(): void {
      counter.value = 0;
    },
    get externalToInternalRowCalls(): number {
      return externalToInternalRowCalls;
    },
    get wcWidthCalls(): number {
      return wcWidthCalls;
    },
    resetWorkCounts(): void {
      externalToInternalRowCalls = 0;
      wcWidthCalls = 0;
    },
  };
}

function decodeRow(row: TransactionRow, length: number): string {
  return String.fromCharCode(...row.mText.slice(0, length));
}

describe('TerminalBuffer column-changing resize', () => {
  it('preallocates only visible rows and leaves untouched scrollback entries null', () => {
    const harness = createHarness();
    const buffer = harness.create(10, 1000, 4);
    harness.resetAllocations();

    const cursor = [0, 0];
    buffer.resize(8, 4, 1000, cursor, 27, false);

    expect(harness.allocations).toBe(4);
    let nullRows = 0;
    for (let index = 0; index < buffer.mTotalRows; index++) {
      if (buffer.mLines[index] === null) nullRows++;
    }
    expect(nullRows).toBe(1000 - 4);
    for (let row = 0; row < 4; row++) {
      const line = buffer.mLines[row];
      expect(line).not.toBeNull();
      expect(line?.isBlank()).toBe(true);
      if (row > 0) expect(line?.getStyle(0)).toBe(27);
    }
    expect(cursor).toEqual([0, 0]);
  });

  it('preserves visible content, cursor placement, styles, and wrap state', () => {
    const harness = createHarness();
    const buffer = harness.create(6, 100, 3);
    buffer.setChar(0, 0, 97, 5);
    buffer.setChar(1, 0, 98, 5);

    const cursor = [2, 0];
    buffer.resize(4, 2, 50, cursor, 27, false);

    expect(cursor).toEqual([2, 0]);
    const firstRow = buffer.mLines[0];
    expect(firstRow).not.toBeNull();
    expect(decodeRow(firstRow as TransactionRow, 3)).toBe('ab ');
    expect(firstRow?.getStyle(0)).toBe(5);
    expect(buffer.mLines[1]?.isBlank()).toBe(true);
    expect(buffer.mLines[1]?.getStyle(0)).toBe(27);
    expect(buffer.getSelectedText(0, 0, 4, 1, true, false)).toBe('ab\n');

    const wrappedHarness = createHarness();
    const wrapped = wrappedHarness.create(6, 50, 3);
    for (let column = 0; column < 6; column++) wrapped.setChar(column, 0, 97 + column, 5);
    wrapped.setLineWrap(0);
    const wrappedCursor = [5, 0];
    wrapped.resize(4, 2, 50, wrappedCursor, 27, false);

    expect(decodeRow(wrapped.mLines[0] as TransactionRow, 4)).toBe('abcd');
    expect(decodeRow(wrapped.mLines[1] as TransactionRow, 2)).toBe('ef');
    expect(wrapped.getLineWrap(0)).toBe(true);
    expect(wrapped.getLineWrap(1)).toBe(false);
    expect(wrappedCursor).toEqual([1, 1]);
  });

  it('resolves each output row once and skips WcWidth for printable ASCII', () => {
    const harness = createHarness();
    const buffer = harness.create(80, 100, 1);
    for (let column = 0; column < 80; column++) {
      buffer.setChar(column, 0, 65 + (column % 26), 7);
    }
    harness.resetAllocations();
    harness.resetWorkCounts();

    const cursor = [79, 0];
    buffer.resize(100, 2, 100, cursor, 27, false);

    expect(harness.wcWidthCalls).toBe(0);
    expect(harness.externalToInternalRowCalls).toBe(1);
    expect(cursor).toEqual([79, 0]);
    const firstRow = buffer.mLines[0];
    expect(firstRow).not.toBeNull();
    expect(decodeRow(firstRow as TransactionRow, 80)).toBe(
      Array.from({ length: 80 }, (_, column) => String.fromCharCode(65 + (column % 26))).join('')
    );
  });

  it('uses WcWidth for non-ASCII characters and preserves wide-character wrapping', () => {
    const harness = createHarness();
    const buffer = harness.create(4, 50, 2);
    buffer.setChar(0, 0, 65, 5);
    buffer.setChar(1, 0, 0x4e00, 5);
    buffer.setChar(2, 0, 66, 5);
    harness.resetWorkCounts();

    const cursor = [3, 0];
    buffer.resize(3, 3, 50, cursor, 27, false);

    expect(harness.wcWidthCalls).toBe(1);
    expect(cursor).toEqual([0, 1]);
    expect(decodeRow(buffer.mLines[0] as TransactionRow, 2)).toBe('A\u4E00');
    expect(decodeRow(buffer.mLines[1] as TransactionRow, 1)).toBe('B');
    expect(buffer.getLineWrap(0)).toBe(true);
    expect(buffer.getLineWrap(1)).toBe(false);
  });

  it('refreshes the destination row after wrapping scrolls the screen', () => {
    const harness = createHarness();
    const buffer = harness.create(4, 20, 2);
    for (let column = 0; column < 4; column++) {
      buffer.setChar(column, 0, 65 + column, 3);
      buffer.setChar(column, 1, 69 + column, 3);
    }

    const cursor = [0, 0];
    buffer.resize(2, 2, 20, cursor, 27, false);

    const row0 = buffer.mLines[buffer.externalToInternalRow(0)];
    const row1 = buffer.mLines[buffer.externalToInternalRow(1)];
    expect(decodeRow(row0 as TransactionRow, 2)).toBe('EF');
    expect(decodeRow(row1 as TransactionRow, 2)).toBe('GH');
    expect(buffer.getLineWrap(0)).toBe(true);
    expect(buffer.getLineWrap(1)).toBe(false);
    expect(cursor).toEqual([0, 0]);
  });

  it('treats null rows as blank without allocation and allocates on mutation', () => {
    const harness = createHarness();
    const buffer = harness.create(5, 10, 3);
    const internalRow = buffer.externalToInternalRow(1);
    buffer.mLines[internalRow] = null;
    harness.resetAllocations();

    expect(buffer.getLineWrap(1)).toBe(false);
    buffer.clearLineWrap(1);
    expect(buffer.mLines[internalRow]).toBeNull();
    expect(harness.allocations).toBe(0);

    expect(buffer.getSelectedText(0, 0, 5, 2, true, false)).toBe('\n\n');
    expect(buffer.mLines[internalRow]).toBeNull();
    expect(harness.allocations).toBe(0);

    buffer.setLineWrap(1);
    expect(harness.allocations).toBe(1);
    expect(buffer.mLines[internalRow]).not.toBeNull();
    expect(buffer.getLineWrap(1)).toBe(true);

    const effectRow = buffer.externalToInternalRow(2);
    buffer.mLines[effectRow] = null;
    harness.resetAllocations();
    buffer.setOrClearEffect(1, true, false, true, 0, 5, 2, 0, 3, 5);
    expect(harness.allocations).toBe(1);
    const effectLine = buffer.mLines[effectRow] as TransactionRow | null;
    expect(effectLine).not.toBeNull();
    expect((effectLine as TransactionRow).getStyle(0)).toBe(1);
  });

  it('clamps setOrClearEffect coordinates and skips empty spans without allocating rows', () => {
    const harness = createHarness();
    const buffer = harness.create(5, 20, 4);
    buffer.mLines.fill(null);
    harness.resetAllocations();

    buffer.setOrClearEffect(1, true, false, true, -3, 99, -2, -4, 99, 99);
    expect(harness.allocations).toBe(4);
    for (let row = 0; row < 4; row++) {
      const line = buffer.mLines[buffer.externalToInternalRow(row)] as
        | (TransactionRow & {
            mStyle: number[];
          })
        | null;
      expect(line).not.toBeNull();
      expect((line as TransactionRow & { mStyle: number[] }).mStyle.length).toBe(5);
      for (let column = 0; column < 5; column++) expect(line?.getStyle(column)).toBe(1);
    }
    expect(buffer.mLines[4]).toBeNull();

    const emptyHarness = createHarness();
    const emptyBuffer = emptyHarness.create(5, 20, 4);
    emptyBuffer.mLines.fill(null);
    emptyHarness.resetAllocations();

    emptyBuffer.setOrClearEffect(1, true, false, true, 0, 5, 0, 4, 2, 2);
    emptyBuffer.setOrClearEffect(1, true, false, true, 0, 5, 5, 0, 10, 5);
    emptyBuffer.setOrClearEffect(1, true, false, true, 0, 5, -3, 0, -1, 5);
    expect(emptyHarness.allocations).toBe(0);
  });

  it('uses clamped continuation margins for stream-mode rows affected by clamping', () => {
    const harness = createHarness();
    const buffer = harness.create(5, 20, 4);
    buffer.mLines.fill(null);
    harness.resetAllocations();

    buffer.setOrClearEffect(1, true, false, false, -4, 3, -1, -2, 3, 99);

    expect(harness.allocations).toBe(3);
    const first = buffer.mLines[buffer.externalToInternalRow(0)] as TransactionRow | null;
    const second = buffer.mLines[buffer.externalToInternalRow(1)] as TransactionRow | null;
    const last = buffer.mLines[buffer.externalToInternalRow(2)] as TransactionRow | null;
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(last).not.toBeNull();
    for (const row of [first, second]) {
      for (let column = 0; column < 5; column++) {
        expect(row?.getStyle(column)).toBe(column < 3 ? 1 : 0);
      }
    }
    for (let column = 0; column < 5; column++) expect(last?.getStyle(column)).toBe(1);
    expect(buffer.mLines[buffer.externalToInternalRow(3)]).toBeNull();
  });
});
