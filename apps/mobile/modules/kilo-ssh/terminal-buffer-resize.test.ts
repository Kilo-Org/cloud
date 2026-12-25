/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, no-bitwise, no-plusplus, no-continue, curly, max-params, no-new-func, typescript/no-implied-eval, unicorn/prefer-code-point, class-methods-use-this -- vitest-only behavior and allocation-count check that interprets the Android TerminalBuffer resize methods from Java source under Node */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const bufferSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalBuffer.java', import.meta.url),
    'utf8'
  )
);

const METHOD_NAMES = [
  'getActiveTranscriptRows',
  'getActiveRows',
  'externalToInternalRow',
  'setLineWrap',
  'getLineWrap',
  'clearLineWrap',
  'resize',
  'blockCopyLinesDown',
  'scrollDownOneLine',
  'blockSet',
  'allocateFullLineIfNecessary',
  'setChar',
  'getStyleAt',
  'setOrClearEffect',
  'clearTranscript',
] as const;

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

function extractMethod(source: string, name: string): { params: string; body: string } {
  const pattern = new RegExp(
    `\\b(?:public|private|protected)\\s+(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing TerminalBuffer method: ${name}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  const header = source.slice(match.index, open);
  return { params: parseParams(header), body: source.slice(open + 1, close) };
}

function parseParams(header: string): string {
  const open = header.indexOf('(');
  const close = header.lastIndexOf(')');
  return header
    .slice(open + 1, close)
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
}

function translateCharLiteral(literal: string): string {
  if (literal.startsWith('\\')) {
    const escapes: Record<string, number> = { n: 10, r: 13, t: 9, '\\': 92, "'": 39 };
    const value = escapes[literal.slice(1)];
    if (value !== undefined) return String(value);
  }
  return String(literal.codePointAt(0) ?? 32);
}

function translateJavaBody(body: string): string {
  let output = body;
  output = output.replaceAll(/'(\\.|[^'\\])'/g, (_match, inner: string) =>
    translateCharLiteral(inner)
  );
  output = output.replaceAll(/\bnew\s+TerminalRow\s*\[([^\]]+)\]/g, 'Array($1).fill(null)');
  output = output.replaceAll(
    /\b(?:final\s+)?(?:int|long|boolean|char|TerminalRow(?:\[\])?)\s+(\w+)\s*=/g,
    'let $1 ='
  );
  output = output.replaceAll(
    /(?<![.\w$])(mScreenFirstRow|mActiveTranscriptRows|mTotalRows|mScreenRows|mColumns|mLines)\b/g,
    'this.$1'
  );
  output = output.replaceAll(
    /(?<![.\w$])(blockSet|scrollDownOneLine|setLineWrap|externalToInternalRow|allocateFullLineIfNecessary|setChar|getLineWrap|blockCopyLinesDown|clearLineWrap)\s*\(/g,
    'this.$1('
  );
  return output;
}

function stripParametersOnly(params: string): string {
  return params
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
}

type BufferRow = {
  mLineWrap: boolean;
  mStyle: number[];
  mText: number[];
  clear(style: number): void;
  findStartOfColumn(column: number): number;
  getSpaceUsed(): number;
  getStyle(column: number): number;
  isBlank(): boolean;
  setChar(column: number, codePoint: number, style: number): void;
};

type BufferInstance = {
  mLines: (BufferRow | null)[];
  mTotalRows: number;
  mScreenRows: number;
  mColumns: number;
  clearLineWrap(row: number): void;
  clearTranscript(): void;
  externalToInternalRow(externalRow: number): number;
  getActiveRows(): number;
  getActiveTranscriptRows(): number;
  getLineWrap(row: number): boolean;
  getStyleAt(externalRow: number, column: number): number;
  resize(
    newColumns: number,
    newRows: number,
    newTotalRows: number,
    cursor: number[],
    currentStyle: number,
    altScreen: boolean
  ): void;
  scrollDownOneLine(topMargin: number, bottomMargin: number, style: number): void;
  setChar(column: number, row: number, codePoint: number, style: number): void;
  setLineWrap(row: number): void;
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

function createHarness() {
  let allocations = 0;

  class TerminalRow implements BufferRow {
    mColumns: number;
    mText: number[];
    mStyle: number[];
    mSpaceUsed: number;
    mLineWrap = false;

    constructor(columns: number, style: number) {
      allocations++;
      this.mColumns = columns;
      this.mText = Array.from({ length: Math.max(columns * 2, columns) }, () => 32);
      this.mStyle = Array.from({ length: columns }, () => 0);
      this.mSpaceUsed = columns;
      this.clear(style);
    }

    clear(style: number): void {
      this.mText.fill(32);
      this.mStyle.fill(style);
      this.mSpaceUsed = this.mColumns;
    }

    isBlank(): boolean {
      for (let i = 0; i < this.mSpaceUsed; i++) {
        if (this.mText[i] !== 32) return false;
      }
      return true;
    }

    getSpaceUsed(): number {
      return this.mSpaceUsed;
    }

    getStyle(column: number): number {
      return this.mStyle[column] ?? 0;
    }

    findStartOfColumn(column: number): number {
      return column;
    }

    setChar(column: number, codePoint: number, style: number): void {
      this.mStyle[column] = style;
      this.mText[column] = codePoint;
    }
  }

  const Character = {
    isHighSurrogate(value: number): boolean {
      return value >= 55296 && value <= 56319;
    },
    toCodePoint(high: number, low: number): number {
      return (high - 55296) * 1024 + (low - 56320) + 65536;
    },
  };

  const WcWidth = {
    width(codePoint: number): number {
      if (codePoint >= 768 && codePoint <= 879) return 0;
      return 1;
    },
  };

  const Arrays = {
    fill(array: unknown[], ...args: unknown[]): void {
      if (args.length === 3) {
        const [from, to, value] = args as [number, number, unknown];
        for (let i = from; i < to; i++) array[i] = value;
      } else {
        array.fill(args[0]);
      }
    },
  };

  const TextStyle = {
    NORMAL: 0,
    encode(_foreColor: number, _backColor: number, effect: number): number {
      return effect & 511;
    },
    decodeForeColor(): number {
      return 0;
    },
    decodeBackColor(): number {
      return 0;
    },
    decodeEffect(style: number): number {
      return style & 1023;
    },
  };

  const constructorMatch = /public\s+TerminalBuffer\s*\([^)]*\)\s*\{/.exec(bufferSource);
  if (!constructorMatch) throw new Error('Missing TerminalBuffer constructor');
  const constructorOpen = bufferSource.indexOf('{', constructorMatch.index);
  const constructorClose = findClosingBrace(bufferSource, constructorOpen);
  const constructorHeader = bufferSource.slice(constructorMatch.index, constructorOpen);
  const constructorBody = bufferSource.slice(constructorOpen + 1, constructorClose);

  let classSource = `'use strict';\nclass TerminalBuffer {\n`;
  classSource += `constructor(${parseParams(constructorHeader)}) {this.mActiveTranscriptRows = 0; this.mScreenFirstRow = 0;${translateJavaBody(constructorBody)}}\n`;
  for (const name of METHOD_NAMES) {
    const method = extractMethod(bufferSource, name);
    classSource += `${name}(${stripParametersOnly(method.params)}) {${translateJavaBody(method.body)}}\n`;
  }
  classSource += `}`;

  const factory = new Function(
    'TerminalRow',
    'TextStyle',
    'Arrays',
    'Character',
    'WcWidth',
    `${classSource}\nreturn TerminalBuffer;`
  ) as (
    ...deps: unknown[]
  ) => new (columns: number, totalRows: number, screenRows: number) => BufferInstance;
  const TerminalBufferClass = factory(TerminalRow, TextStyle, Arrays, Character, WcWidth);

  return {
    createBuffer(columns: number, totalRows: number, screenRows: number): BufferInstance {
      return new TerminalBufferClass(columns, totalRows, screenRows);
    },
    resetAllocations(): void {
      allocations = 0;
    },
    allocationCount(): number {
      return allocations;
    },
  };
}

function writeText(buffer: BufferInstance, externalRow: number, text: string, style: number): void {
  for (let column = 0; column < text.length; column++) {
    buffer.setChar(column, externalRow, text.codePointAt(column) ?? 32, style);
  }
}

function activeRowText(buffer: BufferInstance, externalRow: number): string {
  const row = buffer.mLines[buffer.externalToInternalRow(externalRow)];
  if (!row) return '';
  let text = '';
  for (let i = 0; i < row.getSpaceUsed(); i++) {
    text += String.fromCodePoint(row.mText[i] ?? 32);
  }
  return text.trimEnd();
}

function activeRowStyles(buffer: BufferInstance, externalRow: number): number[] {
  const row = buffer.mLines[buffer.externalToInternalRow(externalRow)];
  if (!row) return [];
  return Array.from({ length: buffer.mColumns }, (_value, column) => row.getStyle(column));
}

function inactiveSlotCount(buffer: BufferInstance): number {
  let nulls = 0;
  for (const row of buffer.mLines) {
    if (row === null) nulls++;
  }
  return nulls;
}

function activeSlotCount(buffer: BufferInstance): number {
  let rows = 0;
  for (const row of buffer.mLines) {
    if (row !== null) rows++;
  }
  return rows;
}

describe('TerminalBuffer column-changing resize', () => {
  it('allocates only visible rows and leaves inactive scrollback slots null', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(12, 200, 4);
    writeText(buffer, 0, 'hello', 7);
    writeText(buffer, 1, 'world', 9);
    writeText(buffer, 2, 'abc', 11);
    const cursor = [0, 3];

    harness.resetAllocations();
    buffer.resize(16, 4, 200, cursor, 55, false);

    expect(harness.allocationCount()).toBe(Math.min(4, 200));
    expect(cursor).toEqual([0, 3]);
    expect(activeRowText(buffer, 0)).toBe('hello');
    expect(activeRowText(buffer, 1)).toBe('world');
    expect(activeRowText(buffer, 2)).toBe('abc');
    expect(activeRowText(buffer, 3)).toBe('');
    expect(buffer.getLineWrap(0)).toBe(false);
    buffer.setLineWrap(0);
    expect(buffer.getLineWrap(0)).toBe(true);
    buffer.clearLineWrap(0);
    expect(buffer.getLineWrap(0)).toBe(false);
    expect(activeRowStyles(buffer, 0)).toEqual([
      7, 7, 7, 7, 7, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55,
    ]);
    expect(activeRowStyles(buffer, 1)).toEqual([
      9, 9, 9, 9, 9, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55,
    ]);
    expect(activeRowStyles(buffer, 2)).toEqual([
      11, 11, 11, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55, 55,
    ]);
    expect(activeSlotCount(buffer)).toBe(4);
    expect(inactiveSlotCount(buffer)).toBe(196);
    for (let row = 0; row < 4; row++) {
      expect(buffer.mLines[row]).not.toBeNull();
    }
    for (let row = 4; row < 200; row++) {
      expect(buffer.mLines[row]).toBeNull();
    }

    buffer.setOrClearEffect(8, true, false, false, 0, 16, 0, 0, 1, 16);
    expect(buffer.getStyleAt(0, 0)).toBe(15);
  });

  it('reflows wrapped content, cursor and inactive slots deterministically', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(12, 16, 5);
    for (let column = 0; column < 12; column++) {
      buffer.setChar(column, 0, 'abcdefghijkl'.codePointAt(column) ?? 32, 11);
    }
    writeText(buffer, 1, 'AB', 22);
    const cursor = [0, 2];

    harness.resetAllocations();
    buffer.resize(6, 5, 16, cursor, 55, false);

    expect(harness.allocationCount()).toBe(Math.min(5, 16));
    expect(cursor).toEqual([0, 3]);
    expect(buffer.getActiveTranscriptRows()).toBe(0);
    expect(activeRowText(buffer, 0)).toBe('abcdef');
    expect(activeRowText(buffer, 1)).toBe('ghijkl');
    expect(activeRowText(buffer, 2)).toBe('AB');
    expect(activeRowText(buffer, 3)).toBe('');
    expect(activeRowText(buffer, 4)).toBe('');
    expect(buffer.getLineWrap(0)).toBe(true);
    expect(buffer.getLineWrap(1)).toBe(false);
    expect(activeRowStyles(buffer, 0)).toEqual([11, 11, 11, 11, 11, 11]);
    expect(activeRowStyles(buffer, 1)).toEqual([11, 11, 11, 11, 11, 11]);
    expect(activeRowStyles(buffer, 2)).toEqual([22, 22, 55, 55, 55, 55]);
    expect(activeSlotCount(buffer)).toBe(5);
    expect(inactiveSlotCount(buffer)).toBe(11);
  });

  it('lazily allocates transcript rows when reflow scrolls populated rows', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(10, 12, 3);
    writeText(buffer, 0, '0123456789', 11);
    writeText(buffer, 1, 'abcdefghij', 22);
    writeText(buffer, 2, 'klmnopqrst', 33);
    const cursor = [9, 2];

    harness.resetAllocations();
    buffer.resize(5, 3, 12, cursor, 55, false);

    const newActive = buffer.getActiveTranscriptRows();
    expect(newActive).toBe(3);
    expect(harness.allocationCount()).toBe(Math.min(3, 12) + newActive);
    expect(cursor).toEqual([4, 2]);
    expect(activeRowText(buffer, -3)).toBe('01234');
    expect(activeRowText(buffer, -2)).toBe('56789');
    expect(activeRowText(buffer, -1)).toBe('abcde');
    expect(activeRowText(buffer, 0)).toBe('fghij');
    expect(activeRowText(buffer, 1)).toBe('klmno');
    expect(activeRowText(buffer, 2)).toBe('pqrst');
    expect(buffer.getLineWrap(-3)).toBe(true);
    expect(buffer.getLineWrap(-2)).toBe(false);
    expect(buffer.getLineWrap(-1)).toBe(true);
    expect(buffer.getLineWrap(0)).toBe(false);
    expect(buffer.getLineWrap(1)).toBe(true);
    expect(buffer.getLineWrap(2)).toBe(false);
    expect(activeSlotCount(buffer)).toBe(6);
    expect(inactiveSlotCount(buffer)).toBe(6);
    for (let externalRow = -newActive; externalRow < 3; externalRow++) {
      expect(buffer.mLines[buffer.externalToInternalRow(externalRow)]).not.toBeNull();
    }
  });

  it('caps transcript row allocations when reflow fills the circular buffer', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(20, 8, 2);
    writeText(buffer, 0, '0123456789abcdefghij', 11);
    writeText(buffer, 1, 'klmnopqrstuvwxyz0123', 22);
    const cursor = [0, 0];

    harness.resetAllocations();
    buffer.resize(2, 2, 8, cursor, 55, false);

    const newActive = buffer.getActiveTranscriptRows();
    expect(newActive).toBe(6);
    expect(harness.allocationCount()).toBe(Math.min(2, 8) + newActive);
    expect(harness.allocationCount()).toBe(8);
    expect(activeSlotCount(buffer)).toBe(8);
    expect(inactiveSlotCount(buffer)).toBe(0);
    for (let externalRow = -newActive; externalRow < 2; externalRow++) {
      expect(buffer.mLines[buffer.externalToInternalRow(externalRow)]).not.toBeNull();
    }
  });

  it('allocates every row for alternate-screen column resizing', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(8, 4, 4);
    writeText(buffer, 0, 'alt', 3);
    const cursor = [3, 0];

    harness.resetAllocations();
    buffer.resize(12, 4, 4, cursor, 66, true);

    expect(harness.allocationCount()).toBe(4);
    expect(activeSlotCount(buffer)).toBe(4);
    expect(inactiveSlotCount(buffer)).toBe(0);
    expect(buffer.getActiveTranscriptRows()).toBe(0);
    expect(cursor).toEqual([3, 0]);
    expect(activeRowText(buffer, 0)).toBe('alt');
  });

  it('handles a row-only expansion after a sparse resize', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(10, 8, 4);
    writeText(buffer, 0, 'alpha', 4);
    writeText(buffer, 1, 'beta', 5);
    writeText(buffer, 2, 'gamma', 6);
    let cursor = [0, 3];

    harness.resetAllocations();
    buffer.resize(12, 4, 8, cursor, 77, false);
    expect(harness.allocationCount()).toBe(4);
    expect(activeSlotCount(buffer)).toBe(4);

    cursor = [0, 3];
    harness.resetAllocations();
    buffer.resize(12, 5, 8, cursor, 77, false);

    expect(harness.allocationCount()).toBe(1);
    expect(buffer.getActiveTranscriptRows()).toBe(0);
    expect(activeSlotCount(buffer)).toBe(5);
    expect(inactiveSlotCount(buffer)).toBe(3);
    expect(activeRowText(buffer, 0)).toBe('alpha');
    expect(activeRowText(buffer, 1)).toBe('beta');
    expect(activeRowText(buffer, 2)).toBe('gamma');
    expect(activeRowText(buffer, 3)).toBe('');
    expect(activeRowText(buffer, 4)).toBe('');
    expect(activeRowStyles(buffer, 4)).toEqual(Array.from({ length: 12 }, () => 77));
  });

  it('clears transcript rows to null using the Java Arrays.fill overload', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(10, 12, 3);
    writeText(buffer, 0, '0123456789', 11);
    writeText(buffer, 1, 'abcdefghij', 22);
    writeText(buffer, 2, 'klmnopqrst', 33);
    const cursor = [9, 2];

    buffer.resize(5, 3, 12, cursor, 55, false);
    expect(buffer.getActiveTranscriptRows()).toBe(3);
    expect(inactiveSlotCount(buffer)).toBe(6);

    buffer.clearTranscript();

    expect(buffer.getActiveTranscriptRows()).toBe(0);
    expect(activeSlotCount(buffer)).toBe(3);
    expect(inactiveSlotCount(buffer)).toBe(9);
    expect(activeRowText(buffer, 0)).toBe('fghij');
    expect(activeRowText(buffer, 1)).toBe('klmno');
    expect(activeRowText(buffer, 2)).toBe('pqrst');
  });

  it('keeps margin-fixed rows fixed when margin-bounded scrolling lazily allocates', () => {
    const harness = createHarness();
    const buffer = harness.createBuffer(8, 10, 4);
    writeText(buffer, 0, 'top', 1);
    writeText(buffer, 1, 'one', 2);
    writeText(buffer, 2, 'two', 3);
    writeText(buffer, 3, 'bot', 4);
    const cursor = [3, 3];

    buffer.resize(10, 4, 10, cursor, 55, false);
    expect(inactiveSlotCount(buffer)).toBe(6);

    harness.resetAllocations();
    buffer.scrollDownOneLine(1, 3, 88);

    expect(buffer.getActiveTranscriptRows()).toBe(1);
    expect(harness.allocationCount()).toBe(1);
    expect(activeSlotCount(buffer)).toBe(5);
    expect(inactiveSlotCount(buffer)).toBe(5);
    expect(activeRowText(buffer, 0)).toBe('top');
    expect(activeRowText(buffer, 1)).toBe('two');
    expect(activeRowText(buffer, 2)).toBe('');
    expect(activeRowText(buffer, 3)).toBe('bot');
    expect(activeRowStyles(buffer, 2)).toEqual(Array.from({ length: 10 }, () => 88));
  });
});
