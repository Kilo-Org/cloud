/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, no-bitwise, no-plusplus, no-continue, curly, max-params, no-new-func, typescript/no-implied-eval, unicorn/prefer-code-point, class-methods-use-this -- vitest-only behavior check that interprets the Android TerminalRenderer width-cache methods under Node */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const rendererSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/view/TerminalRenderer.java', import.meta.url),
    'utf8'
  )
);
const viewSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/view/TerminalView.java', import.meta.url),
    'utf8'
  )
);
const terminalViewSource = stripJavaComments(
  readFileSync(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
      import.meta.url
    ),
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
  for (let i = openIndex; i < source.length;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        i++;
        if (current === '\\' && i < source.length) {
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error('Unbalanced braces in Java source');
}

function extractMethod(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:public|private|protected)\\s+(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing Java method: ${name}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function extractLongConstant(source: string, name: string): number {
  const pattern = new RegExp(`static\\s+final\\s+long\\s+${name}\\s*=\\s*([\\d_]+)L\\s*;`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing long constant: ${name}`);
  return Number((match[1] ?? '').replaceAll('_', ''));
}

function extractIntConstant(source: string, name: string): number {
  const match = new RegExp(`static\\s+final\\s+int\\s+${name}\\s*=\\s*([\\d_]+)\\s*;`).exec(source);
  if (!match) throw new Error(`Missing int constant: ${name}`);
  return Number((match[1] ?? '').replaceAll('_', ''));
}

function translateJava(code: string): string {
  let output = code;
  output = output.replaceAll(
    /\b(?:final\s+)?int\s+(\w+)\s*=\s*(-?\d+)\s*,\s*(\w+)\s*=\s*(-?\d+)\s*;/g,
    'let $1 = $2, $3 = $4;'
  );
  output = output.replaceAll(
    /\b(?:final\s+)?(?:long|int|float|boolean|char|char\[\]|int\[\]|TerminalRow|TerminalBuffer|CachedGlyphWidth)\s+(\w+)\s*=/g,
    'let $1 ='
  );
  output = output.replaceAll(
    /\b(?:final\s+)?(?:long|int|float|boolean|char|char\[\]|int\[\]|TerminalRow|TerminalBuffer|CachedGlyphWidth)\s+(\w+)\s*;/g,
    'let $1;'
  );
  output = output.replaceAll(/\bfor\s*\(\s*(?:int|char|long|boolean)\s+/g, 'for (let ');
  output = output.replaceAll(/\b(?:final\s+)?Iterator<\w+>\s+(\w+)\s*=/g, 'let $1 =');
  output = output.replaceAll(/\b(\d+)\.f\b/g, '$1');
  output = output.replaceAll(/(\d)f\b/g, '$1');
  output = output.replaceAll(/\b(\d[\d_]*)L\b/g, (_match, digits: string) =>
    digits.replaceAll('_', '')
  );
  output = output.replaceAll('.length()', '.length');
  return output;
}

function translateInstanceMethod(source: string, name: string): string {
  const method = extractMethod(source, name);
  const header = /^[^(]*\b(\w+)\s*\(([^)]*)\)\s*\{/.exec(method);
  if (!header) throw new Error(`Unsupported Java method header: ${name}`);
  const rawParams = header[2] ?? '';
  const params = rawParams
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  return `function ${header[1]}(${params}) ${translateJava(body)}`;
}

function extractKotlinFunction(source: string, name: string): string {
  const pattern = new RegExp(`\\bfun\\s+${name}\\s*\\(`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing Kotlin function: ${name}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function extractKotlinDoubleConstant(source: string, name: string): number {
  const pattern = new RegExp(`const\\s+val\\s+${name}\\s*=\\s*([\\d_.]+)\\s*`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing Kotlin constant: ${name}`);
  return Number((match[1] ?? '').replaceAll('_', ''));
}

function translateKotlinFontMethod(source: string, name: string): string {
  const method = extractKotlinFunction(source, name);
  const header = /^fun\s+(\w+)\s*\(([^)]*)\)\s*\{/.exec(method);
  if (!header) throw new Error(`Unsupported Kotlin function header: ${name}`);
  const params = (header[2] ?? '')
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(':')[0]?.trim())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  let js = body;
  js = js.replaceAll(/\bval\s+(\w+)\s*=/g, 'let $1 =');
  js = js.replaceAll(
    /fontFamily\?\.takeIf\s*\{\s*it\.isNotEmpty\(\)\s*\}/g,
    '(fontFamily !== null && fontFamily.length > 0 ? fontFamily : null)'
  );
  js = js.replaceAll(/\b([A-Z][A-Z0-9_]*)\.toInt\(\)/g, '__TRUNC_$1__');
  js = js.replaceAll(/\b([\w.]+)\.toDouble\(\)/g, '$1');
  js = js.replaceAll(/\(([^()]*)\)\.roundToInt\(\)/g, 'Math.round($1)');
  js = js.replaceAll(/\(([^()]*\([^()]*\)[^()]*)\)\.roundToInt\(\)/g, 'Math.round($1)');
  js = js.replaceAll(/\b([\w.]+)\.roundToInt\(\)/g, 'Math.round($1)');
  js = js.replaceAll(
    /\(([^()]+)\)\.coerceIn\(([^,]+),\s*([^)]+)\)/g,
    'Math.min(Math.max($1, $2), $3)'
  );
  js = js.replaceAll(
    /\b([\w.]+)\.coerceIn\(([^,]+),\s*([^)]+)\)/g,
    'Math.min(Math.max($1, $2), $3)'
  );
  js = js.replaceAll(/__TRUNC_([A-Z0-9_]+)__/g, 'Math.trunc($1)');
  js = js.replaceAll(/\b([\w.]+)\.toInt\(\)/g, 'Math.trunc($1)');
  js = js.replace(
    /TerminalViewEvents\.emit\(this,\s*"onFontSizeChange",\s*Bundle\(\)\.apply\s*\{\s*putInt\("fontSize",\s*(\w+)\)\s*\}\)/,
    'events.push({ name: "onFontSizeChange", fontSize: $1 })'
  );
  js = js
    .replaceAll(/\bappliedFontFamily\b/g, 'state.appliedFontFamily')
    .replaceAll(/\bfontSizePx\b/g, 'state.fontSizePx')
    .replaceAll(/\bscaleAccumulator\b/g, 'state.scaleAccumulator')
    .replaceAll(/\b1f\b/g, '1');
  return `function ${header[1]}(${params}) ${js}`;
}

function widthForText(text: string): number {
  return 7.5 + (text.codePointAt(0) ?? 0) * 0.01;
}

type PaintCall = { text: string; fakeBoldText: boolean; textSkewX: number };
type FakePaint = {
  calls: PaintCall[];
  setFakeBoldText(value: boolean): void;
  setTextSkewX(value: number): void;
  measureText(line: number[], charIndex: number, charCount: number): number;
};

function createPaint(): FakePaint {
  let fakeBoldText = true;
  let textSkewX = -0.35;
  const calls: PaintCall[] = [];
  return {
    calls,
    setFakeBoldText: value => {
      fakeBoldText = value;
    },
    setTextSkewX: value => {
      textSkewX = value;
    },
    measureText: (line: number[], charIndex: number, charCount: number) => {
      const text = String.fromCharCode(...line.slice(charIndex, charIndex + charCount));
      calls.push({ text, fakeBoldText, textSkewX });
      return widthForText(text);
    },
  };
}

type WidthCacheMethods = {
  measureCodePointWidth(
    line: number[],
    charIndex: number,
    charsForCodePoint: number,
    codePoint: number,
    nowNanos: number
  ): number;
  isGlyphWidthCacheFresh(timestampNanos: number, nowNanos: number): boolean;
  clearGlyphWidthCache(): void;
};

type WidthCacheHarness = {
  paint: FakePaint;
  keys: number[];
  values: number[];
  timestamps: number[];
  prevLinks: number[];
  nextLinks: number[];
  state: { size: number; head: number; tail: number };
  asciiMeasures: number[];
  clock: { nowNanos: number };
  measure(codePoint: number): number;
  clear(): void;
  isFresh(timestampNanos: number, nowNanos: number): boolean;
};

function createWidthCacheHarness(): WidthCacheHarness {
  const paint = createPaint();
  const maxSize = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_MAX_SIZE');
  const ttlNanos = extractLongConstant(rendererSource, 'GLYPH_WIDTH_CACHE_TTL_NANOS');
  const tableSize = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_TABLE_SIZE');
  const tableMask = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_TABLE_MASK');
  const keys = Array.from({ length: tableSize }, () => 0);
  const values = Array.from({ length: tableSize }, () => 0);
  const timestamps = Array.from({ length: tableSize }, () => 0);
  const prevLinks = Array.from({ length: tableSize }, () => -1);
  const nextLinks = Array.from({ length: tableSize }, () => -1);
  const state = { size: 0, head: -1, tail: -1 };
  const asciiMeasures = Array.from({ length: 127 }, (_value, index) => 4 + index / 100);
  const clock = { nowNanos: 1_000_000_000 };
  const program = [
    translateInstanceMethod(rendererSource, 'measureCodePointWidth'),
    translateInstanceMethod(rendererSource, 'findGlyphWidthSlot'),
    translateInstanceMethod(rendererSource, 'glyphWidthCacheIndex'),
    translateInstanceMethod(rendererSource, 'isGlyphWidthCacheFresh'),
    translateInstanceMethod(rendererSource, 'putGlyphWidth'),
    translateInstanceMethod(rendererSource, 'touchGlyphWidthSlot'),
    translateInstanceMethod(rendererSource, 'evictLeastRecentlyUsedGlyphWidth'),
    translateInstanceMethod(rendererSource, 'removeGlyphWidthSlot'),
    translateInstanceMethod(rendererSource, 'clearGlyphWidthCache'),
  ]
    .join('\n')
    .replaceAll(/\bmGlyphWidthCacheSize\b/g, 'state.size')
    .replaceAll(/\bmGlyphWidthCacheHead\b/g, 'state.head')
    .replaceAll(/\bmGlyphWidthCacheTail\b/g, 'state.tail');
  const source = [
    `'use strict';`,
    program,
    `return { measureCodePointWidth, isGlyphWidthCacheFresh, clearGlyphWidthCache };`,
  ].join('\n');
  const factory = new Function(
    'mTextPaint',
    'asciiMeasures',
    'mGlyphWidthCacheKeys',
    'mGlyphWidthCacheValues',
    'mGlyphWidthCacheTimestamps',
    'mGlyphWidthCachePrev',
    'mGlyphWidthCacheNext',
    'GLYPH_WIDTH_CACHE_MAX_SIZE',
    'GLYPH_WIDTH_CACHE_TTL_NANOS',
    'GLYPH_WIDTH_CACHE_TABLE_SIZE',
    'GLYPH_WIDTH_CACHE_TABLE_MASK',
    'state',
    source
  ) as (
    paintArg: FakePaint,
    asciiArg: number[],
    keysArg: number[],
    valuesArg: number[],
    timestampsArg: number[],
    prevArg: number[],
    nextArg: number[],
    maxArg: number,
    ttlArg: number,
    tableSizeArg: number,
    tableMaskArg: number,
    stateArg: { size: number; head: number; tail: number }
  ) => WidthCacheMethods;
  const methods = factory(
    paint,
    asciiMeasures,
    keys,
    values,
    timestamps,
    prevLinks,
    nextLinks,
    maxSize,
    ttlNanos,
    tableSize,
    tableMask,
    state
  );
  const measure = (codePoint: number): number => {
    const text = String.fromCodePoint(codePoint);
    const line = Array.from({ length: text.length }, (_value, index) => text.charCodeAt(index));
    return methods.measureCodePointWidth(line, 0, line.length, codePoint, clock.nowNanos);
  };
  return {
    paint,
    keys,
    values,
    timestamps,
    prevLinks,
    nextLinks,
    state,
    asciiMeasures,
    clock,
    measure,
    clear: () => {
      methods.clearGlyphWidthCache();
    },
    isFresh: (timestampNanos, nowNanos) => methods.isGlyphWidthCacheFresh(timestampNanos, nowNanos),
  };
}

type FakeRenderer = {
  mTextSize: number;
  mTypeface: string;
  clearGlyphWidthCache(): void;
};

type ViewRunner = {
  setTextSize(textSize: number): void;
  setTypeface(typeface: string): void;
};

function createFakeRenderer(
  events: string[],
  cleared: { count: number },
  mTextSize: number,
  mTypeface: string
): FakeRenderer {
  return {
    mTextSize,
    mTypeface,
    clearGlyphWidthCache: () => {
      cleared.count++;
      events.push('clear');
    },
  };
}

type TerminalFontHarness = {
  terminal: {
    calls: string[];
    clears: number;
    reconstructs: number;
    setTextSize(textSize: number): void;
    setTypeface(typeface: string): void;
  };
  events: { name: string; fontSize?: number }[];
  state: { fontSizePx: number; appliedFontFamily: string | null; scaleAccumulator: number };
  applyFontFamily(fontFamily: string | null): void;
  applyFontSize(fontSizeDp: number): void;
  changeFontSize(deltaDp: number): void;
};

function createTerminalFontHarness(density = 2): TerminalFontHarness {
  const minFontSizeDp = extractKotlinDoubleConstant(terminalViewSource, 'MIN_FONT_SIZE_DP');
  const maxFontSizeDp = extractKotlinDoubleConstant(terminalViewSource, 'MAX_FONT_SIZE_DP');
  const defaultFontSizeDp = extractKotlinDoubleConstant(terminalViewSource, 'DEFAULT_FONT_SIZE_DP');
  const dpSize = (dp: number): number => Math.round(dp * density);
  const events: TerminalFontHarness['events'] = [];
  const state: TerminalFontHarness['state'] = {
    fontSizePx: dpSize(defaultFontSizeDp),
    appliedFontFamily: null,
    scaleAccumulator: 1,
  };
  const terminal: TerminalFontHarness['terminal'] = {
    calls: [],
    clears: 0,
    reconstructs: 0,
    setTextSize(textSize: number) {
      this.calls.push(`setTextSize:${textSize}`);
      this.clears++;
      this.reconstructs++;
    },
    setTypeface(typeface: string) {
      this.calls.push(`setTypeface:${typeface}`);
      this.clears++;
      this.reconstructs++;
    },
  };
  const program = [
    translateKotlinFontMethod(terminalViewSource, 'applyFontFamily'),
    translateKotlinFontMethod(terminalViewSource, 'applyFontSize'),
    translateKotlinFontMethod(terminalViewSource, 'changeFontSize'),
  ].join('\n');
  const factory = new Function(
    'state',
    'terminal',
    'resolveTypeface',
    'dpSize',
    'density',
    'events',
    'MIN_FONT_SIZE_DP',
    'MAX_FONT_SIZE_DP',
    `'use strict';\n${program}\nreturn { applyFontFamily, applyFontSize, changeFontSize };`
  ) as (
    stateArg: TerminalFontHarness['state'],
    terminalArg: TerminalFontHarness['terminal'],
    resolveTypefaceArg: (fontFamily: string | null) => string,
    dpSizeArg: (dp: number) => number,
    densityArg: () => number,
    eventsArg: TerminalFontHarness['events'],
    minArg: number,
    maxArg: number
  ) => Pick<TerminalFontHarness, 'applyFontFamily' | 'applyFontSize' | 'changeFontSize'>;
  const methods = factory(
    state,
    terminal,
    fontFamily => (fontFamily === null || fontFamily === '' ? 'monospace' : fontFamily),
    dpSize,
    () => density,
    events,
    minFontSizeDp,
    maxFontSizeDp
  );
  return { terminal, events, state, ...methods };
}

function createViewRunner(
  state: { mRenderer: FakeRenderer | null },
  events: string[],
  cleared: { count: number }
): ViewRunner {
  const TerminalRenderer = class implements FakeRenderer {
    mTextSize: number;
    mTypeface: string;
    constructor(textSize: number, typeface: string) {
      events.push('construct');
      this.mTextSize = textSize;
      this.mTypeface = typeface;
    }
    clearGlyphWidthCache(): void {
      cleared.count++;
      events.push('clear');
    }
  };
  const methods = [
    translateInstanceMethod(viewSource, 'setTextSize').replaceAll(
      /\bmRenderer\b/g,
      'state.mRenderer'
    ),
    translateInstanceMethod(viewSource, 'setTypeface').replaceAll(
      /\bmRenderer\b/g,
      'state.mRenderer'
    ),
  ].join('\n');
  const factory = new Function(
    'state',
    'TerminalRenderer',
    'Typeface',
    'updateSize',
    'invalidate',
    `'use strict';\n${methods}\nreturn { setTextSize, setTypeface: setTypeface };`
  ) as (
    stateArg: { mRenderer: FakeRenderer | null },
    rendererCtor: new (textSize: number, typeface: string) => FakeRenderer,
    typeface: { MONOSPACE: string },
    updateSize: () => void,
    invalidate: () => void
  ) => ViewRunner;
  return factory(
    state,
    TerminalRenderer,
    { MONOSPACE: 'monospace' },
    () => {
      events.push('updateSize');
    },
    () => {
      events.push('invalidate');
    }
  );
}

type RenderPaint = {
  color: number;
  fakeBoldText: boolean;
  skewX: number;
  underlineText: boolean;
  strikeThruText: boolean;
  setColor(value: number): void;
  setFakeBoldText(value: boolean): void;
  setUnderlineText(value: boolean): void;
  setTextSkewX(value: number): void;
  setStrikeThruText(value: boolean): void;
};

type RenderRect = { left: number; right: number; color: number };
type RenderTextCall = { text: string; x: number; color: number; fakeBold: boolean };

type RenderCanvas = {
  rects: RenderRect[];
  texts: RenderTextCall[];
  calls: string[];
  drawColor(color: number, mode: string): void;
  save(): void;
  scale(x: number, y: number): void;
  drawRect(left: number, top: number, right: number, bottom: number, paint: RenderPaint): void;
  drawText(
    text: number[],
    start: number,
    length: number,
    x: number,
    y: number,
    paint: RenderPaint
  ): void;
  restore(): void;
};

type RenderRowCalls = {
  hasNonOne: number;
  findStart: number;
  cellWidth: number;
  getStyle: number;
};

type RenderRow = {
  mText: number[];
  calls: RenderRowCalls;
  getSpaceUsed(): number;
  getStyle(column: number): number;
  hasNonOneWidthOrSurrogateChars(): boolean;
  findStartOfColumn(column: number): number;
  getCellWidth(column: number): number;
};

type RenderHarnessOptions = {
  rows: RenderRow[];
  columns: number;
  cursorCol?: number;
  cursorRow?: number;
  cursorVisible?: boolean;
  cursorStyle?: number;
  reverseVideo?: boolean;
  selectionY1?: number;
  selectionY2?: number;
  selectionX1?: number;
  selectionX2?: number;
  selectionColor?: number;
};

function createRenderPaint(): RenderPaint {
  return {
    color: 0,
    fakeBoldText: false,
    skewX: 0,
    underlineText: false,
    strikeThruText: false,
    setColor(value) {
      this.color = value;
    },
    setFakeBoldText(value) {
      this.fakeBoldText = value;
    },
    setUnderlineText(value) {
      this.underlineText = value;
    },
    setTextSkewX(value) {
      this.skewX = value;
    },
    setStrikeThruText(value) {
      this.strikeThruText = value;
    },
  };
}

function createRenderCanvas(): RenderCanvas {
  const rects: RenderRect[] = [];
  const texts: RenderTextCall[] = [];
  const calls: string[] = [];
  return {
    rects,
    texts,
    calls,
    drawColor(color, mode) {
      calls.push(`drawColor:${color}:${mode}`);
    },
    save() {
      calls.push('save');
    },
    scale(x, y) {
      calls.push(`scale:${x}:${y}`);
    },
    drawRect(left, _top, right, _bottom, paint) {
      rects.push({ left, right, color: paint.color });
    },
    drawText(text, start, length, x, _y, paint) {
      texts.push({
        text: String.fromCharCode(...text.slice(start, start + length)),
        x,
        color: paint.color,
        fakeBold: paint.fakeBoldText,
      });
    },
    restore() {
      calls.push('restore');
    },
  };
}

function createRenderRow(
  text: number[],
  styles: number[],
  options: {
    columns: number;
    spaceUsed?: number;
    cellWidth?: number[];
    columnStart?: number[];
  }
): RenderRow {
  const calls: RenderRowCalls = { hasNonOne: 0, findStart: 0, cellWidth: 0, getStyle: 0 };
  const hasMetadata = options.cellWidth !== undefined;
  const cellWidth = options.cellWidth;
  const columnStart = options.columnStart;
  const spaceUsed = options.spaceUsed ?? text.length;
  return {
    mText: text,
    calls,
    getSpaceUsed() {
      return spaceUsed;
    },
    getStyle(column) {
      calls.getStyle++;
      return styles[column] ?? 0;
    },
    hasNonOneWidthOrSurrogateChars() {
      calls.hasNonOne++;
      return hasMetadata;
    },
    findStartOfColumn(column) {
      calls.findStart++;
      if (column === options.columns) return spaceUsed;
      if (!columnStart) return column;
      return columnStart[column] ?? spaceUsed;
    },
    getCellWidth(column) {
      calls.cellWidth++;
      return cellWidth?.[column] ?? 1;
    },
  };
}

function createRenderHarness(options: RenderHarnessOptions) {
  const canvas = createRenderCanvas();
  const paint = createRenderPaint();
  const mFontWidth = 10;
  const mFontLineSpacing = 14;
  const mFontAscent = -11;
  const wcWidthCalls = { count: 0 };
  const characterCalls = { highSurrogate: 0, toCodePoint: 0 };
  const WcWidth = {
    width(): number {
      wcWidthCalls.count++;
      return 1;
    },
  };
  const Character = {
    isHighSurrogate(value: number): boolean {
      characterCalls.highSurrogate++;
      return value >= 0xd800 && value <= 0xdbff;
    },
    toCodePoint(high: number, low: number): number {
      characterCalls.toCodePoint++;
      return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
    },
  };
  const TextStyle = {
    CHARACTER_ATTRIBUTE_BOLD: 1,
    CHARACTER_ATTRIBUTE_ITALIC: 2,
    CHARACTER_ATTRIBUTE_UNDERLINE: 4,
    CHARACTER_ATTRIBUTE_BLINK: 8,
    CHARACTER_ATTRIBUTE_INVERSE: 16,
    CHARACTER_ATTRIBUTE_INVISIBLE: 32,
    CHARACTER_ATTRIBUTE_STRIKETHROUGH: 64,
    CHARACTER_ATTRIBUTE_DIM: 256,
    COLOR_INDEX_FOREGROUND: 256,
    COLOR_INDEX_BACKGROUND: 257,
    COLOR_INDEX_CURSOR: 258,
    decodeForeColor: (style: number) => style & 0xff,
    decodeBackColor: (style: number) => (style >> 8) & 0xff,
    decodeEffect: () => 0,
  };
  const TerminalEmulator = {
    TERMINAL_CURSOR_STYLE_BLOCK: 0,
    TERMINAL_CURSOR_STYLE_UNDERLINE: 1,
    TERMINAL_CURSOR_STYLE_BAR: 2,
  };
  const palette = Array.from({ length: 259 }, (_value, index) => 0xff000000 + index);
  const rows = options.rows;
  const screen = {
    externalToInternalRow: (row: number) => row,
    allocateFullLineIfNecessary: (row: number) => {
      const line = rows[row];
      if (!line) throw new Error(`Missing row ${row}`);
      return line;
    },
  };
  const emulator = {
    mRows: rows.length,
    mColumns: options.columns,
    isReverseVideo: () => options.reverseVideo ?? false,
    getCursorCol: () => options.cursorCol ?? -1,
    getCursorRow: () => options.cursorRow ?? -1,
    shouldCursorBeVisible: () => options.cursorVisible ?? false,
    getScreen: () => screen,
    mColors: { mCurrentColors: palette },
    getCursorStyle: () => options.cursorStyle ?? TerminalEmulator.TERMINAL_CURSOR_STYLE_BLOCK,
  };
  const measureCodePointWidth = (
    _line: number[],
    _charIndex: number,
    _charsForCodePoint: number,
    codePoint: number
  ): number => (codePoint === 0x4e00 || codePoint === 0x1f600 ? 2 : 1) * mFontWidth;

  const renderMethod = translateInstanceMethod(rendererSource, 'render');
  const drawMethod = translateInstanceMethod(rendererSource, 'drawTextRun');
  const factory = new Function(
    'mFontWidth',
    'mFontLineSpacing',
    'mFontAscent',
    'mFontLineSpacingAndAscent',
    'mTextPaint',
    'TextStyle',
    'TerminalEmulator',
    'PorterDuff',
    'System',
    'Character',
    'WcWidth',
    'measureCodePointWidth',
    `'use strict';\n${renderMethod}\n${drawMethod}\nreturn { render };`
  ) as (
    fontWidth: number,
    fontLineSpacing: number,
    fontAscent: number,
    fontLineSpacingAndAscent: number,
    textPaint: RenderPaint,
    textStyle: typeof TextStyle,
    terminalEmulator: typeof TerminalEmulator,
    porterDuff: { Mode: { SRC: string } },
    system: { nanoTime(): number },
    character: typeof Character,
    wcWidth: typeof WcWidth,
    widthMeasure: typeof measureCodePointWidth
  ) => { render: (...args: unknown[]) => void };
  const { render } = factory(
    mFontWidth,
    mFontLineSpacing,
    mFontAscent,
    mFontLineSpacing + mFontAscent,
    paint,
    TextStyle,
    TerminalEmulator,
    { Mode: { SRC: 'SRC' } },
    { nanoTime: () => 1_000_000_000 },
    Character,
    WcWidth,
    measureCodePointWidth
  );
  return {
    canvas,
    emulator,
    wcWidthCalls,
    characterCalls,
    WcWidth,
    render: () => {
      render(
        emulator,
        canvas,
        0,
        options.selectionY1 ?? -1,
        options.selectionY2 ?? -1,
        options.selectionX1 ?? -1,
        options.selectionX2 ?? -1,
        options.selectionColor ?? 0
      );
    },
  };
}

describe('Android TerminalRenderer glyph width cache', () => {
  it('resolves ASCII code points from asciiMeasures without measuring or caching', () => {
    const harness = createWidthCacheHarness();
    expect(harness.measure('A'.codePointAt(0) ?? 0)).toBe(harness.asciiMeasures[65]);
    expect(harness.measure(127 - 1)).toBe(harness.asciiMeasures[126]);
    expect(harness.paint.calls).toHaveLength(0);
    expect(harness.state.size).toBe(0);
  });

  it('measures BMP and surrogate-pair widths once with clean base font metrics', () => {
    const harness = createWidthCacheHarness();
    const bmp = 'é'.codePointAt(0) ?? 0;
    const supplementary = '😀'.codePointAt(0) ?? 0;
    const firstBmp = harness.measure(bmp);
    const firstSupplementary = harness.measure(supplementary);
    for (let i = 0; i < 4; i++) {
      expect(harness.measure(bmp)).toBe(firstBmp);
      expect(harness.measure(supplementary)).toBe(firstSupplementary);
    }
    expect(firstBmp).toBe(widthForText('é'));
    expect(firstSupplementary).toBe(widthForText('😀'));
    expect(harness.paint.calls).toHaveLength(2);
    expect(harness.paint.calls.map(call => call.text)).toEqual(['é', '😀']);
    expect(harness.paint.calls.every(call => !call.fakeBoldText && call.textSkewX === 0)).toBe(
      true
    );
    expect(harness.state.size).toBe(2);
  });

  it('bounds cached widths with LRU eviction', () => {
    const harness = createWidthCacheHarness();
    const maxSize = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_MAX_SIZE');
    const first = 0x100;
    for (let i = 0; i < maxSize; i++) harness.measure(first + i);
    expect(harness.paint.calls).toHaveLength(maxSize);
    harness.measure(first);
    harness.measure(first + maxSize);
    expect(harness.paint.calls).toHaveLength(maxSize + 1);
    expect(harness.state.size).toBe(maxSize);
    for (let i = 0; i < maxSize; i++) {
      if (i === 1) continue;
      expect(harness.measure(first + i)).toBe(widthForText(String.fromCodePoint(first + i)));
    }
    expect(harness.paint.calls).toHaveLength(maxSize + 1);
    harness.measure(first);
    expect(harness.paint.calls).toHaveLength(maxSize + 1);
    harness.measure(first + 1);
    expect(harness.paint.calls).toHaveLength(maxSize + 2);
    expect(harness.state.size).toBe(maxSize);
  });

  it('evicts the least recently used entry without scanning the table', () => {
    const evictMethod = extractMethod(rendererSource, 'evictLeastRecentlyUsedGlyphWidth');
    expect(evictMethod).not.toMatch(/\b(?:for|while)\s*\(/);
    expect(evictMethod).toContain('removeGlyphWidthSlot(mGlyphWidthCacheTail)');

    const harness = createWidthCacheHarness();
    const maxSize = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_MAX_SIZE');
    const first = 0x100;
    for (let i = 0; i < maxSize; i++) harness.measure(first + i);
    // Touch the two oldest entries so the third oldest becomes the eviction victim.
    harness.measure(first);
    harness.measure(first + 1);
    harness.measure(first + maxSize);
    expect(harness.paint.calls).toHaveLength(maxSize + 1);
    const measuredBefore = harness.paint.calls.length;
    harness.measure(first);
    harness.measure(first + 1);
    harness.measure(first + maxSize);
    expect(harness.paint.calls).toHaveLength(measuredBefore);
    harness.measure(first + 2);
    expect(harness.paint.calls).toHaveLength(measuredBefore + 1);
    expect(harness.state.size).toBe(maxSize);
  });

  it('keeps LRU links consistent after backward-shift deletion', () => {
    const harness = createWidthCacheHarness();
    const maxSize = extractIntConstant(rendererSource, 'GLYPH_WIDTH_CACHE_MAX_SIZE');
    const first = 0x100;
    for (let i = 0; i < maxSize; i++) harness.measure(first + i);
    const linkedSlots: number[] = [];
    let slot = harness.state.head;
    while (slot !== -1) {
      linkedSlots.push(slot);
      slot = harness.nextLinks[slot] ?? -1;
    }
    expect(linkedSlots).toHaveLength(maxSize);
    expect(new Set(linkedSlots).size).toBe(maxSize);
    expect(harness.state.tail).toBe(linkedSlots.at(-1));

    // Repeatedly fill and evict to exercise backwards-shift moves under LRU updates.
    for (let i = 0; i < maxSize * 3; i++) {
      harness.measure(first + maxSize + i);
    }
    expect(harness.state.size).toBe(maxSize);
    const afterSlots: number[] = [];
    slot = harness.state.head;
    while (slot !== -1) {
      afterSlots.push(slot);
      slot = harness.nextLinks[slot] ?? -1;
    }
    expect(afterSlots).toHaveLength(maxSize);
    expect(new Set(afterSlots).size).toBe(maxSize);
    expect(harness.state.tail).toBe(afterSlots.at(-1));

    const callsBefore = harness.paint.calls.length;
    for (let i = 0; i < 32; i++) {
      const codePoint = first + maxSize * 4 + i;
      const width = harness.measure(codePoint);
      expect(width).toBe(widthForText(String.fromCodePoint(codePoint)));
      expect(harness.measure(codePoint)).toBe(width);
    }
    expect(harness.paint.calls).toHaveLength(callsBefore + 32);
  });

  it('re-measures entries after the cache TTL and rejects timestamps in the future', () => {
    const harness = createWidthCacheHarness();
    const ttlNanos = extractLongConstant(rendererSource, 'GLYPH_WIDTH_CACHE_TTL_NANOS');
    const codePoint = 0x2500;
    const width = harness.measure(codePoint);
    expect(harness.paint.calls).toHaveLength(1);
    harness.clock.nowNanos += ttlNanos - 1;
    expect(harness.measure(codePoint)).toBe(width);
    expect(harness.paint.calls).toHaveLength(1);
    harness.clock.nowNanos += 1;
    expect(harness.measure(codePoint)).toBe(width);
    expect(harness.paint.calls).toHaveLength(2);
    harness.clock.nowNanos += ttlNanos - 1;
    expect(harness.measure(codePoint)).toBe(width);
    expect(harness.paint.calls).toHaveLength(2);
    expect(harness.isFresh(1_000, 999)).toBe(false);
  });

  it('clears cached widths on explicit invalidation', () => {
    const harness = createWidthCacheHarness();
    const codePoint = 0x2500;
    harness.measure(codePoint);
    harness.clear();
    expect(harness.state.size).toBe(0);
    expect(harness.state.head).toBe(-1);
    expect(harness.state.tail).toBe(-1);
    expect(harness.keys.every(key => key === 0)).toBe(true);
    harness.measure(codePoint);
    expect(harness.paint.calls).toHaveLength(2);
  });

  it('reads the clock once per render pass and passes it to width lookups', () => {
    const render = extractMethod(rendererSource, 'render');
    expect(render.match(/System\.nanoTime\(\)/g)).toHaveLength(1);
    expect(render).toContain('final long nowNanos = System.nanoTime();');
    expect(render).toContain(
      'measureCodePointWidth(line, currentCharIndex, charsForCodePoint, codePoint, nowNanos)'
    );
    expect(rendererSource).not.toContain('LinkedHashMap');
  });

  it('clears the previous renderer cache before recreating it for font changes', () => {
    const sizeEvents: string[] = [];
    const sizeCleared = { count: 0 };
    const sizeState = {
      mRenderer: createFakeRenderer(sizeEvents, sizeCleared, 12, 'old') as FakeRenderer | null,
    };
    const runner = createViewRunner(sizeState, sizeEvents, sizeCleared);
    runner.setTextSize(18);
    expect(sizeCleared.count).toBe(1);
    expect(sizeEvents).toEqual(['clear', 'construct', 'updateSize']);
    expect(sizeState.mRenderer?.mTextSize).toBe(18);
    expect(sizeState.mRenderer?.mTypeface).toBe('old');

    const typefaceEvents: string[] = [];
    const typefaceCleared = { count: 0 };
    const typefaceState = {
      mRenderer: createFakeRenderer(
        typefaceEvents,
        typefaceCleared,
        18,
        'old'
      ) as FakeRenderer | null,
    };
    const runnerForTypeface = createViewRunner(typefaceState, typefaceEvents, typefaceCleared);
    runnerForTypeface.setTypeface('new-typeface');
    expect(typefaceCleared.count).toBe(1);
    expect(typefaceEvents).toEqual(['clear', 'construct', 'updateSize', 'invalidate']);
    expect(typefaceState.mRenderer?.mTextSize).toBe(18);
    expect(typefaceState.mRenderer?.mTypeface).toBe('new-typeface');
  });
});

describe('Android TerminalRenderer row metadata rendering', () => {
  it('paints the palette default background on normal frames and foreground on reverse video', () => {
    const row = createRenderRow(
      Array.from('ab', ch => ch.charCodeAt(0)),
      [1, 1],
      {
        columns: 2,
      }
    );
    const normal = createRenderHarness({ rows: [row], columns: 2 });
    normal.render();
    expect(normal.canvas.calls[0]).toBe(`drawColor:${0xff000000 + 257}:SRC`);

    const reversed = createRenderHarness({ rows: [row], columns: 2, reverseVideo: true });
    reversed.render();
    expect(reversed.canvas.calls[0]).toBe(`drawColor:${0xff000000 + 256}:SRC`);
  });

  it('renders width-1 rows from row text without WcWidth, surrogate, or metadata work', () => {
    const row = createRenderRow(
      Array.from('abcd', ch => ch.charCodeAt(0)),
      [1, 1, 1, 1],
      { columns: 4 }
    );
    const harness = createRenderHarness({ rows: [row], columns: 4 });

    harness.render();

    expect(harness.canvas.texts).toHaveLength(1);
    expect(harness.canvas.texts[0]).toMatchObject({ text: 'abcd', x: 0 });
    expect(harness.wcWidthCalls.count).toBe(0);
    expect(harness.characterCalls.highSurrogate).toBe(0);
    expect(row.calls.hasNonOne).toBe(1);
    expect(row.calls.findStart).toBe(0);
    expect(row.calls.cellWidth).toBe(0);
    const render = extractMethod(rendererSource, 'render');
    expect(render).not.toContain('WcWidth.width');
    expect(render).not.toContain('new ');
  });

  it('renders wide, surrogate, and combining cells from cached row metadata and preserves spans', () => {
    const row = createRenderRow([0x41, 0x4e00, 0xd83d, 0xde00, 0x42, 0x0301], [1, 1, 1, 1, 1, 1], {
      columns: 6,
      spaceUsed: 6,
      cellWidth: [1, 2, 0, 2, 0, 1],
      columnStart: [0, 1, 1, 2, 2, 4],
    });
    const harness = createRenderHarness({
      rows: [row],
      columns: 6,
      selectionY1: 0,
      selectionY2: 0,
      selectionX1: 1,
      selectionX2: 4,
      selectionColor: 0x123456,
    });

    harness.render();

    expect(harness.canvas.texts.map(call => call.text)).toEqual([
      'A',
      '\u4E00\u{1F600}',
      'B\u0301',
    ]);
    expect(harness.canvas.rects).toContainEqual({ left: 10, right: 50, color: 0x123456 });
    expect(harness.wcWidthCalls.count).toBe(0);
    expect(harness.characterCalls.toCodePoint).toBe(1);
    expect(row.calls.hasNonOne).toBe(1);
    expect(row.calls.cellWidth).toBe(4);
    expect(row.calls.findStart).toBe(8);
  });

  it('places the cursor on both columns of a wide cell from cached widths', () => {
    const row = createRenderRow([0x41, 0x4e00, 0x42], [1, 1, 1, 1], {
      columns: 4,
      spaceUsed: 3,
      cellWidth: [1, 2, 0, 1],
      columnStart: [0, 1, 1, 2],
    });
    const harness = createRenderHarness({
      rows: [row],
      columns: 4,
      cursorCol: 2,
      cursorRow: 0,
      cursorVisible: true,
      cursorStyle: 0,
    });

    harness.render();

    expect(harness.canvas.texts.map(call => call.text)).toEqual(['A', '\u4E00', 'B']);
    expect(harness.canvas.rects).toContainEqual({
      left: 10,
      right: 30,
      color: 0xff000000 + 258,
    });
    expect(harness.wcWidthCalls.count).toBe(0);
  });
});

describe('Android terminal font prop updates', () => {
  it('skips native setter work for repeated identical font size props', () => {
    const harness = createTerminalFontHarness();
    for (let i = 0; i < 100; i++) harness.applyFontSize(13);
    expect(harness.terminal.calls).toEqual([]);
    expect(harness.terminal.reconstructs).toBe(0);
    expect(harness.terminal.clears).toBe(0);
    expect(harness.state.fontSizePx).toBe(26);

    harness.applyFontSize(13.1);
    expect(harness.terminal.calls).toEqual([]);

    harness.applyFontSize(18);
    expect(harness.terminal.calls).toEqual(['setTextSize:36']);
    expect(harness.terminal.reconstructs).toBe(1);
    expect(harness.terminal.clears).toBe(1);

    harness.applyFontSize(18);
    harness.applyFontSize(36);
    harness.applyFontSize(100);
    expect(harness.terminal.calls).toEqual(['setTextSize:36', 'setTextSize:72']);
    expect(harness.state.fontSizePx).toBe(72);

    harness.applyFontSize(0);
    expect(harness.terminal.calls).toEqual(['setTextSize:36', 'setTextSize:72', 'setTextSize:14']);
    expect(harness.state.fontSizePx).toBe(14);
  });

  it('skips native setter work for repeated and default-normalized font family props', () => {
    const harness = createTerminalFontHarness();
    harness.applyFontFamily(null);
    harness.applyFontFamily('');
    expect(harness.terminal.calls).toEqual([]);
    expect(harness.terminal.reconstructs).toBe(0);
    expect(harness.terminal.clears).toBe(0);

    harness.applyFontFamily('FiraCode');
    expect(harness.terminal.calls).toEqual(['setTypeface:FiraCode']);
    expect(harness.terminal.reconstructs).toBe(1);
    expect(harness.terminal.clears).toBe(1);

    for (let i = 0; i < 100; i++) harness.applyFontFamily('FiraCode');
    expect(harness.terminal.calls).toEqual(['setTypeface:FiraCode']);

    harness.applyFontFamily(null);
    expect(harness.terminal.calls).toEqual(['setTypeface:FiraCode', 'setTypeface:monospace']);
    harness.applyFontFamily('');
    expect(harness.terminal.calls).toEqual(['setTypeface:FiraCode', 'setTypeface:monospace']);

    harness.applyFontFamily('JetBrainsMono');
    expect(harness.terminal.calls).toEqual([
      'setTypeface:FiraCode',
      'setTypeface:monospace',
      'setTypeface:JetBrainsMono',
    ]);
    expect(harness.terminal.reconstructs).toBe(3);
    expect(harness.terminal.clears).toBe(3);
  });

  it('emits pinch zoom font changes only for real size changes', () => {
    const harness = createTerminalFontHarness();
    harness.changeFontSize(1);
    expect(harness.terminal.calls).toEqual(['setTextSize:28']);
    expect(harness.events).toEqual([{ name: 'onFontSizeChange', fontSize: 14 }]);
    expect(harness.state.fontSizePx).toBe(28);
    expect(harness.state.scaleAccumulator).toBe(1);

    harness.changeFontSize(0);
    expect(harness.terminal.calls).toEqual(['setTextSize:28']);
    expect(harness.events).toHaveLength(1);

    harness.changeFontSize(30);
    expect(harness.terminal.calls).toEqual(['setTextSize:28', 'setTextSize:72']);
    expect(harness.events).toEqual([
      { name: 'onFontSizeChange', fontSize: 14 },
      { name: 'onFontSizeChange', fontSize: 36 },
    ]);
    expect(harness.state.fontSizePx).toBe(72);

    harness.changeFontSize(1);
    expect(harness.terminal.calls).toEqual(['setTextSize:28', 'setTextSize:72']);
    expect(harness.events).toHaveLength(2);

    harness.changeFontSize(-1);
    expect(harness.terminal.calls).toEqual(['setTextSize:28', 'setTextSize:72', 'setTextSize:70']);
    expect(harness.events).toHaveLength(3);
    expect(harness.state.fontSizePx).toBe(70);
  });
});

describe('Android terminal palette theme resets', () => {
  it('resets OSC colors to the applied theme palette instead of the fallback scheme', () => {
    const colorsSource = stripJavaComments(
      readFileSync(
        new URL('android/src/main/java/com/termux/terminal/TerminalColors.java', import.meta.url),
        'utf8'
      )
    );
    const themeSource = stripJavaComments(
      readFileSync(
        new URL(
          'android/src/main/java/ai/kilo/reactnativessh/terminal/TerminalTheme.kt',
          import.meta.url
        ),
        'utf8'
      )
    );
    const extractBody = (source: string, marker: string): string => {
      const start = source.indexOf(marker);
      if (start === -1) throw new Error(`Missing declaration: ${marker}`);
      const open = source.indexOf('{', start);
      return source.slice(open + 1, findClosingBrace(source, open));
    };

    const resetIndexBody = extractBody(colorsSource, 'public void reset(int index)');
    const resetBody = extractBody(colorsSource, 'public void reset()');
    const constructorBody = extractBody(colorsSource, 'public TerminalColors()');
    const colorsFactory = new Function(
      'COLOR_SCHEME',
      'TextStyle',
      'System',
      `
        'use strict';
        const mCurrentColors = new Array(TextStyle.NUM_INDEXED_COLORS).fill(0);
        const mDefaultColors = new Array(TextStyle.NUM_INDEXED_COLORS).fill(0);
        function reset() { ${resetBody} }
        function resetIndex(index) { ${resetIndexBody} }
        ${constructorBody}
        return { current: mCurrentColors, defaults: mDefaultColors, reset, resetIndex };
      `
    ) as (
      scheme: unknown,
      style: unknown,
      system: unknown
    ) => {
      current: number[];
      defaults: number[];
      reset(): void;
      resetIndex(index: number): void;
    };

    const applyTreeBody = extractBody(themeSource, 'fun applyTo(emulator: TerminalEmulator)')
      .replaceAll(/\bval\s+/g, 'let ')
      .replaceAll('applyTo(', 'applyColors(');
    const applyColorsBody = extractBody(
      themeSource,
      'private fun applyTo(colors: IntArray)'
    ).replace(
      /ansi\.take\(16\)\.forEachIndexed\s*\{\s*index,\s*color\s*->\s*colors\[index\]\s*=\s*color\s*\}/,
      'ansi.slice(0, 16).forEach((color, index) => { colors[index] = color; });'
    );
    const applyTheme = new Function(
      'emulator',
      'foreground',
      'background',
      'cursor',
      'ansi',
      'TextStyle',
      `
        'use strict';
        function applyColors(colors) { ${applyColorsBody} }
        function applyTo(emulator) { ${applyTreeBody} }
        applyTo(emulator);
      `
    ) as (
      emulator: unknown,
      foreground: number,
      background: number,
      cursor: number,
      ansi: number[],
      style: unknown
    ) => void;

    const staticDefaults = Array.from({ length: 259 }, (_value, index) => 0xff000000 + index);
    const colors = colorsFactory(
      { mDefaultColors: staticDefaults },
      { NUM_INDEXED_COLORS: 259 },
      {
        arraycopy(
          source: number[],
          sourceOffset: number,
          target: number[],
          targetOffset: number,
          length: number
        ) {
          for (let index = 0; index < length; index++) {
            const value = source[sourceOffset + index];
            if (value !== undefined) target[targetOffset + index] = value;
          }
        },
      }
    );

    const style = {
      COLOR_INDEX_FOREGROUND: 256,
      COLOR_INDEX_BACKGROUND: 257,
      COLOR_INDEX_CURSOR: 258,
    };
    const themeAnsi = Array.from({ length: 16 }, (_value, index) => 0xff200000 + index);
    const emulator = {
      mColors: { mCurrentColors: colors.current, mDefaultColors: colors.defaults },
    };
    applyTheme(emulator, 0xff111111, 0xff222222, 0xff333333, themeAnsi, style);

    colors.current[257] = 0xffabcdef;
    colors.resetIndex(257);
    expect(colors.current[257]).toBe(0xff222222);

    colors.current[257] = 0xffabcdef;
    colors.current[0] = 0xffabcdef;
    colors.reset();
    expect(colors.current[257]).toBe(0xff222222);
    expect(colors.current[0]).toBe(themeAnsi[0]);
  });

  it('applies the selection color and emulator palette through applyTheme from init', () => {
    const applyThemeSource = extractKotlinFunction(terminalViewSource, 'applyTheme');
    const header = /^fun\s+applyTheme\s*\(\s*theme\s*:\s*TerminalTheme\s*\)/.exec(applyThemeSource);
    if (!header) throw new Error('Unexpected applyTheme signature');
    const body = applyThemeSource
      .slice(applyThemeSource.indexOf('{'))
      .replaceAll(/\bthis\.theme\s*=\s*theme\b/g, 'state.theme = theme')
      .replaceAll(
        /\bthemedEmulator\s*=\s*session\.emulator\b/g,
        'state.themedEmulator = session.emulator'
      )
      .replace(
        /session\.emulator\?\.let\s*\{\s*theme\.applyTo\(it\)\s*\}/,
        'if (session.emulator != null) theme.applyTo(session.emulator)'
      );
    const run = new Function(
      'state',
      'terminal',
      'session',
      'theme',
      `'use strict'; function applyTheme(theme) ${body}; applyTheme(theme);`
    ) as (
      stateArg: { theme: unknown; themedEmulator: unknown },
      terminalArg: { setSelectionColor(color: number): void; invalidate(): void },
      sessionArg: { emulator: unknown },
      themeArg: { selection: number; applyTo(emulator: unknown): void }
    ) => void;
    const state = { theme: null as unknown, themedEmulator: null as unknown };
    const calls: string[] = [];
    const terminal = {
      setSelectionColor(color: number) {
        calls.push(`selection:${color}`);
      },
      invalidate() {
        calls.push('invalidate');
      },
    };
    const emulator = {};
    const applied: unknown[] = [];
    const selectionColor = 0x12345678;
    const theme = {
      selection: selectionColor,
      applyTo(target: unknown) {
        applied.push(target);
      },
    };

    run(state, terminal, { emulator }, theme);

    expect(state.theme).toBe(theme);
    expect(state.themedEmulator).toBe(emulator);
    expect(calls).toEqual([`selection:${selectionColor}`, 'invalidate']);
    expect(applied).toEqual([emulator]);

    const initBlock = /init\s*\{([\s\S]*?)\n {2}\}/.exec(terminalViewSource)?.[1] ?? '';
    const attachIndex = initBlock.indexOf('terminal.attachSession(session)');
    const applyIndex = initBlock.indexOf('applyTheme(theme)');
    expect(attachIndex).toBeGreaterThan(-1);
    expect(applyIndex).toBeGreaterThan(attachIndex);
  });

  it('preserves OSC palette overrides when a themed emulator is reused after resize', () => {
    const onEmulatorReady = extractKotlinFunction(terminalViewSource, 'onEmulatorReady');
    const open = onEmulatorReady.indexOf('{');
    const close = findClosingBrace(onEmulatorReady, open);
    const resizeIndex = onEmulatorReady.indexOf('if (emulator.mColumns', open);
    if (resizeIndex === -1) throw new Error('Missing resize block in onEmulatorReady');
    const body = onEmulatorReady
      .slice(open, resizeIndex)
      .replaceAll(/\bval\s+(\w+)\s*=/g, 'let $1 =')
      .replace(
        /let emulator = session\.emulator \?: return/,
        'let emulator = session.emulator; if (emulator == null) return;'
      )
      .replaceAll(/\bthemedEmulator\b/g, 'state.themedEmulator')
      .replaceAll(/\btheme\.applyTo\(/g, 'state.theme.applyTo(')
      .replaceAll(/\bterminal\.invalidate\(\)/g, 'state.terminal.invalidate()');
    const run = new Function(
      'state',
      'session',
      `'use strict'; return function onEmulatorReady() ${body}${onEmulatorReady.slice(close)}`
    ) as (stateArg: unknown, sessionArg: unknown) => () => void;
    const current = Array.from({ length: 259 }, () => 0x111111);
    const defaults = Array.from({ length: 259 }, () => 0x222222);
    const emulator = {
      mColors: { mCurrentColors: current, mDefaultColors: defaults },
      setCursorStyle: () => undefined,
    };
    const events: string[] = [];
    const state = {
      themedEmulator: null as unknown,
      theme: {
        applyTo(target: { mColors: { mCurrentColors: number[] } }) {
          events.push('apply');
          target.mColors.mCurrentColors[5] = 0x123456;
        },
      },
      terminal: {
        invalidate: () => undefined,
      },
    };
    const onReady = run(state, { emulator });

    onReady();
    expect(events).toEqual(['apply']);
    expect(state.themedEmulator).toBe(emulator);
    current[5] = 0xabcdef;

    onReady();
    expect(events).toEqual(['apply']);
    expect(current[5]).toBe(0xabcdef);
  });
});
