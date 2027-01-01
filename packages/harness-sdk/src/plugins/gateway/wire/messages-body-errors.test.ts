import { assert } from 'typia';
import { afterEach, expect, it, vi } from 'vitest';
import { resetDecodedCache } from './decoded-cache.js';
import { messagesWire } from './messages.js';
import { promptOf } from './render-fixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetDecodedCache();
});

const inputOf = (cacheKey: string | undefined, text: string) =>
  assert<{ messages: { content: { input: Record<string, unknown> }[] }[] }>(
    messagesWire.toBody({
      prompt: promptOf([{ kind: 'toolCall', callId: 'c', name: 'n', arguments: text }]),
      model: 'm',
      maxTokens: 8,
      ...(cacheKey === undefined ? {} : { cacheKey }),
    })
  ).messages[0]?.content[0]?.input;

it('treats malformed JSON as empty arguments', () => {
  expect(inputOf('ses_parse_error', 'not json')).toEqual({});
  expect(inputOf(undefined, 'not json')).toEqual({});
});

it('propagates unexpected parse failures on cached and uncached paths', () => {
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('unexpected parse failure');
  });
  expect(() => inputOf('ses_unexpected_parse', '{}')).toThrow(RangeError);
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('unexpected uncached parse failure');
  });
  expect(() => inputOf(undefined, '{}')).toThrow(RangeError);
});

it('treats deeply nested JSON as empty arguments', () => {
  const deep = `${'{"a":'.repeat(10_000)}1${'}'.repeat(10_000)}`;
  expect(inputOf('ses_deep', deep)).toEqual({});
  expect(inputOf(undefined, deep)).toEqual({});
});

it('does not count brackets inside strings toward the nesting limit', () => {
  const text = '["'.repeat(1_000);
  expect(inputOf('ses_quoted_brackets', JSON.stringify({ text }))).toEqual({ text });
  const escaped = String.raw`\"[{"`.repeat(1_000);
  expect(inputOf('ses_quoted_escapes', JSON.stringify({ escaped }))).toEqual({ escaped });
});

it('accepts nesting at the limit and rejects deeper arguments', () => {
  const nested = (depth: number) => `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
  expect(inputOf('ses_depth_limit', nested(256))).toEqual(JSON.parse(nested(256)));
  expect(inputOf('ses_too_deep', nested(257))).toEqual({});
  expect(inputOf(undefined, nested(257))).toEqual({});
});

it('counts array nesting toward the limit', () => {
  const nested = (depth: number) => `{"items":${'['.repeat(depth)}1${']'.repeat(depth)}}`;
  expect(inputOf('ses_array_depth_limit', nested(255))).toEqual(JSON.parse(nested(255)));
  expect(inputOf('ses_array_too_deep', nested(256))).toEqual({});
  expect(inputOf(undefined, nested(256))).toEqual({});
});

it('does not accumulate nesting depth across sibling containers', () => {
  const objects = Object.fromEntries(
    Array.from({ length: 600 }, (_, index) => [`k${String(index)}`, { value: index }])
  );
  const arrays = Object.fromEntries(
    Array.from({ length: 600 }, (_, index) => [`k${String(index)}`, [1, 2]])
  );
  const stringArrays = Object.fromEntries(
    Array.from({ length: 600 }, (_, index) => [`k${String(index)}`, ['x']])
  );
  expect(inputOf('ses_siblings', JSON.stringify(objects))).toEqual(objects);
  expect(inputOf('ses_array_siblings', JSON.stringify(arrays))).toEqual(arrays);
  expect(inputOf('ses_string_array_siblings', JSON.stringify(stringArrays))).toEqual(stringArrays);
});

it('still rejects a deep branch after shallow siblings', () => {
  const shallow = Object.fromEntries(
    Array.from({ length: 300 }, (_, index) => [`s${String(index)}`, {}])
  );
  const deep = `${'{"a":'.repeat(300)}1${'}'.repeat(300)}`;
  const argumentsJson = `{"shallow":${JSON.stringify(shallow)},"deep":${deep}}`;
  expect(inputOf('ses_siblings_deep', argumentsJson)).toEqual({});
  expect(inputOf(undefined, argumentsJson)).toEqual({});
});

it('treats a stack overflow during parsing as malformed JSON', () => {
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Maximum call stack size exceeded');
  });
  expect(inputOf('ses_stack_overflow', '{}')).toEqual({});
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Maximum call Stack size exceeded');
  });
  expect(inputOf('ses_stack_overflow_case', '{}')).toEqual({});
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Maximum call stack size exceeded');
  });
  expect(inputOf(undefined, '{}')).toEqual({});
});

it('treats a recursion limit parse failure as malformed JSON', () => {
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('too much recursion');
  });
  expect(inputOf('ses_recursion_overflow', '{}')).toEqual({});
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('too much recursion');
  });
  expect(inputOf(undefined, '{}')).toEqual({});
});

it('preserves an own __proto__ key without changing the prototype when cloning', () => {
  const source = '{"__proto__":{"polluted":true},"value":1}';
  expect(inputOf('ses_proto_key', source)).toEqual(JSON.parse(source));
  const input = inputOf('ses_proto_key', source) ?? {};
  expect(Object.hasOwn(input, '__proto__')).toBe(true);
  expect(Object.getOwnPropertyDescriptor(input, '__proto__')?.value).toEqual({ polluted: true });
  expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
  expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
});

it('clones only own keys from cached arguments', () => {
  expect(inputOf('ses_inherited_key', '{"own":1}')).toEqual({ own: 1 });
  const probe = '__kwfInheritedProbe';
  Reflect.defineProperty(Object.prototype, probe, {
    value: 'leaked',
    enumerable: true,
    configurable: true,
    writable: true,
  });
  try {
    const input = inputOf('ses_inherited_key', '{"own":1}') ?? {};
    expect(Object.hasOwn(input, probe)).toBeFalsy();
    expect(Object.keys(input)).toEqual(['own']);
  } finally {
    Reflect.deleteProperty(Object.prototype, probe);
  }
});

it('propagates parse failures that only mention stack without a RangeError', () => {
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new TypeError('Maximum call stack size exceeded');
  });
  expect(() => inputOf('ses_non_range_error', '{}')).toThrow(TypeError);
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new TypeError('Maximum call stack size exceeded');
  });
  expect(() => inputOf(undefined, '{}')).toThrow(TypeError);
});

it('propagates unexpected clone failures on cached reads', () => {
  expect(inputOf('ses_clone_error', '{"items":[1]}')).toEqual({ items: [1] });
  const nativeMap = Array.prototype.map;
  vi.spyOn(Array.prototype, 'map').mockImplementation(function failNestedClone(
    this: unknown[],
    mapper: (value: unknown, index: number, array: unknown[]) => unknown
  ) {
    if (this.length === 1 && this[0] === 1) {
      throw new RangeError('unexpected clone failure');
    }
    return nativeMap.call(this, mapper);
  });
  expect(() => inputOf('ses_clone_error', '{"items":[1]}')).toThrow(RangeError);
});
