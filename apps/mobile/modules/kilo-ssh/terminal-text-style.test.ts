/* eslint-disable import/no-nodejs-modules, no-new-func, typescript/no-implied-eval, no-plusplus, no-continue, curly, max-params -- vitest-only behavior check that interprets the Android TextStyle helpers from Java source under Node and never bundles them into the app */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { extractJavaMethod, stripJavaComments } from './terminal-source.test-helpers';

const styleSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TextStyle.java', import.meta.url),
    'utf8'
  )
);

function toBigIntExpression(expression: string): string {
  return expression.replaceAll(/\b(0x[\da-f]+|0b[01]+|\d+)L?\b/g, '$1n');
}

function translateJavaBody(body: string): string {
  return toBigIntExpression(
    body
      .replaceAll(/\b(?:final\s+)?(?:long|int)\s+(\w+)\s*=/g, 'let $1 =')
      .replaceAll('(int)', '')
      .replaceAll('>>>', '>>')
  );
}

function readIntConstants(source: string): Record<string, bigint> {
  const constants: Record<string, bigint> = {};
  const pattern =
    /\b(?:public|private|protected)?\s*(?:final\s+)?(?:static\s+)?(?:final\s+)?int\s+(\w+)\s*=\s*([^;]+);/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    const expression = match[2];
    if (!name || !expression) throw new Error('Malformed TextStyle int constant');
    const evaluate = new Function(
      `'use strict'; return (${toBigIntExpression(expression.trim())});`
    ) as () => bigint;
    constants[name] = evaluate();
  }
  return constants;
}

function requireConstant(constants: Record<string, bigint>, name: string): bigint {
  const value = constants[name];
  if (value === undefined) throw new Error(`Missing TextStyle constant: ${name}`);
  return value;
}

type TextStyleHelpers = {
  encode: (foreColor: bigint, backColor: bigint, effect: bigint) => bigint;
  decodeForeColor: (style: bigint) => bigint;
  decodeBackColor: (style: bigint) => bigint;
  decodeEffect: (style: bigint) => bigint;
};

const constants = readIntConstants(styleSource);

function buildHelpers(): TextStyleHelpers {
  const constantEntries = Object.entries(constants);
  const constantNames = constantEntries.map(([name]) => name);
  const constantValues = constantEntries.map(([, value]) => value);
  const compile = (name: string) => {
    const { params, body } = extractJavaMethod(styleSource, name);
    return new Function(
      ...constantNames,
      ...params,
      `'use strict';\n${translateJavaBody(body)}`
    ) as (...values: unknown[]) => bigint;
  };
  const encodeJava = compile('encode');
  const decodeForeColorJava = compile('decodeForeColor');
  const decodeBackColorJava = compile('decodeBackColor');
  const decodeEffectJava = compile('decodeEffect');
  return {
    encode: (foreColor, backColor, effect) =>
      encodeJava(...constantValues, foreColor, backColor, effect),
    decodeForeColor: style => decodeForeColorJava(...constantValues, style),
    decodeBackColor: style => decodeBackColorJava(...constantValues, style),
    decodeEffect: style => decodeEffectJava(...constantValues, style),
  };
}

const EFFECT_CONSTANTS = [
  'CHARACTER_ATTRIBUTE_BOLD',
  'CHARACTER_ATTRIBUTE_ITALIC',
  'CHARACTER_ATTRIBUTE_UNDERLINE',
  'CHARACTER_ATTRIBUTE_BLINK',
  'CHARACTER_ATTRIBUTE_INVERSE',
  'CHARACTER_ATTRIBUTE_INVISIBLE',
  'CHARACTER_ATTRIBUTE_STRIKETHROUGH',
  'CHARACTER_ATTRIBUTE_PROTECTED',
  'CHARACTER_ATTRIBUTE_DIM',
] as const;

const EFFECT_BITS = EFFECT_CONSTANTS.map(name => requireConstant(constants, name));
const ALL_EFFECTS = EFFECT_BITS.reduce((value, bit) => value + bit, 0n);
const TRUECOLOR_MARKERS = 0x600n;

function hasTruecolorMarkerBits(value: bigint): boolean {
  // Bits 9 and 10 are set iff the value modulo 2^11 falls in [2^9, 2^11).
  return value % 0x800n >= 0x200n;
}

const COLOR_CASES = [
  { fore: 12n, back: 34n },
  { fore: 0xff112233n, back: 0xff445566n },
  { fore: 0xff112233n, back: 34n },
  { fore: 12n, back: 0xff445566n },
] as const;

describe('TextStyle effect bitmask', () => {
  it('never returns truecolor marker bits from decodeEffect', () => {
    const { encode, decodeEffect } = buildHelpers();
    for (const colors of COLOR_CASES) {
      const style = encode(colors.fore, colors.back, 0n);
      const effect = decodeEffect(style);
      expect(effect).toBe(0n);
      expect(hasTruecolorMarkerBits(effect)).toBe(false);
    }
  });

  it('round-trips every defined effect attribute and both color encodings', () => {
    const { encode, decodeForeColor, decodeBackColor, decodeEffect } = buildHelpers();
    for (const colors of COLOR_CASES) {
      for (const bit of EFFECT_BITS) {
        const style = encode(colors.fore, colors.back, bit);
        expect(decodeEffect(style)).toBe(bit);
        expect(decodeForeColor(style)).toBe(colors.fore);
        expect(decodeBackColor(style)).toBe(colors.back);
      }
      const combined = encode(colors.fore, colors.back, ALL_EFFECTS);
      expect(decodeEffect(combined)).toBe(ALL_EFFECTS);
      expect(hasTruecolorMarkerBits(decodeEffect(combined))).toBe(false);
      expect(decodeForeColor(combined)).toBe(colors.fore);
      expect(decodeBackColor(combined)).toBe(colors.back);
    }
  });

  it('encodes only the shared effect field and ignores marker bits passed as effects', () => {
    const { encode, decodeEffect } = buildHelpers();
    const style = encode(0xff112233n, 0xff445566n, ALL_EFFECTS + TRUECOLOR_MARKERS);
    expect(decodeEffect(style)).toBe(ALL_EFFECTS);
    expect(hasTruecolorMarkerBits(decodeEffect(style))).toBe(false);
  });
});
