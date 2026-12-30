/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, max-params, no-bitwise, no-continue, no-new-func, no-plusplus, typescript/no-implied-eval, unicorn/prefer-code-point -- vitest-only behavior check that interprets the Android IME commit path under Node */
/* oxlint-disable unicorn/number-literal-case -- Java-style hex literals are normalized lowercase by the formatter */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const viewSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/view/TerminalView.java', import.meta.url),
    'utf8'
  )
);
const sessionSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalSession.java', import.meta.url),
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
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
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
    if (ch === '{') {
      depth++;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
  }
  throw new Error('Unbalanced braces in Java source');
}

function extractMethod(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:(?:public|private|protected)\\s+)?(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`Missing Java method: ${name}`);
  }
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function replaceCharLiterals(source: string): string {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === '"') {
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      let value = 0;
      if (source[end] === '\\') {
        const escape = source[end + 1];
        const escapeValues: Record<string, number> = {
          n: 10,
          r: 13,
          t: 9,
          b: 8,
          f: 12,
          '\\': 92,
          "'": 39,
        };
        value = escapeValues[escape ?? ''] ?? escape?.charCodeAt(0) ?? 0;
        end += 2;
      } else {
        value = source.codePointAt(end) ?? 0;
        end += value > 0xffff ? 2 : 1;
      }
      if (source[end] !== "'") {
        throw new Error(`Unsupported Java char literal at ${i}`);
      }
      result += String(value);
      i = end + 1;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

function translateJava(code: string): string {
  let output = replaceCharLiterals(code);
  output = output.replaceAll(/\bnew byte\[([^\]]+)\]/g, 'new Uint8Array($1)');
  output = output.replaceAll(/\bnew int\[([^\]]+)\]/g, 'new Array($1).fill(0)');
  output = output.replaceAll(/\b(?:final\s+)?int\[\]\s+(\w+)\s*=/g, 'let $1 =');
  output = output.replaceAll(/\b(?:final\s+)?(?:int|boolean|char)\s+(\w+)\s*=/g, 'let $1 =');
  output = output.replaceAll(/\b(?:final\s+)?(?:int|boolean|char)\s+(\w+)\s*;/g, 'let $1;');
  output = output.replaceAll(/\(byte\)\s*/g, '');
  output = output.replaceAll('.length()', '.length');
  output = output.replaceAll('.charAt(', '.charCodeAt(');
  output = output.replaceAll(/\s==\s/g, ' === ');
  output = output.replaceAll(/\s!=\s/g, ' !== ');
  return output;
}

function compileMethod(source: string, javaName: string, jsName: string): string {
  const method = extractMethod(source, javaName);
  const header = /\(([^)]*)\)\s*\{/.exec(method);
  if (!header) {
    throw new Error(`Unsupported Java method header: ${javaName}`);
  }
  const params = (header[1] ?? '')
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  return `function ${jsName}(${params}) ${translateJava(body)}`;
}

const characterHelper = {
  isHighSurrogate(codeUnit: number): boolean {
    return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
  },
  toCodePoint(high: number, low: number): number {
    return ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
  },
  toUpperCase(codePoint: number): number {
    return String.fromCodePoint(codePoint).toUpperCase().codePointAt(0) ?? codePoint;
  },
};

const emulatorHelper = { UNICODE_REPLACEMENT_CHAR: 0xfffd };

type SessionImplementation = {
  writeCodePoint: (prependEscape: boolean, codePoint: number) => void;
  writeCodePoints: (prependEscape: boolean, codePoints: number[], count: number) => void;
  getBatchBufferSize: () => number;
};

type ClientApi = {
  state: ClientState;
  calls: CodePointCall[];
  readShiftKey: () => boolean;
  readControlKey: () => boolean;
  readAltKey: () => boolean;
  onCodePoint: (codePoint: number, controlDown: boolean) => boolean;
  logInfo: () => void;
};

type SessionApi = {
  writeCodePoint: (prependEscape: boolean, codePoint: number) => void;
  writeCodePoints: (prependEscape: boolean, codePoints: number[], count: number) => void;
};

type EmulatorApi = {
  state: { blinkStates: boolean[] };
  setCursorBlinkState: (value: boolean) => void;
};

type SendTextFactory = (
  Character: typeof characterHelper,
  TerminalEmulator: typeof emulatorHelper
) => (
  client: ClientApi,
  session: SessionApi,
  emulator: EmulatorApi,
  stopTextSelectionMode: () => void
) => (text: string) => void;

type InputCodePointFactory = (
  Character: typeof characterHelper,
  TerminalEmulator: typeof emulatorHelper
) => (
  client: ClientApi,
  session: SessionApi,
  emulator: EmulatorApi
) => (codePoint: number, controlDownFromEvent: boolean, leftAltDownFromEvent: boolean) => void;

// oxlint-disable-next-line typescript/no-unsafe-call -- Function constructor returns untyped until asserted below
const sessionModule = new Function(
  `
  class IllegalArgumentException extends Error {
    constructor(message) {
      super(message);
      this.name = 'IllegalArgumentException';
    }
  }
  ${
    sessionSource.includes('validateCodePoint')
      ? compileMethod(sessionSource, 'validateCodePoint', 'validateCodePoint')
      : ''
  }
  ${
    sessionSource.includes('encodeCodePoint')
      ? compileMethod(sessionSource, 'encodeCodePoint', 'encodeCodePoint')
      : ''
  }
  return function createSession(write) {
    const mUtf8InputBuffer = new Uint8Array(5);
    let mUtf8InputBatchBuffer = new Uint8Array(0);
    ${compileMethod(sessionSource, 'writeCodePoint', 'writeCodePoint')}
    ${
      sessionSource.includes('writeCodePoints')
        ? compileMethod(sessionSource, 'writeCodePoints', 'writeCodePoints')
        : ''
    }
    return {
      writeCodePoint${sessionSource.includes('writeCodePoints') ? ', writeCodePoints' : ''},
      getBatchBufferSize: () => mUtf8InputBatchBuffer.length,
    };
  };
`
)() as (write: (data: Uint8Array, offset: number, count: number) => void) => SessionImplementation;

const sendTextFactory = new Function(
  'Character',
  'TerminalEmulator',
  `
  ${viewSource.includes('mapCodePoint') ? compileMethod(viewSource, 'mapCodePoint', 'mapCodePoint') : ''}
  return function createSendText(mClient, mTermSession, mEmulator, stopTextSelectionMode) {
    const TERMINAL_VIEW_KEY_LOGGING_ENABLED = false;
    const LOG_TAG = 'TerminalView';
    ${compileMethod(viewSource, 'inputCodePoint', 'inputCodePoint')}
    ${compileMethod(viewSource, 'sendTextToTerminal', 'sendText')}
    return sendText;
  };
`
) as SendTextFactory;

const inputCodePointFactory = new Function(
  'Character',
  'TerminalEmulator',
  `
  ${viewSource.includes('mapCodePoint') ? compileMethod(viewSource, 'mapCodePoint', 'mapCodePoint') : ''}
  return function createInputCodePoint(mClient, mTermSession, mEmulator) {
    const TERMINAL_VIEW_KEY_LOGGING_ENABLED = false;
    const LOG_TAG = 'TerminalView';
    ${compileMethod(viewSource, 'inputCodePoint', 'inputCodePoint')}
    return inputCodePoint;
  };
`
) as InputCodePointFactory;

type ClientState = {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  consumed: Set<number>;
};

type CodePointCall = { codePoint: number; controlDown: boolean };

function createClient(overrides: Partial<ClientState> = {}) {
  const state: ClientState = {
    shift: false,
    ctrl: false,
    alt: false,
    consumed: new Set<number>(),
    ...overrides,
  };
  const calls: CodePointCall[] = [];
  return {
    state,
    calls,
    readShiftKey: () => state.shift,
    readControlKey: () => state.ctrl,
    readAltKey: () => state.alt,
    onCodePoint: (codePoint: number, controlDown: boolean) => {
      calls.push({ codePoint, controlDown });
      return state.consumed.has(codePoint);
    },
    logInfo: () => undefined,
  };
}

function createSessionHarness() {
  const writes: number[][] = [];
  const counts = { writeCodePoint: 0, writeCodePoints: 0 };
  const implementation = sessionModule((data: Uint8Array, offset: number, count: number) => {
    const chunks: number[] = [];
    for (let index = offset; index < offset + count; index++) {
      const byte = data[index];
      if (byte !== undefined) {
        chunks.push(byte);
      }
    }
    writes.push(chunks);
  });
  const session = {
    writeCodePoint: (prependEscape: boolean, codePoint: number) => {
      counts.writeCodePoint++;
      implementation.writeCodePoint(prependEscape, codePoint);
    },
    writeCodePoints: (prependEscape: boolean, codePoints: number[], count: number) => {
      counts.writeCodePoints++;
      implementation.writeCodePoints(prependEscape, codePoints, count);
    },
  };
  return { session, implementation, writes, counts };
}

function createEmulator() {
  const state = { blinkStates: [] as boolean[] };
  return {
    state,
    setCursorBlinkState: (value: boolean) => {
      state.blinkStates.push(value);
    },
  };
}

function utf8Bytes(text: string): number[] {
  return [...new TextEncoder().encode(text)];
}

function createViewHarness(overrides: Partial<ClientState> = {}) {
  const client = createClient(overrides);
  const session = createSessionHarness();
  const emulator = createEmulator();
  const stopCalls = { count: 0 };
  const sendText = sendTextFactory(characterHelper, emulatorHelper)(
    client,
    session.session,
    emulator,
    () => {
      stopCalls.count++;
    }
  );
  return { client, session, emulator, stopCalls, sendText };
}

describe('Android TerminalView IME commit batching', () => {
  it('writes a long multi-character commit once with unchanged UTF-8 bytes', () => {
    const text = 'a€😀'.repeat(300);
    const harness = createViewHarness();
    harness.sendText(text);

    expect(harness.session.writes).toEqual([utf8Bytes(text)]);
    expect(harness.session.counts.writeCodePoints).toBe(1);
    expect(harness.session.counts.writeCodePoint).toBe(0);
    expect(harness.client.calls).toHaveLength(900);
    expect(harness.client.calls.every(call => !call.controlDown)).toBe(true);
  });

  it('chunks very large commits into bounded batches with unchanged UTF-8 bytes', () => {
    const text = 'a'.repeat(1024) + '€😀'.repeat(1000);
    const harness = createViewHarness();
    harness.sendText(text);

    expect(harness.session.writes.length).toBeGreaterThan(1);
    expect(harness.session.writes.flat()).toEqual(utf8Bytes(text));
    expect(harness.session.counts.writeCodePoints).toBe(3);
    expect(harness.session.counts.writeCodePoint).toBe(0);
    expect(harness.client.calls).toHaveLength(3024);
  });

  const byteCases: {
    name: string;
    text: string;
    overrides: Partial<ClientState>;
    expected: number[];
  }[] = [
    {
      name: 'multi-byte UTF-8 characters',
      text: 'Hello, 世界',
      overrides: {},
      expected: utf8Bytes('Hello, 世界'),
    },
    {
      name: 'surrogate pairs and a trailing high surrogate replacement',
      text: 'a😀b\uD83D',
      overrides: {},
      expected: utf8Bytes('a😀b\uFFFD'),
    },
    {
      name: 'newline remapped to carriage return',
      text: 'x\ny',
      overrides: {},
      expected: [120, 13, 121],
    },
    {
      name: 'control characters remapped to terminal control keys',
      text: '\u0001\u001C\u001D\u001E\u001F',
      overrides: {},
      expected: [1, 28, 29, 30, 31],
    },
    { name: 'escape stays unchanged', text: '\u001B', overrides: {}, expected: [27] },
    {
      name: 'shift uppercases before encoding',
      text: 'abc',
      overrides: { shift: true },
      expected: utf8Bytes('ABC'),
    },
    {
      name: 'alt prefixes every code point with escape',
      text: 'aé😀',
      overrides: { alt: true },
      expected: [27, ...utf8Bytes('a'), 27, ...utf8Bytes('é'), 27, ...utf8Bytes('😀')],
    },
    {
      name: 'control-key mapping applies after onCodePoint',
      text: 'a8/ ',
      overrides: { ctrl: true },
      expected: [1, 127, 31, 0],
    },
    {
      name: 'Bluetooth modifier characters are remapped',
      text: '\u02DC\u02CB\u02C6',
      overrides: {},
      expected: utf8Bytes('~`^'),
    },
  ];

  it.each(byteCases)('preserves output bytes for $name', ({ text, overrides, expected }) => {
    const harness = createViewHarness(overrides);
    harness.sendText(text);
    expect(harness.session.writes).toEqual([expected]);
    expect(harness.session.counts.writeCodePoints).toBe(1);
    expect(harness.session.counts.writeCodePoint).toBe(0);
  });

  it('calls onCodePoint per code point before mapping and skips consumed ones', () => {
    const harness = createViewHarness({ ctrl: true, consumed: new Set([98]) });
    harness.sendText('abc');

    expect(harness.client.calls).toEqual([
      { codePoint: 97, controlDown: true },
      { codePoint: 98, controlDown: true },
      { codePoint: 99, controlDown: true },
    ]);
    expect(harness.session.writes).toEqual([[1, 3]]);
    expect(harness.session.counts.writeCodePoints).toBe(1);
    expect(harness.session.counts.writeCodePoint).toBe(0);
  });

  it('emits no write when every code point is consumed or the commit is empty', () => {
    const consumed = createViewHarness({ consumed: new Set([97, 98, 99]) });
    consumed.sendText('abc');
    expect(consumed.client.calls).toHaveLength(3);
    expect(consumed.session.writes).toEqual([]);
    expect(consumed.session.counts).toEqual({ writeCodePoint: 0, writeCodePoints: 0 });

    const empty = createViewHarness();
    empty.sendText('');
    expect(empty.client.calls).toEqual([]);
    expect(empty.session.writes).toEqual([]);
    expect(empty.session.counts).toEqual({ writeCodePoint: 0, writeCodePoints: 0 });
  });

  it('keeps single-code-point inputCodePoint behavior', () => {
    const harness = createSessionHarness();
    const client = createClient({ ctrl: true });
    const emulator = createEmulator();
    const inputCodePoint = inputCodePointFactory(characterHelper, emulatorHelper)(
      client,
      harness.session,
      emulator
    );

    inputCodePoint(98, false, false);
    expect(harness.writes).toEqual([[2]]);
    expect(client.calls.at(-1)).toEqual({ codePoint: 98, controlDown: true });

    client.state.ctrl = false;
    inputCodePoint(98, false, true);
    expect(harness.writes.at(-1)).toEqual([27, 98]);

    client.state.consumed.add(98);
    inputCodePoint(98, false, false);
    expect(harness.writes).toHaveLength(2);
    expect(harness.counts.writeCodePoint).toBe(2);
    expect(harness.counts.writeCodePoints).toBe(0);
  });
});

describe('Android TerminalSession writeCodePoint and writeCodePoints', () => {
  it('encodes every UTF-8 length boundary and rejects invalid single code points', () => {
    const { session, writes } = createSessionHarness();
    const boundaries = [0x7f, 0x80, 0x7ff, 0x800, 0xffff, 0x10000, 0x10ffff];

    for (const codePoint of boundaries) {
      session.writeCodePoint(false, codePoint);
      expect(writes.at(-1)).toEqual(utf8Bytes(String.fromCodePoint(codePoint)));
    }

    session.writeCodePoint(true, 0x41);
    expect(writes.at(-1)).toEqual([27, 65]);

    expect(() => {
      session.writeCodePoint(false, 0xd800);
    }).toThrow(/Invalid code point/);
    expect(() => {
      session.writeCodePoint(false, 0x110000);
    }).toThrow(/Invalid code point/);
  });

  it('encodes a batch into one write and performs no write for a zero count', () => {
    const { session, writes } = createSessionHarness();
    const codePoints = [0x41, 0xe9, 0x20ac, 0x1f600, 0x10ffff];
    session.writeCodePoints(false, codePoints, codePoints.length);
    expect(writes).toEqual([
      codePoints.flatMap(codePoint => utf8Bytes(String.fromCodePoint(codePoint))),
    ]);

    session.writeCodePoints(true, [0x41, 0x1f600], 2);
    expect(writes.at(-1)).toEqual([27, 65, 27, ...utf8Bytes('😀')]);

    session.writeCodePoints(false, [0xd800], 0);
    session.writeCodePoints(false, [], 0);
    expect(writes).toHaveLength(2);
  });

  it('rejects an invalid code point in a batch without writing', () => {
    const { session, writes } = createSessionHarness();
    expect(() => {
      session.writeCodePoints(false, [0x41, 0xd800], 2);
    }).toThrow(/Invalid code point/);
    expect(writes).toEqual([]);
  });

  it('chunks batches larger than the fixed buffer and still rejects late invalid code points atomically', () => {
    const { session, writes, implementation } = createSessionHarness();
    const codePoints = Array.from({ length: 2000 }, (_, index) => 0x41 + (index % 26));
    session.writeCodePoints(false, codePoints, codePoints.length);

    expect(writes.length).toBeGreaterThan(1);
    expect(writes.every(write => write.length <= 5120)).toBe(true);
    expect(implementation.getBatchBufferSize()).toBe(5120);
    expect(writes.flat()).toEqual(
      codePoints.flatMap(codePoint => utf8Bytes(String.fromCodePoint(codePoint)))
    );

    const before = writes.length;
    expect(() => {
      session.writeCodePoints(false, [...codePoints, 0xd800], codePoints.length + 1);
    }).toThrow(/Invalid code point/);
    expect(writes).toHaveLength(before);
    expect(implementation.getBatchBufferSize()).toBe(5120);
  });
});
