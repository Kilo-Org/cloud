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

it('propagates unexpected clone failures on cached reads', () => {
  expect(inputOf('ses_clone_error', '{"items":[1]}')).toEqual({ items: [1] });
  vi.spyOn(Array.prototype, 'map').mockImplementation(() => {
    throw new RangeError('unexpected clone failure');
  });
  expect(() => inputOf('ses_clone_error', '{"items":[1]}')).toThrow(RangeError);
});
