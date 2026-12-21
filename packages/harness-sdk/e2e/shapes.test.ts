import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { isMainModule, shouldRetry } from './shapes.js';

/**
 * A zero cache read is only a reason to ask again when the shape and pairing
 * are expected to cache. A shape that sends no cache control or a pairing
 * known not to cache must not spend a duplicate request.
 */
it('retries a zero cache read only for cache-controlling pairings', () => {
  expect(shouldRetry(false, 'openai/gpt-5.6-luna', 'messages', 0)).toBe(true);
  expect(shouldRetry(false, 'openai/gpt-5.6-luna', 'responses', 0)).toBe(true);
  expect(shouldRetry(false, 'openai/gpt-5.6-luna', 'messages', 10)).toBe(false);
  expect(shouldRetry(false, 'openai/gpt-5.6-luna', 'responses', 10)).toBe(false);

  expect(shouldRetry(false, 'openai/gpt-5.6-luna', 'chat_completions', 0)).toBe(false);
  expect(shouldRetry(false, 'anthropic/claude-haiku-4.5', 'responses', 0)).toBe(false);
});

it('still retries a failed call once regardless of the pairing', () => {
  expect(shouldRetry(true, 'openai/gpt-5.6-luna', 'chat_completions', 0)).toBe(true);
  expect(shouldRetry(true, 'anthropic/claude-haiku-4.5', 'responses', 0)).toBe(true);
});

it('recognizes the invoked module as the entry point', () => {
  const url = pathToFileURL('/fixture/shapes.ts').href;
  expect(isMainModule(url, '/fixture/shapes.ts')).toBe(true);
  expect(isMainModule(url, '/fixture/other.ts')).toBe(false);
  expect(isMainModule(url, undefined)).toBe(false);
});

it('compares the invoked path through file-URL encoding', () => {
  const spaced = '/fixture/with space/shapes.ts';
  expect(isMainModule(pathToFileURL(spaced).href, spaced)).toBe(true);
});
