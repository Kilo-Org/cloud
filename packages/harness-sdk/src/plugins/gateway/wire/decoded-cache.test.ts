import { assert } from 'typia';
import { expect, it, vi } from 'vitest';
import type { Prompt, PromptPart } from '../../../core/prompt.js';
import { DecodedCache, type ReasoningSealScope, type ToolArgumentsScope } from './decoded-cache.js';
import { messagesWire } from './messages.js';
import { responsesWire } from './responses.js';

interface MessagesShape {
  messages: { content: { input?: unknown }[] }[];
}

interface ResponsesShape {
  input: { type?: string; id?: string; encrypted_content?: string }[];
}

const toolPrefix = '{"tag":"call-';
const sealPrefix = '{"id":"rs_';

const required = <T>(scope: T | undefined): T => {
  if (scope === undefined) {
    throw new Error('expected a cache scope');
  }
  return scope;
};

const argumentsScopeOf = (cache: DecodedCache, session: string): ToolArgumentsScope =>
  required(cache.toolArguments(session));

const sealScopeOf = (cache: DecodedCache, session: string): ReasoningSealScope =>
  required(cache.reasoningSeals(session));

const toolArgs = (index: number): string =>
  JSON.stringify({ tag: `call-${String(index)}`, value: { index } });

const promptWith = (parts: readonly PromptPart[]): Prompt => ({
  system: [{ text: 'sys', cache: true }],
  messages: [{ role: 'assistant', cache: false, parts }],
});

const toolPrompt = (argumentsList: readonly string[]): Prompt =>
  promptWith(
    argumentsList.map((text, index): PromptPart => ({
      kind: 'toolCall',
      callId: `c${String(index)}`,
      name: 'tool',
      arguments: text,
    }))
  );

const toolRequest = (argumentsList: readonly string[], cacheKey: string) => ({
  prompt: toolPrompt(argumentsList),
  model: 'm',
  maxTokens: 8,
  cacheKey,
});

const sealText = (index: number): string =>
  JSON.stringify({ id: `rs_${String(index)}`, encrypted_content: `encrypted-${String(index)}` });

const sealPrompt = (count: number): Prompt =>
  promptWith([
    ...Array.from({ length: count }, (_, index): PromptPart => ({
      kind: 'reasoning',
      text: `think ${String(index)}`,
      signature: sealText(index),
    })),
    { kind: 'reasoning', text: 'unsigned' },
  ]);

const sealRequest = (count: number, cacheKey: string) => ({
  prompt: sealPrompt(count),
  model: 'm',
  maxTokens: 8,
  cacheKey,
});

const withParseSpy = (run: (parses: (prefix: string) => number) => void): void => {
  const parse = vi.spyOn(JSON, 'parse');
  const parses = (prefix: string) =>
    parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith(prefix)).length;
  try {
    run(parses);
  } finally {
    parse.mockRestore();
  }
};

it('returns fresh copies so callers cannot mutate cached values', () => {
  const cache = new DecodedCache({ maxEntries: 8, maxBytes: 4096, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const bump = <T>(value: T): T => {
    decodes += 1;
    return value;
  };
  const source = '{"nested":{"value":1}}';
  const decode = () => bump({ nested: { value: 1 } });
  const first = argumentsScopeOf(cache, 'ses_1').read(source, decode);
  assert<{ nested: { value: number } }>(first).nested.value = 9;
  const second = argumentsScopeOf(cache, 'ses_1').read(source, decode);
  expect(second).toEqual({ nested: { value: 1 } });
  expect(decodes).toBe(1);
});

it('separates tool arguments and seals and sessions', () => {
  const cache = new DecodedCache({ maxEntries: 8, maxBytes: 4096, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const bump = <T>(value: T): T => {
    decodes += 1;
    return value;
  };
  const source = '{"nested":{"value":1}}';
  const decode = () => bump({ nested: { value: 1 } });
  argumentsScopeOf(cache, 'ses_1').read(source, decode);
  sealScopeOf(cache, 'ses_1').read(source, () => bump({ id: 'rs_1', encrypted_content: 'x' }));
  argumentsScopeOf(cache, 'ses_2').read(source, decode);
  expect(decodes).toBe(3);
});

it('expires values after the TTL', () => {
  let now = 100;
  const cache = new DecodedCache({ maxEntries: 2, maxBytes: 100, ttlMs: 50, now: () => now });
  let decodes = 0;
  const decode = () => {
    decodes += 1;
    return { value: decodes };
  };
  const scope = argumentsScopeOf(cache, 'ses');
  expect(scope.read('"a"', decode)).toEqual({ value: 1 });
  now = 149;
  expect(argumentsScopeOf(cache, 'ses').read('"a"', decode)).toEqual({ value: 1 });
  now = 150;
  expect(argumentsScopeOf(cache, 'ses').read('"a"', decode)).toEqual({ value: 2 });
});

it('never stores oversized entries', () => {
  const cache = new DecodedCache({ maxEntries: 2, maxBytes: 100, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const decode = () => {
    decodes += 1;
    return { value: decodes };
  };
  const scope = argumentsScopeOf(cache, 'ses');
  const oversized = 'x'.repeat(100);
  scope.read(oversized, decode);
  scope.read(oversized, decode);
  expect(decodes).toBe(2);
  expect(cache.entryCount).toBe(0);
});

it('evicts oldest entries past the entry bound', () => {
  const cache = new DecodedCache({ maxEntries: 2, maxBytes: 1000, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const decode = () => {
    decodes += 1;
    return { value: decodes };
  };
  for (const key of ['b', 'c', 'd']) {
    argumentsScopeOf(cache, 'ses').read(key, decode);
  }
  expect(cache.entryCount).toBe(2);
  expect(argumentsScopeOf(cache, 'ses').read('c', decode)).toEqual({ value: 2 });
  expect(argumentsScopeOf(cache, 'ses').read('b', decode)).toEqual({ value: 4 });
});

it('evicts oldest entries past the byte bound', () => {
  const cache = new DecodedCache({ maxEntries: 10, maxBytes: 40, ttlMs: 1000, now: () => 0 });
  const decode = (): Record<string, unknown> => ({});
  for (const key of ['a', 'b', 'c', 'd']) {
    argumentsScopeOf(cache, 'ses').read(key, decode);
  }
  expect(cache.entryCount).toBe(2);
  expect(cache.byteCount).toBe(36);
});

it('parses each historical tool call once as a session grows', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    const first = assert<MessagesShape>(
      messagesWire.toBody(toolRequest([toolArgs(0), toolArgs(1), toolArgs(2)], 'ses_grow'), cache)
    );
    expect(parses(toolPrefix)).toBe(3);
    const again = messagesWire.toBody(
      toolRequest([toolArgs(0), toolArgs(1), toolArgs(2)], 'ses_grow'),
      cache
    );
    expect(parses(toolPrefix)).toBe(3);
    expect(again).toEqual(first);
    messagesWire.toBody(
      toolRequest([toolArgs(0), toolArgs(1), toolArgs(2), toolArgs(3)], 'ses_grow'),
      cache
    );
    expect(parses(toolPrefix)).toBe(4);
  });
});

it('re-decodes a changed tool call string', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    messagesWire.toBody(toolRequest([toolArgs(0), toolArgs(1)], 'ses_change'), cache);
    const changed = JSON.stringify({ tag: 'call-0', value: { index: 99 } });
    const body = assert<MessagesShape>(
      messagesWire.toBody(toolRequest([changed, toolArgs(1)], 'ses_change'), cache)
    );
    expect(parses(toolPrefix)).toBe(3);
    expect(body.messages[0]?.content[0]?.input).toEqual({ tag: 'call-0', value: { index: 99 } });
  });
});

it('leaves requests without a session uncached', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    const request = { prompt: toolPrompt([toolArgs(0), toolArgs(1)]), model: 'm', maxTokens: 8 };
    const first = assert<MessagesShape>(messagesWire.toBody(request, cache));
    expect(messagesWire.toBody(request, cache)).toEqual(first);
    expect(parses(toolPrefix)).toBe(4);
    expect(cache.entryCount).toBe(0);
  });
});

it('releases tool values omitted from a later prompt', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    messagesWire.toBody(toolRequest([toolArgs(0), toolArgs(1), toolArgs(2)], 'ses_compact'), cache);
    expect(parses(toolPrefix)).toBe(3);
    messagesWire.toBody(toolRequest([toolArgs(2)], 'ses_compact'), cache);
    expect(parses(toolPrefix)).toBe(3);
    expect(cache.entryCount).toBe(1);
    messagesWire.toBody(toolRequest([toolArgs(0), toolArgs(1), toolArgs(2)], 'ses_compact'), cache);
    expect(parses(toolPrefix)).toBe(5);
  });
});

it('keeps the empty-object fallback for malformed tool arguments', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    const first = assert<MessagesShape>(
      messagesWire.toBody(toolRequest(['{', 'null'], 'ses_bad'), cache)
    );
    expect(first.messages[0]?.content.map(block => block.input)).toEqual([{}, {}]);
    const second = messagesWire.toBody(toolRequest(['{', 'null'], 'ses_bad'), cache);
    expect(second).toEqual(first);
    expect(parses('{')).toBe(1);
    expect(parses('n')).toBe(1);
  });
});

it('parses each historical reasoning seal once as a session grows', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    const first = assert<ResponsesShape>(responsesWire.toBody(sealRequest(3, 'ses_seal'), cache));
    expect(parses(sealPrefix)).toBe(3);
    expect(first.input).toHaveLength(3);
    const again = responsesWire.toBody(sealRequest(3, 'ses_seal'), cache);
    expect(parses(sealPrefix)).toBe(3);
    expect(again).toEqual(first);
    responsesWire.toBody(sealRequest(4, 'ses_seal'), cache);
    expect(parses(sealPrefix)).toBe(4);
  });
});

it('releases reasoning seals omitted from a later prompt', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    responsesWire.toBody(sealRequest(3, 'ses_seal_compact'), cache);
    expect(parses(sealPrefix)).toBe(3);
    responsesWire.toBody(sealRequest(1, 'ses_seal_compact'), cache);
    expect(cache.entryCount).toBe(1);
    responsesWire.toBody(sealRequest(3, 'ses_seal_compact'), cache);
    expect(parses(sealPrefix)).toBe(5);
  });
});

it('still fails on a malformed reasoning seal', () => {
  withParseSpy(parses => {
    const cache = new DecodedCache();
    const prompt = promptWith([{ kind: 'reasoning', text: '', signature: '{' }]);
    const request = { prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_bad_seal' };
    expect(() => responsesWire.toBody(request, cache)).toThrow();
    expect(() => responsesWire.toBody(request, cache)).toThrow();
    expect(parses('{')).toBe(2);
    expect(cache.entryCount).toBe(0);
  });
});

it('omits unsigned reasoning from the responses body', () => {
  const cache = new DecodedCache();
  const prompt = promptWith([{ kind: 'reasoning', text: 'u' }]);
  const body = assert<ResponsesShape>(
    responsesWire.toBody({ prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_unsigned' }, cache)
  );
  expect(body.input).toEqual([]);
});
