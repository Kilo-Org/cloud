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
});

it('treats a stack overflow during parsing as malformed JSON', () => {
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Maximum call stack size exceeded');
  });
  expect(inputOf('ses_stack_overflow', '{}')).toEqual({});
  vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('Maximum call stack size exceeded');
  });
  expect(inputOf(undefined, '{}')).toEqual({});
});

it('propagates unexpected clone failures on cached reads', () => {
  expect(inputOf('ses_clone_error', '{"items":[1]}')).toEqual({ items: [1] });
  const nativeMap = Array.prototype.map;
  vi.spyOn(Array.prototype, 'map').mockImplementation(function failNestedClone(
    this: unknown[],
    callback: (value: unknown, index: number, array: unknown[]) => unknown
  ) {
    if (this.length === 1 && this[0] === 1) {
      throw new RangeError('unexpected clone failure');
    }
    return nativeMap.call(this, callback);
  } as never);
  expect(() => inputOf('ses_clone_error', '{"items":[1]}')).toThrow(RangeError);
});
