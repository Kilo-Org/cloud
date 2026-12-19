import { Effect, Stream, type Scope } from 'effect';
import { describe, expect, it } from 'vitest';
import type { SessionHandle } from '../src/core/handle.js';
import { ModelError } from '../src/core/model.js';
import type { Continued } from '../src/core/queue.js';
import { watch } from './rounds.js';

const sessionOf = (events: readonly Continued[]): SessionHandle =>
  ({ continued: Stream.fromIterable(events) }) as unknown as SessionHandle;

const delta = (text: string): Continued => ({
  answering: ['que_1'],
  event: { kind: 'delta', text },
});

const ended = (stop: 'tools' | 'end'): Continued => ({
  answering: ['que_1'],
  event: {
    kind: 'done',
    stop,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
});

const run = <A>(program: Effect.Effect<A, never, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(program));

const watching = (events: readonly Continued[], count: number | undefined) =>
  Effect.gen(function* () {
    const seen = yield* watch(sessionOf(events), count, '5 seconds');
    const rounds = yield* seen.done;
    return { rounds, refused: seen.refused };
  });

describe('watch', () => {
  it('keeps refusals on the watch instead of sharing them with another watch', async () => {
    const refused = await run(
      watching(
        [
          {
            answering: ['que_1'],
            failed: new ModelError({ reason: 'transport', cause: 'no route' }),
          },
          delta('after'),
          ended('end'),
        ],
        1
      )
    );
    const healthy = await run(watching([delta('ok'), ended('end')], 1));

    expect(refused.refused).toHaveLength(1);
    expect(refused.rounds).toHaveLength(1);
    expect(healthy.refused).toEqual([]);
    expect(healthy.rounds).toEqual([{ answering: ['que_1'], text: 'ok' }]);
  });

  it('completes a round only after a stop that is not tools', async () => {
    const got = await run(
      watching([delta('a'), ended('tools'), delta('b'), ended('end'), delta('later')], 1)
    );

    expect(got.rounds).toEqual([{ answering: ['que_1'], text: 'ab' }]);
  });

  it('watches without a count until the stream ends', async () => {
    const got = await run(
      watching([delta('a'), ended('end'), delta('b'), ended('end')], undefined)
    );

    expect(got.rounds).toEqual([
      { answering: ['que_1'], text: 'a' },
      { answering: ['que_1'], text: 'b' },
    ]);
  });
});
