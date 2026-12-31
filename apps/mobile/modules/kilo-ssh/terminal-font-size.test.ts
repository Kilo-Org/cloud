/* eslint-disable import/no-nodejs-modules -- vitest-only drift guard, reads native view sources under Node, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
} from './src/terminal/terminal-font';

const androidSource = readFileSync(
  new URL(
    'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
    import.meta.url
  ),
  'utf8'
);
const iosSource = readFileSync(
  new URL('ios/Terminal/ReactNativeSshTerminalView.swift', import.meta.url),
  'utf8'
);
const hookSource = readFileSync(
  new URL('../../src/lib/hooks/use-terminal-font-size.ts', import.meta.url),
  'utf8'
);

function kotlinConstant(source: string, name: string): number {
  const match = new RegExp(`const val ${name} = ([0-9.]+)`).exec(source);
  if (!match) {
    throw new Error(`missing Kotlin constant ${name}`);
  }
  return Number(match[1]);
}

function swiftConstant(source: string, name: string): number {
  const match = new RegExp(`private let ${name}: CGFloat = ([0-9.]+)`).exec(source);
  if (!match) {
    throw new Error(`missing Swift constant ${name}`);
  }
  return Number(match[1]);
}

describe('terminal font size contract', () => {
  it('defines the canonical 9..28 pt range with a 13 pt default', () => {
    expect(MIN_TERMINAL_FONT_SIZE).toBe(9);
    expect(MAX_TERMINAL_FONT_SIZE).toBe(28);
    expect(DEFAULT_TERMINAL_FONT_SIZE).toBe(13);
  });

  it('keeps Android native bounds aligned with the canonical contract', () => {
    expect(kotlinConstant(androidSource, 'MIN_FONT_SIZE_DP')).toBe(MIN_TERMINAL_FONT_SIZE);
    expect(kotlinConstant(androidSource, 'MAX_FONT_SIZE_DP')).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(kotlinConstant(androidSource, 'DEFAULT_FONT_SIZE_DP')).toBe(DEFAULT_TERMINAL_FONT_SIZE);
  });

  it('keeps iOS native bounds aligned with the canonical contract', () => {
    expect(swiftConstant(iosSource, 'minFontSize')).toBe(MIN_TERMINAL_FONT_SIZE);
    expect(swiftConstant(iosSource, 'maxFontSize')).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(swiftConstant(iosSource, 'defaultFontSize')).toBe(DEFAULT_TERMINAL_FONT_SIZE);
  });

  it('imports the preference hook bounds from the canonical contract', () => {
    expect(hookSource).toContain("from '../../../modules/kilo-ssh/src/terminal/terminal-font'");
    expect(hookSource).not.toMatch(/const (?:MIN|MAX|DEFAULT)_TERMINAL_FONT_SIZE\s*=/);
  });
});
