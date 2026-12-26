import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-ssh');
const kotlinDir = join(
  moduleDir,
  'android',
  'src',
  'main',
  'java',
  'ai',
  'kilo',
  'reactnativessh',
  'terminal'
);
const iosTerminalDir = join(moduleDir, 'ios', 'Terminal');

/** The single canonical palette every generated and handwritten theme reads. */
export const THEME_JSON_PATH = join(moduleDir, 'default-terminal-theme.json');
export const KOTLIN_OUTPUT_PATH = join(kotlinDir, 'DefaultTerminalTheme.kt');
export const SWIFT_OUTPUT_PATH = join(iosTerminalDir, 'DefaultTerminalTheme.swift');
export const KOTLIN_THEME_PATH = join(kotlinDir, 'TerminalTheme.kt');
export const SWIFT_THEME_PATH = join(iosTerminalDir, 'TerminalTheme.swift');
export const TYPESCRIPT_THEME_PATH = join(moduleDir, 'src', 'terminal', 'theme.ts');

const SCALAR_KEYS = ['foreground', 'background', 'cursor', 'selection'];
const THEME_KEYS = [...SCALAR_KEYS, 'ansi'];
const ANSI_COLOR_COUNT = 16;
const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const HARDCODED_ARGB_PATTERN = /\b0[xX][0-9A-Fa-f]{8}\b/g;
const HARDCODED_TS_COLOR_PATTERN = /['"]#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})['"]/g;
const CANONICAL_IMPORT_PATTERN = /['"][^'"]*default-terminal-theme\.json['"]/;

function displayPath(path) {
  return relative(mobileDir, path);
}

/** Rejects missing, unexpected, or malformed entries before anything reads them. */
export function validateDefaultTerminalTheme(theme, source = displayPath(THEME_JSON_PATH)) {
  if (theme === null || typeof theme !== 'object' || Array.isArray(theme)) {
    throw new Error(`${source}: expected an object`);
  }
  for (const key of Object.keys(theme)) {
    if (!THEME_KEYS.includes(key)) {
      throw new Error(`${source}: unexpected key ${JSON.stringify(key)}`);
    }
  }
  for (const key of SCALAR_KEYS) {
    const value = theme[key];
    if (typeof value !== 'string' || !COLOR_PATTERN.test(value)) {
      throw new Error(
        `${source}: ${key} must be a #RRGGBB or #AARRGGBB colour, received ${JSON.stringify(value)}`
      );
    }
  }
  if (!Array.isArray(theme.ansi)) {
    throw new Error(`${source}: ansi must be an array of ${ANSI_COLOR_COUNT} colours`);
  }
  if (theme.ansi.length !== ANSI_COLOR_COUNT) {
    throw new Error(
      `${source}: ansi must have ${ANSI_COLOR_COUNT} colours, received ${theme.ansi.length}`
    );
  }
  theme.ansi.forEach((value, index) => {
    if (typeof value !== 'string' || !COLOR_PATTERN.test(value)) {
      throw new Error(
        `${source}: ansi[${index}] must be a #RRGGBB or #AARRGGBB colour, received ${JSON.stringify(value)}`
      );
    }
  });
  return theme;
}

export function readDefaultTerminalTheme() {
  const raw = JSON.parse(readFileSync(THEME_JSON_PATH, 'utf8'));
  return validateDefaultTerminalTheme(raw);
}

/** Normalizes a `#RRGGBB` or `#AARRGGBB` colour to the native `AARRGGBB` form. */
export function toArgbHex(color) {
  const digits = color.slice(1).toUpperCase();
  return digits.length === 6 ? `FF${digits}` : digits;
}

function kotlinArgbLiteral(color) {
  const hex = toArgbHex(color);
  const unsigned = Number.parseInt(hex, 16);
  // Only values above the signed Int range need the unsigned literal cast.
  return unsigned > 0x7fffffff ? `0x${hex}.toInt()` : `0x${hex}`;
}

function swiftArgbLiteral(color) {
  return `0x${toArgbHex(color)}`;
}

export function generateKotlinSource(theme) {
  return [
    '// generated from default-terminal-theme.json; do not edit by hand.',
    '',
    'package ai.kilo.reactnativessh.terminal',
    '',
    'internal object DefaultTerminalTheme {',
    `    const val FOREGROUND = ${kotlinArgbLiteral(theme.foreground)}`,
    `    const val BACKGROUND = ${kotlinArgbLiteral(theme.background)}`,
    `    const val CURSOR = ${kotlinArgbLiteral(theme.cursor)}`,
    `    const val SELECTION = ${kotlinArgbLiteral(theme.selection)}`,
    '    val ANSI = listOf(',
    ...theme.ansi.map(color => `        ${kotlinArgbLiteral(color)},`),
    '    )',
    '}',
    '',
  ].join('\n');
}

export function generateSwiftSource(theme) {
  const ansiRows = [];
  for (let index = 0; index < theme.ansi.length; index += 4) {
    const row = theme.ansi
      .slice(index, index + 4)
      .map(color => `${swiftArgbLiteral(color)},`)
      .join(' ');
    ansiRows.push(`    ${row}`);
  }
  return [
    '// generated from default-terminal-theme.json; do not edit by hand.',
    '',
    'enum DefaultTerminalTheme {',
    `  static let foreground: Int = ${swiftArgbLiteral(theme.foreground)}`,
    `  static let background: Int = ${swiftArgbLiteral(theme.background)}`,
    `  static let cursor: Int = ${swiftArgbLiteral(theme.cursor)}`,
    `  static let selection: Int = ${swiftArgbLiteral(theme.selection)}`,
    '  static let ansi: [Int] = [',
    ...ansiRows,
    '  ]',
    '}',
    '',
  ].join('\n');
}

function checkFileMatches(path, expected, errors) {
  let actual;
  try {
    actual = readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing generated file`);
    return;
  }
  if (actual !== expected) {
    errors.push(`${displayPath(path)}: drifted from ${displayPath(THEME_JSON_PATH)}`);
  }
}

function checkNoHardcodedArgb(path, errors) {
  let source;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing theme file`);
    return;
  }
  const literals = source.match(HARDCODED_ARGB_PATTERN);
  if (literals !== null) {
    errors.push(
      `${displayPath(path)}: hardcoded ARGB literals ${literals.join(', ')} must use DefaultTerminalTheme`
    );
  }
}

function checkTypeScriptThemeSource(errors) {
  let source;
  try {
    source = readFileSync(TYPESCRIPT_THEME_PATH, 'utf8');
  } catch {
    errors.push(`${displayPath(TYPESCRIPT_THEME_PATH)}: missing theme source`);
    return;
  }
  if (!CANONICAL_IMPORT_PATTERN.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_THEME_PATH)}: must read defaults from ${displayPath(THEME_JSON_PATH)}`
    );
  }
  const literals = source.match(HARDCODED_TS_COLOR_PATTERN);
  if (literals !== null) {
    errors.push(
      `${displayPath(TYPESCRIPT_THEME_PATH)}: hardcoded colours ${literals.join(', ')} must come from ${displayPath(THEME_JSON_PATH)}`
    );
  }
}

/** Returns every drift between the canonical palette and its consumers. */
export function checkDefaultTerminalTheme() {
  let theme;
  try {
    theme = readDefaultTerminalTheme();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(theme), errors);
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(theme), errors);
  checkNoHardcodedArgb(KOTLIN_THEME_PATH, errors);
  checkNoHardcodedArgb(SWIFT_THEME_PATH, errors);
  checkTypeScriptThemeSource(errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkDefaultTerminalTheme();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error(
          'Default terminal theme drifted. Run "node scripts/generate-default-terminal-theme.mjs".'
        );
        process.exit(1);
      }
      console.log('Default terminal theme in sync with default-terminal-theme.json');
      process.exit(0);
    }

    const theme = readDefaultTerminalTheme();
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(theme));
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(theme));
    console.log(`Wrote ${displayPath(KOTLIN_OUTPUT_PATH)} and ${displayPath(SWIFT_OUTPUT_PATH)}`);
  },
  import.meta.url
);
