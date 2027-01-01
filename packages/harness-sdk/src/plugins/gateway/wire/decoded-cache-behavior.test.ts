import { assert } from 'typia';
import { expect, it } from 'vitest';
import type { Prompt, PromptPart } from '../../../core/prompt.js';
import { DecodedCache, type ReasoningSealScope, type ToolArgumentsScope } from './decoded-cache.js';
import { messagesWire } from './messages.js';
import { responsesWire } from './responses.js';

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

const sealText = (index: number): string =>
  JSON.stringify({ id: `rs_${String(index)}`, encrypted_content: `encrypted-${String(index)}` });

const promptWith = (parts: readonly PromptPart[]): Prompt => ({
  system: [{ text: 'sys', cache: true }],
  messages: [{ role: 'assistant', cache: false, parts }],
});

const toolRequest = (argumentsList: readonly string[], cacheKey: string) => ({
  prompt: promptWith(
    argumentsList.map((text, index): PromptPart => ({
      kind: 'toolCall',
      callId: `c${String(index)}`,
      name: 'tool',
      arguments: text,
    }))
  ),
  model: 'm',
  maxTokens: 8,
  cacheKey,
});

const sealRequest = (count: number, cacheKey: string) => ({
  prompt: promptWith(
    Array.from({ length: count }, (_, index): PromptPart => ({
      kind: 'reasoning',
      text: `think ${String(index)}`,
      signature: sealText(index),
    }))
  ),
  model: 'm',
  maxTokens: 8,
  cacheKey,
});

const readKeys = (cache: DecodedCache, session: string, keys: readonly string[]): void => {
  const scope = argumentsScopeOf(cache, session);
  for (const key of keys) {
    scope.read(key, () => ({}));
  }
};

it('returns fresh reasoning seals', () => {
  const cache = new DecodedCache({ maxEntries: 8, maxBytes: 4096, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const decode = () => {
    decodes += 1;
    return { id: 'rs_0', encrypted_content: 'encrypted-0' };
  };
  const first = sealScopeOf(cache, 'ses_1').read(sealText(0), decode);
  assert<{ id: string }>(first).id = 'changed';
  const second = sealScopeOf(cache, 'ses_1').read(sealText(0), decode);
  expect(second).toEqual({ id: 'rs_0', encrypted_content: 'encrypted-0' });
  expect(decodes).toBe(1);
});

it('keeps recently used entries when evicting', () => {
  const cache = new DecodedCache({ maxEntries: 2, maxBytes: 1000, ttlMs: 1000, now: () => 0 });
  let decodes = 0;
  const decode = () => ({ value: (decodes += 1) });
  for (const key of ['a', 'b', 'a', 'c', 'a']) {
    argumentsScopeOf(cache, 'ses').read(key, decode);
  }
  expect(decodes).toBe(3);
});

it('stops storing for a scope whose working set exceeds the cache', () => {
  let now = 0;
  const cache = new DecodedCache({ maxEntries: 3, maxBytes: 1000, ttlMs: 100, now: () => now });
  readKeys(cache, 'ses_big', ['a', 'b', 'c', 'd']);
  expect(cache.entryCount).toBe(0);
  readKeys(cache, 'ses_big', ['e', 'f']);
  expect(cache.entryCount).toBe(0);
  now = 100;
  readKeys(cache, 'ses_big', ['e']);
  expect(cache.entryCount).toBe(1);
});

it('keeps active suppressions when the blocked scope bound is exceeded', () => {
  let now = 0;
  const cache = new DecodedCache({ maxEntries: 2, maxBytes: 10000, ttlMs: 100, now: () => now });
  readKeys(cache, 'ses_a', ['a1', 'a2', 'a3']);
  now = 10;
  readKeys(cache, 'ses_b', ['b1', 'b2', 'b3']);
  now = 20;
  readKeys(cache, 'ses_c', ['c1', 'c2', 'c3']);
  readKeys(cache, 'ses_b', ['b4']);
  readKeys(cache, 'ses_c', ['c4']);
  expect(cache.entryCount).toBe(0);
  now = 110;
  readKeys(cache, 'ses_d', ['d1', 'd2', 'd3']);
  readKeys(cache, 'ses_c', ['c5']);
  readKeys(cache, 'ses_d', ['d4']);
  expect(cache.entryCount).toBe(0);
});

it('uses a monotonic clock for expiry', () => {
  let now = 1000;
  const cache = new DecodedCache({ maxEntries: 4, maxBytes: 1000, ttlMs: 100, now: () => now });
  readKeys(cache, 'ses_clock', ['a']);
  now = 500;
  readKeys(cache, 'ses_clock', ['b']);
  now = 700;
  expect(
    argumentsScopeOf(cache, 'ses_clock').read('b', () => {
      throw new Error('expected a hit');
    })
  ).toEqual({});
  now = 1100;
  argumentsScopeOf(cache, 'ses_clock').retain();
  expect(cache.entryCount).toBe(0);
});

it('prunes stale tool arguments when a messages render fails', () => {
  const cache = new DecodedCache();
  messagesWire.toBody(toolRequest([toolArgs(0), toolArgs(1)], 'ses_fail_msg'), cache);
  expect(cache.entryCount).toBe(2);
  const prompt = promptWith([
    { kind: 'toolCall', callId: 'c0', name: 'tool', arguments: toolArgs(0) },
    { kind: 'image', media: 'image/bmp', data: '' },
  ]);
  const run = () =>
    messagesWire.toBody({ prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_fail_msg' }, cache);
  expect(run).toThrow();
  expect(cache.entryCount).toBe(1);
});

it('prunes stale reasoning seals when a responses render fails', () => {
  const cache = new DecodedCache();
  responsesWire.toBody(sealRequest(3, 'ses_fail_seal'), cache);
  expect(cache.entryCount).toBe(3);
  const prompt = promptWith([
    { kind: 'reasoning', text: '', signature: sealText(0) },
    { kind: 'reasoning', text: '', signature: '{' },
  ]);
  const run = () =>
    responsesWire.toBody({ prompt, model: 'm', maxTokens: 8, cacheKey: 'ses_fail_seal' }, cache);
  expect(run).toThrow();
  expect(cache.entryCount).toBe(1);
});
