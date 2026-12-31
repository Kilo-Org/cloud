/* eslint-disable import/no-nodejs-modules, no-new-func, typescript/no-implied-eval, max-params, curly, no-bitwise, no-continue, no-plusplus, unicorn/number-literal-case, unicorn/prefer-math-trunc, unicorn/prefer-spread, typescript/no-non-null-assertion, typescript/no-unsafe-call -- vitest-only behavior check that interprets the Android palette/theme sources from Java and Kotlin under Node and never bundles them into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

function stripComments(source: string): string {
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

function findClosingBrace(source: string, openIndex: number, file: string): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`Unbalanced braces in ${file}`);
}

function extractBlock(source: string, marker: RegExp, file: string): string {
  const match = marker.exec(source);
  if (!match) throw new Error(`Missing block ${marker} in ${file}`);
  const open = source.indexOf('{', match.index);
  if (open === -1) throw new Error(`Malformed block ${marker} in ${file}`);
  const close = findClosingBrace(source, open, file);
  return source.slice(open + 1, close);
}

function extractJavaMethod(
  source: string,
  pattern: RegExp,
  name: string
): { params: string[]; body: string } {
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing Java method: ${name}`);
  const openParen = source.indexOf('(', match.index);
  const closeParen = source.indexOf(')', openParen);
  if (openParen === -1 || closeParen === -1) throw new Error(`Malformed Java method: ${name}`);
  const rawParams = source.slice(openParen + 1, closeParen).trim();
  const params =
    rawParams.length === 0
      ? []
      : rawParams.split(',').map(param => {
          const paramName = param.trim().split(/\s+/).at(-1);
          if (!paramName || !/^\w+$/.test(paramName)) {
            throw new Error(`Malformed parameter in ${name}`);
          }
          return paramName;
        });
  const open = source.indexOf('{', closeParen);
  if (open === -1) throw new Error(`Malformed body in ${name}`);
  const close = findClosingBrace(source, open, name);
  return { params, body: source.slice(open + 1, close) };
}

function readIntConstant(source: string, name: string): number {
  const pattern = new RegExp(`\\bint\\s+${name}\\s*=\\s*([^;]+);`);
  const match = pattern.exec(source);
  if (!match?.[1]) throw new Error(`Missing int constant: ${name}`);
  return Number(new Function(`'use strict'; return (${match[1].trim()});`)());
}

const colorsPath = new URL(
  'android/src/main/java/com/termux/terminal/TerminalColors.java',
  import.meta.url
);
const stylePath = new URL(
  'android/src/main/java/com/termux/terminal/TextStyle.java',
  import.meta.url
);
const themePath = new URL(
  'android/src/main/java/ai/kilo/reactnativessh/terminal/TerminalTheme.kt',
  import.meta.url
);
const viewPath = new URL(
  'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
  import.meta.url
);

const colorsSource = stripComments(readFileSync(colorsPath, 'utf8'));
const styleSource = readFileSync(stylePath, 'utf8');
const themeSource = readFileSync(themePath, 'utf8');
const viewSource = readFileSync(viewPath, 'utf8');

const NUM_COLORS = readIntConstant(styleSource, 'NUM_INDEXED_COLORS');
const FOREGROUND_INDEX = readIntConstant(styleSource, 'COLOR_INDEX_FOREGROUND');
const BACKGROUND_INDEX = readIntConstant(styleSource, 'COLOR_INDEX_BACKGROUND');
const CURSOR_INDEX = readIntConstant(styleSource, 'COLOR_INDEX_CURSOR');

function arraycopy(
  source: number[],
  sourceStart: number,
  target: number[],
  targetStart: number,
  length: number
): void {
  for (let i = 0; i < length; i++) target[targetStart + i] = source[sourceStart + i]!;
}

function translateJava(body: string): string {
  return body
    .replaceAll('System.arraycopy(', '__arraycopy(')
    .replaceAll('TextStyle.NUM_INDEXED_COLORS', String(NUM_COLORS))
    .replace(/(?<!\.)\breset\s*\(/g, 'this.reset(')
    .replace(/(?<!\.)\bsetDefaultColor\s*\(/g, 'this.setDefaultColor(')
    .replace(/(?<!\.)\bmCurrentColors\b/g, 'this.mCurrentColors')
    .replace(/(?<!\.)\bmDefaultColors\b/g, 'this.mDefaultColors');
}

type TerminalColorsInstance = {
  mCurrentColors: number[];
  mDefaultColors: number[];
  reset(index?: number): void;
  setDefaultColor(index: number, color: number): void;
};

const constructorBody = extractBlock(
  colorsSource,
  /public\s+TerminalColors\s*\(\s*\)/,
  'constructor'
);
const resetAllMethod = extractJavaMethod(
  colorsSource,
  /public\s+void\s+reset\s*\(\s*\)\s*\{/,
  'reset()'
);
const resetOneMethod = extractJavaMethod(
  colorsSource,
  /public\s+void\s+reset\s*\(\s*int\s+\w+\s*\)\s*\{/,
  'reset(int)'
);
const setDefaultMethod = extractJavaMethod(
  colorsSource,
  /public\s+void\s+setDefaultColor\s*\(/,
  'setDefaultColor'
);

function buildTerminalColors(scheme: { mDefaultColors: number[] }): TerminalColorsInstance {
  const compile = (params: string[], body: string) =>
    new Function(
      'COLOR_SCHEME',
      '__arraycopy',
      ...params,
      `'use strict';\n${translateJava(body)}`
    ) as (scheme: unknown, copy: typeof arraycopy, ...params: unknown[]) => void;

  const resetAll = compile(resetAllMethod.params, resetAllMethod.body);
  const resetOne = compile(resetOneMethod.params, resetOneMethod.body);
  const setDefault = compile(setDefaultMethod.params, setDefaultMethod.body);
  const initialize = compile([], constructorBody);

  const instance: TerminalColorsInstance = {
    mCurrentColors: Array.from({ length: NUM_COLORS }, () => 0),
    mDefaultColors: Array.from({ length: NUM_COLORS }, () => 0),
    reset(index?: number) {
      if (index === undefined) resetAll.call(instance, scheme, arraycopy);
      else resetOne.call(instance, scheme, arraycopy, index);
    },
    setDefaultColor(index: number, color: number) {
      setDefault.call(instance, scheme, arraycopy, index, color);
    },
  };
  initialize.call(instance, scheme, arraycopy);
  return instance;
}

const schemeColors = Array.from({ length: NUM_COLORS }, (_, index) => (index * 7 + 3) | 0);
const themeColors = Array.from({ length: NUM_COLORS }, (_, index) => (index * 11 + 101) | 0);

describe('TerminalColors default palette', () => {
  it('seeds each instance from COLOR_SCHEME and restores per-instance theme defaults on reset', () => {
    const scheme = { mDefaultColors: schemeColors.slice() };
    const first = buildTerminalColors(scheme);
    const second = buildTerminalColors(scheme);

    expect(first.mCurrentColors).toEqual(schemeColors);
    expect(second.mCurrentColors).toEqual(schemeColors);

    first.setDefaultColor(0, themeColors[0]!);
    first.setDefaultColor(FOREGROUND_INDEX, themeColors[FOREGROUND_INDEX]!);
    first.setDefaultColor(CURSOR_INDEX, themeColors[CURSOR_INDEX]!);
    first.mCurrentColors[0] = 0x123456;
    first.reset(0);
    expect(first.mCurrentColors[0]).toBe(themeColors[0]);

    first.mCurrentColors[FOREGROUND_INDEX] = 0x654321;
    first.reset();
    expect(first.mCurrentColors[0]).toBe(themeColors[0]);
    expect(first.mCurrentColors[FOREGROUND_INDEX]).toBe(themeColors[FOREGROUND_INDEX]);
    expect(first.mCurrentColors[CURSOR_INDEX]).toBe(themeColors[CURSOR_INDEX]);
    expect(first.mCurrentColors[1]).toBe(schemeColors[1]);

    expect(second.mCurrentColors).toEqual(schemeColors);
    second.mCurrentColors[0] = 0x111111;
    second.reset(0);
    expect(second.mCurrentColors[0]).toBe(schemeColors[0]);
    expect(scheme.mDefaultColors).toEqual(schemeColors);
  });

  it('keeps out-of-range reset and setDefaultColor parameters as no-ops', () => {
    const scheme = { mDefaultColors: schemeColors.slice() };
    const colors = buildTerminalColors(scheme);
    const before = colors.mCurrentColors.slice();

    const defaultsBefore = colors.mDefaultColors.slice();

    colors.reset(-1);
    colors.reset(NUM_COLORS);
    colors.setDefaultColor(-1, 0xabcdef);
    colors.setDefaultColor(NUM_COLORS, 0xabcdef);

    expect(colors.mCurrentColors).toEqual(before);
    expect(colors.mDefaultColors).toEqual(defaultsBefore);
    expect(colors.mDefaultColors).toHaveLength(NUM_COLORS);
    colors.reset();
    expect(colors.mCurrentColors).toEqual(schemeColors);
  });
});

function extractKotlinFunction(source: string, signature: RegExp, name: string): string {
  return extractBlock(source, signature, name);
}

const applyToBody = extractKotlinFunction(themeSource, /fun\s+applyTo\s*\([^)]*\)\s*\{/, 'applyTo');

function translateApplyTo(body: string): string {
  return body
    .replaceAll('TextStyle.COLOR_INDEX_FOREGROUND', String(FOREGROUND_INDEX))
    .replaceAll('TextStyle.COLOR_INDEX_BACKGROUND', String(BACKGROUND_INDEX))
    .replaceAll('TextStyle.COLOR_INDEX_CURSOR', String(CURSOR_INDEX))
    .replace('val colors = emulator.mColors', 'const colors = emulator.mColors;')
    .replace(
      /colors\.setDefaultColor\(([^;\n]*)\)\s*$/gm,
      (_, args: string) => `colors.setDefaultColor(${args});`
    )
    .replace(
      /ansi\.take\(16\)\.forEachIndexed\s*\{\s*index,\s*color\s*->\s*([^}]+)\}/,
      (_, expr: string) =>
        `ansi.slice(0, 16).forEach((color, index) => ${expr.trim().replace(/;$/, '')});`
    )
    .replace(/colors\.reset\(\)/g, 'colors.reset();');
}

const applyTo = new Function(
  'emulator',
  'foreground',
  'background',
  'cursor',
  'ansi',
  `'use strict';\n${translateApplyTo(applyToBody)}`
) as (
  emulator: { mColors: TerminalColorsInstance },
  foreground: number,
  background: number,
  cursor: number,
  ansi: number[]
) => void;

describe('TerminalTheme.applyTo', () => {
  it('installs the theme into the emulator default palette and resets current colors', () => {
    const scheme = { mDefaultColors: schemeColors.slice() };
    const first = buildTerminalColors(scheme);
    const second = buildTerminalColors(scheme);
    const ansi = Array.from({ length: 16 }, (_, index) => (index * 13 + 7) | 0);
    const foreground = 0x112233;
    const background = 0x445566;
    const cursor = 0x778899;

    // OSC 4 override before the theme is installed is overwritten by applyTo.
    first.mCurrentColors[2] = 0xabcdef;
    applyTo({ mColors: first }, foreground, background, cursor, ansi);

    expect(first.mDefaultColors[0]).toBe(ansi[0]);
    expect(first.mDefaultColors[15]).toBe(ansi[15]);
    expect(first.mDefaultColors[FOREGROUND_INDEX]).toBe(foreground);
    expect(first.mDefaultColors[BACKGROUND_INDEX]).toBe(background);
    expect(first.mDefaultColors[CURSOR_INDEX]).toBe(cursor);
    expect(first.mCurrentColors).toEqual(first.mDefaultColors);

    // The reset sequence restores the installed theme, not the vendored scheme.
    first.mCurrentColors[0] = 0x999999;
    first.reset();
    expect(first.mCurrentColors[0]).toBe(ansi[0]);

    // Another emulator and the static COLOR_SCHEME are untouched.
    expect(second.mCurrentColors).toEqual(schemeColors);
    expect(scheme.mDefaultColors).toEqual(schemeColors);
  });
});

const hasSameColorsExpression =
  /fun\s+hasSameColors\s*\(\s*other:\s*TerminalTheme\?\s*\)\s*:\s*Boolean\s*=\s*([\s\S]*?)\n\s*companion\s+object/.exec(
    themeSource
  )?.[1];
if (!hasSameColorsExpression) throw new Error('Missing TerminalTheme.hasSameColors');

const hasSameColors = new Function(
  'other',
  `'use strict'; return (${hasSameColorsExpression
    .replaceAll('==', '===')
    .replace('other != null', '(other !== null && other !== undefined)')
    .replace(/(?<!\.)\b(foreground|background|cursor|selection|ansi)\b/g, 'this.$1')
    .replace(
      'this.ansi === other.ansi',
      'this.ansi.length === other.ansi.length && this.ansi.every((color, index) => color === other.ansi[index])'
    )});`
) as (this: TerminalThemeShape, other: TerminalThemeShape | null) => boolean;

type TerminalThemeShape = {
  foreground: number;
  background: number;
  cursor: number;
  selection: number;
  ansi: number[];
  applyTo(emulator: { mColors: TerminalColorsInstance }): void;
  hasSameColors(other: TerminalThemeShape | null): boolean;
};

function createTheme(overrides: Partial<TerminalThemeShape> = {}): TerminalThemeShape {
  const ansi = Array.from({ length: 16 }, (_, index) => (index * 17 + 5) | 0);
  const theme: TerminalThemeShape = {
    foreground: 0x111111,
    background: 0x222222,
    cursor: 0x333333,
    selection: 0x444444,
    ansi,
    applyTo(emulator) {
      applyTo(emulator, theme.foreground, theme.background, theme.cursor, theme.ansi);
    },
    hasSameColors(other) {
      return hasSameColors.call(theme, other);
    },
    ...overrides,
  };
  return theme;
}

const viewThemeBody = extractKotlinFunction(
  viewSource,
  /private\s+fun\s+applyThemeToEmulator\s*\([^)]*\)\s*\{/,
  'applyThemeToEmulator'
);

type ViewThemeState = {
  themedEmulator: { mColors: TerminalColorsInstance } | null;
  appliedTheme: TerminalThemeShape | null;
  theme: TerminalThemeShape;
};

const viewThemeBodyJs = viewThemeBody
  .replace(/(?<!\.)\bthemedEmulator\b/g, 'this.themedEmulator')
  .replace(/(?<!\.)\bappliedTheme\b/g, 'this.appliedTheme')
  .replace(/(?<!\.)\btheme\b/g, 'this.theme');

const applyThemeToEmulator = new Function('emulator', `'use strict';\n${viewThemeBodyJs}`) as (
  this: ViewThemeState,
  emulator: { mColors: TerminalColorsInstance }
) => void;

describe('terminal view theme application', () => {
  it('preserves OSC 4 overrides across resizes and reapplies only for new emulators or theme changes', () => {
    const scheme = { mDefaultColors: schemeColors.slice() };
    const themeA = createTheme();
    const themeB = createTheme({ foreground: 0x555555 });
    const emulatorA = { mColors: buildTerminalColors(scheme) };
    const emulatorB = { mColors: buildTerminalColors(scheme) };
    const state: ViewThemeState = {
      themedEmulator: null,
      appliedTheme: null,
      theme: themeA,
    };

    applyThemeToEmulator.call(state, emulatorA);
    expect(emulatorA.mColors.mCurrentColors[FOREGROUND_INDEX]).toBe(themeA.foreground);
    emulatorA.mColors.mCurrentColors[1] = 0xabcdef;

    // A resize reports the same emulator: the OSC 4 override survives.
    applyThemeToEmulator.call(state, emulatorA);
    expect(emulatorA.mColors.mCurrentColors[1]).toBe(0xabcdef);

    // A newly attached emulator receives the theme.
    applyThemeToEmulator.call(state, emulatorB);
    expect(emulatorB.mColors.mCurrentColors[FOREGROUND_INDEX]).toBe(themeA.foreground);

    // Changing the theme property on the same emulator installs the new palette.
    emulatorB.mColors.mCurrentColors[1] = 0xabcdef;
    state.theme = themeB;
    applyThemeToEmulator.call(state, emulatorB);
    expect(emulatorB.mColors.mCurrentColors[FOREGROUND_INDEX]).toBe(themeB.foreground);
    expect(emulatorB.mColors.mCurrentColors[1]).toBe(themeB.ansi[1]);

    // Reapplying the same unchanged theme still preserves shell overrides.
    emulatorB.mColors.mCurrentColors[2] = 0x13579b;
    applyThemeToEmulator.call(state, emulatorB);
    expect(emulatorB.mColors.mCurrentColors[2]).toBe(0x13579b);

    // A distinct theme instance with equal palette values does not reset overrides.
    state.theme = createTheme({ foreground: themeB.foreground });
    applyThemeToEmulator.call(state, emulatorB);
    expect(emulatorB.mColors.mCurrentColors[2]).toBe(0x13579b);
  });
});
