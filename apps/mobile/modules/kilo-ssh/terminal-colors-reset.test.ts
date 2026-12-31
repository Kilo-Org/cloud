/* eslint-disable import/no-nodejs-modules, no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, unicorn/number-literal-case, curly -- vitest-only behavior check that interprets the Android TerminalColors + TerminalTheme reset path under Node and never bundles it into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const NUM_INDEXED_COLORS = 259;
const COLOR_FOREGROUND = 256;
const COLOR_BACKGROUND = 257;
const COLOR_CURSOR = 258;

const TextStyle = {
  COLOR_INDEX_FOREGROUND: COLOR_FOREGROUND,
  COLOR_INDEX_BACKGROUND: COLOR_BACKGROUND,
  COLOR_INDEX_CURSOR: COLOR_CURSOR,
  NUM_INDEXED_COLORS,
};

const BUILT_IN_DEFAULTS = Array.from(
  { length: NUM_INDEXED_COLORS },
  (_, index) => 0x100000 + index
);

const COLOR_SCHEME = { mDefaultColors: BUILT_IN_DEFAULTS };

const colorsSource = stripComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalColors.java', import.meta.url),
    'utf8'
  )
);

const themeSource = stripComments(
  readFileSync(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/terminal/TerminalTheme.kt',
      import.meta.url
    ),
    'utf8'
  )
);

function stripComments(source: string): string {
  let result = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      i += 1;
      let closed = false;
      while (i < source.length && !closed) {
        const current = source[i];
        result += current;
        i += 1;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i += 1;
        } else if (current === quote) {
          closed = true;
        }
      }
    } else if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
    } else {
      result += ch;
      i += 1;
    }
  }
  return result;
}

function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unbalanced braces in Android terminal source');
}

function extractMethodBody(source: string, header: RegExp, label: string): string {
  const match = header.exec(source);
  if (!match) throw new Error(`Missing Android terminal member: ${label}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(open + 1, close);
}

function translateJavaBody(body: string): string {
  return body
    .replaceAll(/(?<!\.)\bmCurrentColors\b/g, 'this.mCurrentColors')
    .replaceAll(/(?<!\.)\bmDefaultColors\b/g, 'this.mDefaultColors')
    .replaceAll(/\breset\(/g, 'this.reset(');
}

function createTerminalColorsClass(): new () => {
  mCurrentColors: number[];
  mDefaultColors?: number[];
  reset(index?: number): void;
} {
  const fieldPattern =
    /public final int\[\]\s+(\w+)\s*=\s*new int\[TextStyle\.NUM_INDEXED_COLORS\];/g;
  const fields = [...colorsSource.matchAll(fieldPattern)].map(match => match[1]);
  if (!fields.includes('mCurrentColors')) {
    throw new Error('TerminalColors does not declare mCurrentColors');
  }

  const constructorBody = translateJavaBody(
    extractMethodBody(colorsSource, /public TerminalColors\s*\(/, 'TerminalColors')
  );
  const resetAllBody = translateJavaBody(
    extractMethodBody(colorsSource, /public void reset\s*\(\s*\)/, 'reset()')
  );
  const resetIndexBody = translateJavaBody(
    extractMethodBody(colorsSource, /public void reset\s*\(\s*int\s+index\s*\)/, 'reset(int)')
  );

  const fieldInitializers = fields
    .map(field => `this.${field} = new Array(NUM_INDEXED_COLORS).fill(0);`)
    .join('\n');

  const System = {
    arraycopy: (...args: [number[], number, number[], number, number]) => {
      const [source, sourceIndex, target, targetIndex, count] = args;
      for (let i = 0; i < count; i += 1) {
        target[targetIndex + i] = source[sourceIndex + i] ?? 0;
      }
    },
  };

  const factory = new Function(
    'deps',
    `const { COLOR_SCHEME, TextStyle, NUM_INDEXED_COLORS, System } = deps;
    return class TerminalColors {
      constructor() {
        ${fieldInitializers}
        ${constructorBody}
      }
      reset(index) {
        if (index === undefined) {
          ${resetAllBody}
        } else {
          ${resetIndexBody}
        }
      }
    };`
  ) as (deps: {
    COLOR_SCHEME: typeof COLOR_SCHEME;
    TextStyle: typeof TextStyle;
    NUM_INDEXED_COLORS: number;
    System: typeof System;
  }) => new () => {
    mCurrentColors: number[];
    mDefaultColors?: number[];
    reset(index?: number): void;
  };

  return factory({ COLOR_SCHEME, TextStyle, NUM_INDEXED_COLORS, System });
}

function createApplyTheme(): (
  emulator: { mColors: { mCurrentColors: number[]; mDefaultColors?: number[] } },
  theme: {
    foreground: number;
    background: number;
    cursor: number;
    ansi: number[];
  }
) => void {
  const body = extractMethodBody(
    themeSource,
    /fun applyTo\s*\(\s*emulator\s*:\s*TerminalEmulator\s*\)/,
    'TerminalTheme.applyTo'
  );
  const translated = body
    .replaceAll(/\bval\s+(\w+)\s*=/g, 'const $1 =')
    .replaceAll(
      /\bansi\.take\((\d+)\)\.forEachIndexed\s*\{\s*(\w+)\s*,\s*(\w+)\s*->/g,
      (...args: string[]) => {
        const [, count, index, color] = args;
        return `for (const [${index}, ${color}] of ansi.slice(0, ${count}).entries()) {`;
      }
    );

  return new Function(
    'TextStyle',
    `return function applyTo(emulator, theme) {
      const { foreground, background, cursor, ansi } = theme;
      ${translated}
    };`
  )(TextStyle) as (
    emulator: { mColors: { mCurrentColors: number[]; mDefaultColors?: number[] } },
    theme: { foreground: number; background: number; cursor: number; ansi: number[] }
  ) => void;
}

const TerminalColors = createTerminalColorsClass();
const applyTo = createApplyTheme();

const THEME = {
  foreground: 0x112233,
  background: 0x445566,
  cursor: 0x778899,
  ansi: Array.from({ length: 16 }, (_, index) => 0xaa000000 + index),
};

describe('TerminalColors theme reset', () => {
  it('starts with the built-in color scheme defaults', () => {
    const colors = new TerminalColors();
    expect(colors.mCurrentColors.slice(0, NUM_INDEXED_COLORS)).toEqual(BUILT_IN_DEFAULTS);
  });

  it('restores the active theme defaults after a full reset', () => {
    const colors = new TerminalColors();
    applyTo({ mColors: colors }, THEME);

    expect(colors.mCurrentColors[COLOR_FOREGROUND]).toBe(THEME.foreground);
    expect(colors.mCurrentColors[COLOR_BACKGROUND]).toBe(THEME.background);
    expect(colors.mCurrentColors[COLOR_CURSOR]).toBe(THEME.cursor);
    expect(colors.mCurrentColors.slice(0, 16)).toEqual(THEME.ansi);

    colors.mCurrentColors[3] = 0xdead;
    colors.mCurrentColors[100] = 0xbeef;
    colors.reset();

    expect(colors.mCurrentColors[COLOR_FOREGROUND]).toBe(THEME.foreground);
    expect(colors.mCurrentColors[COLOR_BACKGROUND]).toBe(THEME.background);
    expect(colors.mCurrentColors[COLOR_CURSOR]).toBe(THEME.cursor);
    expect(colors.mCurrentColors.slice(0, 16)).toEqual(THEME.ansi);
    expect(colors.mCurrentColors[100]).toBe(BUILT_IN_DEFAULTS[100]);
  });

  it('resets indexed colors to the theme when covered and to the scheme otherwise', () => {
    const colors = new TerminalColors();
    applyTo({ mColors: colors }, THEME);

    colors.mCurrentColors[5] = 0x123456;
    colors.mCurrentColors[120] = 0x654321;

    colors.reset(5);
    colors.reset(120);

    expect(colors.mCurrentColors[5]).toBe(THEME.ansi[5]);
    expect(colors.mCurrentColors[120]).toBe(BUILT_IN_DEFAULTS[120]);
  });

  it('keeps the active theme scoped to each TerminalColors instance', () => {
    const themed = new TerminalColors();
    applyTo({ mColors: themed }, THEME);

    const other = new TerminalColors();
    other.reset();

    expect(other.mCurrentColors.slice(0, NUM_INDEXED_COLORS)).toEqual(BUILT_IN_DEFAULTS);
  });
});
