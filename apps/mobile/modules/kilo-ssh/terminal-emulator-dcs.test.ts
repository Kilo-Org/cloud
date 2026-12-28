/* eslint-disable import/no-nodejs-modules, max-classes-per-file, no-plusplus, no-continue, curly, max-params, no-new-func, typescript/no-implied-eval -- vitest-only behavior check, interprets the Android DCS +q loop from TerminalEmulator.java under Node and never bundles it into the app */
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
  throw new Error('Unbalanced braces in TerminalEmulator.java');
}

function extractLoop(source: string): string {
  const marker = 'for (String part : dcs.substring(2).split(";"))';
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Missing DCS +q loop: ${marker}`);
  const open = source.indexOf('{', start);
  const close = findClosingBrace(source, open);
  return source.slice(start, close + 1);
}

function extractMethod(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:private|public|protected)?\\s*static\\s+[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) throw new Error(`Missing TerminalEmulator method: ${name}`);
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function translateJava(code: string): string {
  let output = code;
  // Java octal string escapes such as \033 are invalid in strict-mode JavaScript.
  output = output.replaceAll(/\\([0-7]{1,3})/g, (_match, octal: string) => {
    const value = Number.parseInt(octal, 8);
    return `\\x${value.toString(16).padStart(2, '0')}`;
  });
  output = output.replaceAll(
    /for\s*\(\s*String\s+(\w+)\s*:\s*([\s\S]*?)\)\s*\{/g,
    'for (const $1 of $2) {'
  );
  output = output.replaceAll(/for\s*\(\s*(?:int|char)\s+(\w+)\s*=/g, 'for (let $1 =');
  output = output.replaceAll(
    /\b(?:final\s+)?(?:StringBuilder|String|int|char)\s+(\w+)\s*=/g,
    'let $1 ='
  );
  output = output.replaceAll(
    /\b(?:final\s+)?(?:StringBuilder|String|int|char)\s+(\w+)\s*;/g,
    'let $1;'
  );
  output = output.replaceAll(/\((?:char|int|long|byte|short)\)\s*/g, '');
  output = output.replaceAll(
    /\b(\w+)\s*-\s*'([^'\\])'/g,
    (_match, name: string, literal: string) =>
      `${name}.codePointAt(0) - ${(literal.codePointAt(0) ?? 0).toString()}`
  );
  output = output.replaceAll('.length()', '.length');
  output = output.replaceAll(/\bString\.format\s*\(/g, 'javaStringFormat(');
  return output;
}

function translateMethod(source: string, name: string): string {
  const method = extractMethod(source, name);
  const header =
    /^(?:(?:private|public|protected)\s+)?static\s+[\w<>[\]]+\s+(\w+)\s*\(([^)]*)\)\s*\{/.exec(
      method
    );
  const methodName = header?.[1];
  const rawParams = header?.[2];
  if (!header || !methodName || rawParams === undefined) {
    throw new Error(`Unsupported Java method header: ${name}`);
  }
  const params = rawParams
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(header[0].length - 1);
  return `function ${methodName}(${params}) ${translateJava(body)}`;
}

class StringBuilder {
  private readonly chunks: string[] = [];

  constructor(initial?: number | string) {
    if (typeof initial === 'string') this.chunks.push(initial);
  }

  append(value: unknown): this {
    if (typeof value === 'number') {
      this.chunks.push(String.fromCodePoint(value));
    } else {
      this.chunks.push(String(value));
    }
    return this;
  }

  get length(): number {
    return this.chunks.join('').length;
  }

  toString(): string {
    return this.chunks.join('');
  }
}

class NumberFormatException extends Error {}

const Long = {
  decode(input: string): { longValue(): number } {
    if (!/^0x[0-9a-fA-F]+$/.test(input)) {
      throw new NumberFormatException(`For input string: "${input}"`);
    }
    const value = Number.parseInt(input.slice(2), 16);
    return { longValue: () => value };
  },
};

function javaStringFormat(format: string, value: number | string): string {
  if (format !== '%02X') throw new Error(`Unsupported String.format template: ${format}`);
  const code = typeof value === 'number' ? value : (value.codePointAt(0) ?? 0);
  return code.toString(16).toUpperCase().padStart(2, '0');
}

const KeyHandler = {
  getCodeFromTermcap: (..._args: unknown[]) => null as string | null,
};

type DcsRunner = (
  stringBuilder: typeof StringBuilder,
  long: typeof Long,
  stringFormat: typeof javaStringFormat,
  keyHandler: typeof KeyHandler,
  client: {
    logError(tag: string, message: string): void;
    logWarn(tag: string, message: string): void;
  },
  session: { write(data: string): void },
  isDecsetInternalBitSet: (bit: number) => boolean,
  cursorKeysBit: number,
  keypadBit: number,
  logTag: string,
  dcs: string
) => void;

function optionalMethod(source: string, name: string): string {
  return /\bstatic\s+[\w<>[\]]+\s+/.test(source) && source.includes(`${name}(`)
    ? translateMethod(source, name)
    : '';
}

function createRunner(): DcsRunner {
  const program = [
    optionalMethod(emulatorSource, 'hexDigitValue'),
    optionalMethod(emulatorSource, 'decodeHexString'),
    translateJava(extractLoop(emulatorSource)),
  ].join('\n');
  return new Function(
    'StringBuilder',
    'Long',
    'javaStringFormat',
    'KeyHandler',
    'mClient',
    'mSession',
    'isDecsetInternalBitSet',
    'DECSET_BIT_APPLICATION_CURSOR_KEYS',
    'DECSET_BIT_APPLICATION_KEYPAD',
    'LOG_TAG',
    'dcs',
    `'use strict';\n${program}`
  ) as DcsRunner;
}

function runDcsQuery(dcs: string) {
  const writes: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const runner = createRunner();
  runner(
    StringBuilder,
    Long,
    javaStringFormat,
    KeyHandler,
    {
      logError: (_tag, message) => {
        errors.push(message);
      },
      logWarn: (_tag, message) => {
        warnings.push(message);
      },
    },
    {
      write: data => {
        writes.push(data);
      },
    },
    () => false,
    0,
    0,
    'TerminalEmulator',
    dcs
  );
  return { writes, errors, warnings };
}

describe('TerminalEmulator DCS +q decoding', () => {
  it('skips malformed XTGETTCAP hex without throwing or writing a response', () => {
    for (const input of ['ZZ', '+1', '-1', '\u0001\u0002', '\u00E9\u00E9', '0g', '5']) {
      const result = runDcsQuery(`+q${input}`);
      expect(result.writes).toEqual([]);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it('continues after a malformed part and responds to later valid parts', () => {
    const result = runDcsQuery('+qZZ;544e');
    expect(result.writes).toEqual(['\u001BP1+r544e=787465726D\u001B\\']);
    expect(result.errors).toHaveLength(1);
  });

  it('preserves valid uppercase and lowercase XTGETTCAP responses', () => {
    expect(runDcsQuery('+q544E').writes).toEqual(['\u001BP1+r544E=787465726D\u001B\\']);
    expect(runDcsQuery('+q436f').writes).toEqual(['\u001BP1+r436f=323536\u001B\\']);
    expect(runDcsQuery('+q7879').writes).toEqual(['\u001BP0+r7879\u001B\\']);
    expect(runDcsQuery('+q436f;7879').writes).toEqual([
      '\u001BP1+r436f=323536\u001B\\',
      '\u001BP0+r7879\u001B\\',
    ]);
  });
});
