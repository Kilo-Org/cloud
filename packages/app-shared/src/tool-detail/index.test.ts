import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildToolDetail,
  buildToolDetailSummary,
  clearToolDetailCache,
  formatToolDetailOutput,
  readToolDiagnostics,
  readToolPartDiagnostics,
  resolveFileToolPath,
} from './index';
import type { ToolPart } from '../opencode';

type ToolState = ToolPart['state'];

function pending(input: Record<string, unknown>): ToolState {
  return { status: 'pending', input, raw: '' };
}

function completed(input: Record<string, unknown>, output: string): ToolState {
  return {
    status: 'completed',
    input,
    output,
    title: '',
    metadata: {},
    time: { start: 0, end: 1 },
  };
}

function errored(input: Record<string, unknown>, error: string): ToolState {
  return { status: 'error', input, error, time: { start: 0, end: 1 } };
}

function detail(tool: string, state: ToolState, options?: { valueMaxLength?: number }) {
  return buildToolDetail({ tool, state }, options);
}

describe('buildToolDetail name resolution', () => {
  it('names an unknown mcp tool as server/tool', () => {
    const result = detail(
      'mcp',
      pending({ server_name: 'other-server', tool_name: 'do_thing', arguments: { query: 'hello' } })
    );

    expect(result.name).toBe('other-server/do_thing');
    expect(result.arguments).toEqual({ query: 'hello' });
    expect(result.summary).toBe('hello');
  });

  it('falls back to mcp when the envelope is incomplete', () => {
    const result = detail('mcp', pending({ server_name: 'other-server' }));

    expect(result.name).toBe('mcp');
  });

  it('does not summarize the incomplete mcp envelope', () => {
    // The envelope names the call; it is not the payload. An incomplete
    // envelope must not surface as `server_name=github` in place of `mcp`.
    const result = detail('mcp', pending({ server_name: 'github' }));

    expect(result.name).toBe('mcp');
    expect(result.summary).toBeUndefined();
  });

  it('falls back to the raw input when mcp arguments is not a record', () => {
    const input = { server_name: 'other-server', tool_name: 'do_thing', arguments: 'nope' };
    const result = detail('mcp', pending(input));

    expect(result.name).toBe('other-server/do_thing');
    expect(result.arguments).toEqual(input);
  });

  it('preserves raw names for unknown direct tool ids', () => {
    expect(detail('unrecognized_tool', pending({})).name).toBe('unrecognized_tool');
  });
});

describe('buildToolDetail summary', () => {
  it('uses the label-key order and appends one key=value for the first other scalar', () => {
    const result = detail(
      'lookup',
      pending({
        description: 'Find matching records',
        query: 'other label',
        nested: {},
        count: 0,
        verbose: false,
      })
    );

    expect(result.summary).toBe('Find matching records · count=0');
  });

  it('prefers the label key order over insertion order', () => {
    const result = detail('lookup', pending({ name: 'z', description: 'a' }));

    expect(result.summary).toBe('a');
  });

  it('falls back to the first scalar key=value', () => {
    const result = detail('lookup', pending({ count: 5, verbose: true }));

    expect(result.summary).toBe('count=5');
  });

  it('collapses whitespace runs and trims the summary', () => {
    const result = detail('lookup', pending({ description: '  Find   matching\nrecords  ' }));

    expect(result.summary).toBe('Find matching records');
  });

  it('has no summary without a label or scalar', () => {
    const result = detail('lookup', pending({ nested: { a: 1 }, empty: '   ' }));

    expect(result.summary).toBeUndefined();
  });
});

describe('buildToolDetail question fields', () => {
  it('emits header, question and options rows per question', () => {
    const result = detail(
      'question',
      pending({
        questions: [
          {
            header: 'Pick one',
            question: 'Which one?',
            options: [
              { label: 'Alpha', description: 'first choice' },
              { label: 'Beta', description: '' },
              { label: 'Gamma' },
            ],
          },
        ],
      })
    );

    expect(result.summary).toBe('Which one?');
    expect(result.fields).toEqual([
      { key: 'header', value: 'Pick one' },
      { key: 'question', value: 'Which one?' },
      { key: 'options', value: 'Alpha — first choice\nBeta\nGamma' },
    ]);
  });

  it('numbers each question field so two questions cannot be confused', () => {
    const result = detail(
      'question',
      pending({
        questions: [
          {
            header: 'Pick one',
            question: 'Which one?',
            options: [{ label: 'Alpha', description: 'first choice' }, { label: 'Beta' }],
          },
          {
            header: 'Pick two',
            question: 'Which two?',
            options: [{ label: 'Gamma' }],
          },
        ],
      })
    );

    expect(result.fields).toEqual([
      { key: 'header 1', value: 'Pick one' },
      { key: 'question 1', value: 'Which one?' },
      { key: 'options 1', value: 'Alpha — first choice\nBeta' },
      { key: 'header 2', value: 'Pick two' },
      { key: 'question 2', value: 'Which two?' },
      { key: 'options 2', value: 'Gamma' },
    ]);
  });

  it('omits an empty header and handles the input.question string shape', () => {
    const result = detail(
      'question',
      pending({ question: 'Pick a color', options: [{ label: 'Red' }] })
    );

    expect(result.summary).toBe('Pick a color');
    expect(result.fields).toEqual([
      { key: 'question', value: 'Pick a color' },
      { key: 'options', value: 'Red' },
    ]);
  });

  it('omits a blank question instead of emitting an empty row', () => {
    const result = detail(
      'question',
      pending({
        questions: [
          { header: 'Pick one', question: '   ' },
          { header: 'Pick two', question: 'Which two?' },
        ],
      })
    );

    expect(result.fields).toEqual([
      { key: 'header 1', value: 'Pick one' },
      { key: 'header 2', value: 'Pick two' },
      { key: 'question 2', value: 'Which two?' },
    ]);
  });

  it('drops a blank bare question and keeps its options', () => {
    const result = detail(
      'question',
      pending({ question: '', options: [{ label: 'Red', description: 'the color' }] })
    );

    expect(result.fields).toEqual([{ key: 'options', value: 'Red — the color' }]);
  });
});

describe('buildToolDetail fields', () => {
  it('renders nested objects as indented JSON', () => {
    const result = detail('custom', pending({ nested: { a: 1 } }));

    expect(result.fields).toEqual([{ key: 'nested', value: '{\n  "a": 1\n}' }]);
  });

  it('caps every value at valueMaxLength with a trailing ellipsis', () => {
    const result = detail('custom', pending({ big: 'abcdefghij' }), { valueMaxLength: 4 });

    expect(result.fields).toEqual([{ key: 'big', value: 'abcd…' }]);
  });

  it('leaves a value at the cap unchanged', () => {
    const result = detail('custom', pending({ big: 'abcd' }), { valueMaxLength: 4 });

    expect(result.fields).toEqual([{ key: 'big', value: 'abcd' }]);
  });
});

describe('buildToolDetail empty projection fallback', () => {
  it('falls back to the raw envelope when the mcp arguments record is empty', () => {
    const result = detail(
      'mcp',
      completed({ server_name: 'filesystem', tool_name: 'read_file', arguments: {} }, '')
    );

    expect(result.arguments).toEqual({});
    expect(result.fields).toEqual([
      { key: 'server_name', value: 'filesystem' },
      { key: 'tool_name', value: 'read_file' },
      { key: 'arguments', value: '{}' },
    ]);
  });

  it('falls back to the raw input when question has an empty questions array', () => {
    const result = detail('question', completed({ questions: [] }, ''));

    expect(result.fields).toEqual([{ key: 'questions', value: '[]' }]);
  });

  it('keeps an empty projection for empty input', () => {
    const result = detail('custom', completed({}, ''));

    expect(result.fields).toEqual([]);
  });

  it('does not fall back to a blank raw value', () => {
    // A fallback row with an empty value would still read as a blank sheet, so
    // the raw fallback only keeps values that project something.
    const result = detail('question', completed({ question: '   ' }, ''));

    expect(result.fields).toEqual([]);
  });

  it('does not fall back when the projection produced fields', () => {
    const result = detail(
      'mcp',
      completed({ server_name: 's', tool_name: 't', arguments: { query: 'hi' } }, '')
    );

    expect(result.fields).toEqual([{ key: 'query', value: 'hi' }]);
  });
});

describe('buildToolDetailSummary', () => {
  it('returns the same name and summary as buildToolDetail', () => {
    const part = {
      tool: 'lookup',
      state: pending({ description: 'Find matching records', count: 0 }),
    };
    const full = detail('lookup', part.state);

    expect(buildToolDetailSummary(part)).toEqual({
      name: full.name,
      summary: full.summary,
      nameIsLabel: false,
    });
    expect(full.name).toBe('lookup');
    expect(full.summary).toBe('Find matching records · count=0');
  });

  it('uses the question text for a question part', () => {
    const part = {
      tool: 'question',
      state: pending({ questions: [{ question: 'Which one?' }] }),
    };

    expect(buildToolDetailSummary(part)).toEqual({
      name: 'question',
      summary: 'Which one?',
      nameIsLabel: false,
    });
  });

  it('treats a server/tool id as an identifier', () => {
    expect(buildToolDetailSummary({ tool: 'mcp', state: pending({}) }).nameIsLabel).toBe(false);
    expect(
      buildToolDetailSummary({
        tool: 'mcp',
        state: pending({ server_name: 'filesystem', tool_name: 'read_file' }),
      })
    ).toEqual({ name: 'filesystem/read_file', nameIsLabel: false });
  });

  it('bounds the summary of a huge string argument', () => {
    // The row truncates the summary to 60 characters; the projection must not
    // regex-scan a multi-hundred-KB argument on every render.
    const result = detail('lookup', pending({ content: 'a'.repeat(100_000) }));

    expect(result.summary).toBe(`content=${'a'.repeat(200)}`);
  });

  it('does not parse or pretty-print the completed output', () => {
    const output = '{"b":2}';
    const part = { tool: 'lookup', state: completed({ a: 1 }, output) };
    const parse = vi.spyOn(JSON, 'parse');

    try {
      expect(buildToolDetailSummary(part)).toEqual({
        name: 'lookup',
        summary: 'a=1',
        nameIsLabel: false,
      });
      expect(parse.mock.calls.some(([text]) => text === output)).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('formatToolDetailOutput', () => {
  it('pretty-prints a JSON object', () => {
    expect(formatToolDetailOutput('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', isJson: true });
  });

  it('pretty-prints a JSON array', () => {
    expect(formatToolDetailOutput('[1,2]')).toEqual({ text: '[\n  1,\n  2\n]', isJson: true });
  });

  it('returns non-JSON text raw', () => {
    expect(formatToolDetailOutput('not json')).toEqual({ text: 'not json', isJson: false });
  });

  it('returns a JSON scalar raw', () => {
    expect(formatToolDetailOutput('123')).toEqual({ text: '123', isJson: false });
  });

  it('returns pretty text over the size cap raw', () => {
    const raw = JSON.stringify({ s: 'x'.repeat(25000) });
    expect(formatToolDetailOutput(raw)).toEqual({ text: raw, isJson: false });
  });

  it('discards an oversized payload before parsing it', () => {
    // `buildToolDetail` runs on every render of the open sheet, so an oversized
    // result must not pay the parse, the regex scan and the re-stringify only to
    // fail the size cap afterwards.
    const raw = JSON.stringify({ s: 'x'.repeat(25000) });
    const parse = vi.spyOn(JSON, 'parse');

    try {
      expect(formatToolDetailOutput(raw)).toEqual({ text: raw, isJson: false });
      expect(parse.mock.calls.some(([text]) => text === raw)).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it('ignores digit runs inside a string when guarding number literals', () => {
    const raw = '{"a":"12345678901234567890"}';

    expect(formatToolDetailOutput(raw)).toEqual({
      text: '{\n  "a": "12345678901234567890"\n}',
      isJson: true,
    });
  });

  it('returns a number literal that cannot round-trip raw', () => {
    const raw = '{"id":12345678901234567890}';
    expect(formatToolDetailOutput(raw)).toEqual({ text: raw, isJson: false });
  });

  it('keeps a number literal that round-trips pretty-printed', () => {
    expect(formatToolDetailOutput('{"id":42}')).toEqual({ text: '{\n  "id": 42\n}', isJson: true });
  });
});

describe('buildToolDetail output and error', () => {
  it('formats completed output', () => {
    const result = detail('custom', completed({ a: 1 }, '{"b":2}'));

    expect(result.output).toEqual({ text: '{\n  "b": 2\n}', isJson: true });
  });

  it('has no output when completed output is blank', () => {
    const result = detail('custom', completed({ a: 1 }, '   '));

    expect(result.output).toBeUndefined();
  });

  it('caps an oversized error', () => {
    const result = detail('custom', errored({ a: 1 }, 'e'.repeat(1_000_000)));
    expect(result.error).toBe(`${'e'.repeat(4000)}…`);
  });

  it('surfaces the error state', () => {
    const result = detail('custom', errored({ a: 1 }, 'boom'));

    expect(result.status).toBe('error');
    expect(result.error).toBe('boom');
    expect(result.output).toBeUndefined();
  });

  it('has no error on a completed part', () => {
    const result = detail('custom', completed({ a: 1 }, 'done'));

    expect(result.error).toBeUndefined();
  });

  it('returns an empty projection for empty input', () => {
    const result = detail('custom', pending({}));

    expect(result).toEqual({
      status: 'pending',
      name: 'custom',
      arguments: {},
      fields: [],
    });
  });
});

function capValue(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

function parseCount(parse: { mock: { calls: readonly unknown[][] } }, text: string): number {
  return parse.mock.calls.filter(call => call[0] === text).length;
}

describe('buildToolDetail bounded field serialization', () => {
  afterEach(() => {
    clearToolDetailCache();
    vi.restoreAllMocks();
  });

  it('matches capValue(JSON.stringify(value, null, 2), maxLength) for JSON edge cases', () => {
    const values: unknown[] = [
      {},
      [],
      { s: 'line\n\t"quote"\\ \u0000 \u001f' },
      { emoji: '\uD83D\uDE00', loneHigh: '\uD800', loneLow: '\uDC00' },
      { a: 1, skip: undefined, fn: () => 1, sym: Symbol('x') },
      [1, undefined, () => 1, Symbol('x'), NaN, Infinity, -Infinity, -0],
      [new Number(3), new String('s'), new Boolean(true)],
      { nested: { a: [1, { b: 'two' }] } },
      { when: new Date(0) },
      { toJSON: () => ({ replaced: true }) },
      { keep: 1, drop: { toJSON: () => undefined } },
    ];

    for (const value of values) {
      const full = JSON.stringify(value, null, 2) as string;
      const caps = new Set([0, 1, 2, Math.max(0, full.length - 1), full.length, full.length + 1]);
      for (const maxLength of caps) {
        clearToolDetailCache();
        const result = detail('custom', pending({ value }), { valueMaxLength: maxLength });
        const field = result.fields.find(entry => entry.key === 'value');

        expect(field?.value, `maxLength=${maxLength} for ${full}`).toBe(capValue(full, maxLength));
      }
    }
  });

  it('stops scanning a large unescaped string once the cap is exceeded', () => {
    const value = { text: 'a'.repeat(200_000) };
    const full = JSON.stringify(value, null, 2);
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');

    const result = detail('custom', pending({ value }), { valueMaxLength: 200 });
    const field = result.fields.find(entry => entry.key === 'value');

    expect(field?.value).toBe(capValue(full, 200));
    expect(charCodeAt.mock.calls.length).toBeLessThan(1_000);
  });

  it('bounds nested property visits by the display cap', () => {
    const items = Array.from({ length: 5_000 }, (_, index) => ({
      label: `item-${index}`,
      payload: 'x'.repeat(40),
    }));
    let visits = 0;
    const tracked = new Proxy(items, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) visits += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const full = JSON.stringify(items, null, 2);

    const result = detail('custom', pending({ value: tracked }), { valueMaxLength: 400 });
    const field = result.fields.find(entry => entry.key === 'value');

    expect(field?.value).toBe(capValue(full, 400));
    expect(visits).toBeGreaterThan(0);
    expect(visits).toBeLessThan(50);
  });
});

describe('tool detail caching', () => {
  afterEach(() => {
    clearToolDetailCache();
    vi.restoreAllMocks();
  });

  it('parses completed output once for an unchanged state', () => {
    const output = '{"b":2}';
    const state = completed({ a: 1 }, output);
    const parse = vi.spyOn(JSON, 'parse');

    const first = detail('custom', state);
    const second = detail('custom', state);

    expect(parseCount(parse, output)).toBe(1);
    expect(second.output).toEqual(first.output);
  });

  it('recomputes details after clearToolDetailCache()', () => {
    const output = '{"c":3}';
    const state = completed({ a: 1 }, output);
    const parse = vi.spyOn(JSON, 'parse');

    detail('custom', state);
    detail('custom', state);
    expect(parseCount(parse, output)).toBe(1);

    clearToolDetailCache();
    detail('custom', state);
    expect(parseCount(parse, output)).toBe(2);
  });

  it('caches formatted output and clears it with clearToolDetailCache()', () => {
    const raw = '{"d":4}';
    const parse = vi.spyOn(JSON, 'parse');

    const first = formatToolDetailOutput(raw);
    const second = formatToolDetailOutput(raw);
    expect(second).toEqual(first);
    expect(parseCount(parse, raw)).toBe(1);

    clearToolDetailCache();
    formatToolDetailOutput(raw);
    expect(parseCount(parse, raw)).toBe(2);
  });

  it('expires memoized output after the cache TTL', () => {
    let now = 1_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const output = '{"e":5}';
    const state = completed({ a: 1 }, output);
    const parse = vi.spyOn(JSON, 'parse');

    detail('custom', state);
    now += 59_999;
    detail('custom', state);
    expect(parseCount(parse, output)).toBe(1);

    now += 1;
    detail('custom', state);
    expect(parseCount(parse, output)).toBe(2);
    expect(dateNow).toHaveBeenCalled();
  });

  it('evicts the least recently used detail past the cache size bound', () => {
    const states: ToolState[] = [];
    for (let index = 0; index < 65; index += 1) {
      states.push(completed({ index }, `{"i":${index}}`));
    }

    const first = detail('custom', states[0] as ToolState);
    const second = detail('custom', states[1] as ToolState);
    for (let index = 2; index < 64; index += 1) {
      detail('custom', states[index] as ToolState);
    }
    // Touch the oldest entry so the second becomes the least recently used.
    expect(detail('custom', states[0] as ToolState)).toBe(first);
    detail('custom', states[64] as ToolState);

    expect(detail('custom', states[0] as ToolState)).toBe(first);
    expect(detail('custom', states[1] as ToolState)).not.toBe(second);
  });

  it('evicts the least recently used formatted output past the cache size bound', () => {
    const raws = Array.from({ length: 65 }, (_, index) => `{"i":${index}}`);
    const parse = vi.spyOn(JSON, 'parse');

    for (let index = 0; index < 64; index += 1) {
      formatToolDetailOutput(raws[index] as string);
    }
    expect(parseCount(parse, raws[0] as string)).toBe(1);

    formatToolDetailOutput(raws[0] as string);
    formatToolDetailOutput(raws[64] as string);
    formatToolDetailOutput(raws[0] as string);
    formatToolDetailOutput(raws[1] as string);

    expect(parseCount(parse, raws[0] as string)).toBe(1);
    expect(parseCount(parse, raws[1] as string)).toBe(2);
  });

  it('recomputes when the same state object has a new output reference', () => {
    const state = completed({ a: 1 }, '{"v":1}');
    const first = detail('custom', state);

    (state as { output: string }).output = '{"v":2}';
    const second = detail('custom', state);

    expect(first.output?.text).toBe('{\n  "v": 1\n}');
    expect(second.output?.text).toBe('{\n  "v": 2\n}');
  });

  it('reuses a cached detail for compact payloads without re-reading input', () => {
    let reads = 0;
    const input: Record<string, unknown> = {};
    Object.defineProperty(input, 'small', {
      enumerable: true,
      get() {
        reads += 1;
        return 'ok';
      },
    });
    const state = pending(input);

    detail('custom', state);
    const readsAfterFirst = reads;
    detail('custom', state);

    expect(reads).toBe(readsAfterFirst);
  });

  it('does not cache details whose input exceeds the payload budget', () => {
    let reads = 0;
    const input: Record<string, unknown> = {};
    Object.defineProperty(input, 'big', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x'.repeat(10_001);
      },
    });
    const state = pending(input);

    detail('custom', state);
    const readsAfterFirst = reads;
    detail('custom', state);

    expect(reads).toBeGreaterThan(readsAfterFirst);
  });

  it('does not cache details whose completed output exceeds the payload budget', () => {
    let reads = 0;
    const input: Record<string, unknown> = {};
    Object.defineProperty(input, 'small', {
      enumerable: true,
      get() {
        reads += 1;
        return 'ok';
      },
    });
    const state = completed(input, JSON.stringify({ payload: 'y'.repeat(10_001) }));

    detail('custom', state);
    const readsAfterFirst = reads;
    detail('custom', state);

    expect(reads).toBeGreaterThan(readsAfterFirst);
  });
});

describe('readToolDiagnostics', () => {
  it('keeps valid severity-1 entries, caps at three, and truncates long messages', () => {
    const diagnostics = readToolDiagnostics(
      {
        '/workspace/src/a.ts': [
          null,
          { severity: 2, message: 'warning' },
          { severity: 1, message: '  ' },
          { severity: 1, message: '  first  ', range: { start: { line: 1, character: 2 } } },
          { severity: 1, message: 'second', range: { start: { line: -1, character: 2 } } },
          { severity: 1, message: 'x'.repeat(401) },
          { severity: 1, message: 'fourth' },
        ],
      },
      '/workspace/src/a.ts'
    );

    expect(diagnostics).toEqual([
      { severity: 1, message: 'first', range: { start: { line: 1, character: 2 } } },
      { severity: 1, message: 'second' },
      { severity: 1, message: `${'x'.repeat(400)}…` },
    ]);
  });

  it('truncates on a grapheme boundary without splitting emoji sequences', () => {
    const family = '👨‍👩‍👧‍👦';
    const trimmed = readToolDiagnostics(
      { 'src/a.ts': [{ severity: 1, message: `${'a'.repeat(399)}${family}b` }] },
      'src/a.ts'
    );
    expect(trimmed).toEqual([{ severity: 1, message: `${'a'.repeat(399)}${family}…` }]);

    const exact = family.repeat(400);
    expect(
      readToolDiagnostics({ 'src/a.ts': [{ severity: 1, message: exact }] }, 'src/a.ts')
    ).toEqual([{ severity: 1, message: exact }]);
  });

  it('re-reads Intl.Segmenter availability between calls', () => {
    const family = '👨‍👩‍👧‍👦';
    const filePath = 'src/a.ts';
    const withFamily = `${'a'.repeat(399)}${family}b`;

    expect(
      readToolDiagnostics({ [filePath]: [{ severity: 1, message: withFamily }] }, filePath)[0]
        ?.message
    ).toBe(`${'a'.repeat(399)}${family}…`);

    const segmenterDescriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    expect(Reflect.deleteProperty(Intl, 'Segmenter')).toBe(true);
    try {
      expect(
        readToolDiagnostics({ [filePath]: [{ severity: 1, message: withFamily }] }, filePath)[0]
          ?.message
      ).toBe(`${'a'.repeat(399)}👨…`);
    } finally {
      if (segmenterDescriptor) {
        Object.defineProperty(Intl, 'Segmenter', segmenterDescriptor);
      }
    }

    expect(
      readToolDiagnostics({ [filePath]: [{ severity: 1, message: withFamily }] }, filePath)[0]
        ?.message
    ).toBe(`${'a'.repeat(399)}${family}…`);
  });

  it('accepts only plain diagnostic records and uses prototype-safe path lookups', () => {
    const filePath = 'src/a.ts';
    expect(readToolDiagnostics(null, filePath)).toEqual([]);
    expect(readToolDiagnostics(new Map(), filePath)).toEqual([]);
    expect(
      readToolDiagnostics(
        Object.assign(new Map(), { [filePath]: [{ severity: 1, message: 'not plain' }] }),
        filePath
      )
    ).toEqual([]);
    expect(readToolDiagnostics({ [filePath]: [{ severity: 1, message: 'ok' }] }, filePath)).toEqual(
      [{ severity: 1, message: 'ok' }]
    );
    expect(readToolDiagnostics({}, 'toString')).toEqual([]);

    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, {
      [filePath]: [{ severity: 1, message: 'null prototype' }],
    });
    expect(readToolDiagnostics(nullPrototype, filePath)).toEqual([
      { severity: 1, message: 'null prototype' },
    ]);
  });

  it('resolves the exact path before the slash-normalized fallback', () => {
    expect(
      readToolDiagnostics(
        { 'src/a.ts': [{ severity: 1, message: 'normalized' }] },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'normalized' }]);
    expect(
      readToolDiagnostics(
        {
          [String.raw`src\a.ts`]: [{ severity: 1, message: 'exact' }],
          'src/a.ts': [{ severity: 1, message: 'normalized' }],
        },
        String.raw`src\a.ts`
      )
    ).toEqual([{ severity: 1, message: 'exact' }]);
  });
});

describe('resolveFileToolPath', () => {
  it('prefers a usable filediff.file over input.filePath', () => {
    expect(
      resolveFileToolPath({ filediff: { file: 'src/from-metadata.ts' } }, 'src/from-input.ts')
    ).toBe('src/from-metadata.ts');
  });

  it('falls back to input.filePath when filediff.file is absent, blank, or dot', () => {
    for (const filediff of [undefined, { file: '   ' }, { file: '.' }]) {
      expect(resolveFileToolPath({ filediff }, 'src/from-input.ts')).toBe('src/from-input.ts');
    }
  });

  it('keeps the raw filediff.file fallback when no path is usable', () => {
    expect(resolveFileToolPath({ filediff: { file: '.' } }, '   ')).toBe('.');
  });
});

describe('readToolPartDiagnostics', () => {
  it('suppresses state metadata on pending parts', () => {
    const metadata = {
      filediff: { file: 'src/a.ts' },
      diagnostics: { 'src/a.ts': [{ severity: 1, message: 'stale' }] },
    };
    const pendingPart = {
      state: { status: 'pending' as const, input: { filePath: 'src/a.ts' }, raw: '' },
    };
    expect(readToolPartDiagnostics(pendingPart)).toEqual([]);

    const completedPart = {
      state: {
        status: 'completed' as const,
        input: { filePath: 'src/a.ts' },
        output: '',
        title: '',
        metadata,
        time: { start: 0, end: 1 },
      },
    };
    expect(readToolPartDiagnostics(completedPart)).toEqual([{ severity: 1, message: 'stale' }]);
  });
});
