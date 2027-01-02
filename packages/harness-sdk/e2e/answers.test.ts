import { Effect, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import type { AskOptions } from '../src/core/ask.js';
import type { SessionHandle } from '../src/core/handle.js';
import type { ModelEvent, ModelUsage } from '../src/core/model.js';
import { ask } from './answers.js';

const usage: ModelUsage = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 2,
  cacheWriteTokens: 1,
};

const sessionOf = (events: readonly ModelEvent[], seen: (AskOptions | undefined)[]) =>
  ({
    ask: (_input: string, options?: AskOptions) => {
      seen.push(options);
      return Stream.fromIterable(events);
    },
  }) as unknown as SessionHandle;

const events: readonly ModelEvent[] = [
  { kind: 'delta', text: 'Hel' },
  { kind: 'reasoning', text: 'thinking' },
  { kind: 'delta', text: 'lo' },
  { kind: 'done', stop: 'end', usage },
];

describe('ask', () => {
  it('accumulates delta text in order and captures done usage', async () => {
    const seen: (AskOptions | undefined)[] = [];
    const answer = await Effect.runPromise(ask(sessionOf(events, seen), 'question'));
    expect(answer).toEqual({ said: 'Hello', usage, prompted: 18 });
    expect(seen).toEqual([undefined]);
  });

  it('forwards ask options to the session', async () => {
    const seen: (AskOptions | undefined)[] = [];
    await Effect.runPromise(ask(sessionOf(events, seen), 'question', { maxTokens: 16 }));
    expect(seen).toEqual([{ maxTokens: 16 }]);
  });
});
