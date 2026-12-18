import { Deferred, Duration, Effect, Fiber, Layer, Stream } from 'effect';
import { expect, it } from 'vitest';
import type { SessionHandle } from './handle.js';
import { runWith } from './session-fixture.js';
import { type Tool, ToolRegistry } from './tool.js';

/**
 * The round ceiling belongs to the turn that made the calls.
 *
 * A backgrounded tool result continues that turn even if another question has
 * run in between, so its continuation sees the budget that turn has already
 * spent rather than the one the session used last.
 */

const tool = (name: string, run: Tool['run'], inlineFor?: Duration.Input): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  ...(inlineFor === undefined ? {} : { inlineFor }),
  run,
});

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const options = {
  system: 'sys',
  model: 'claude-opus-5',
  maxTokens: 1024,
  tools: ['slow'],
  inlineFor: Duration.zero,
};

const call = { id: 'tc_1', name: 'slow', arguments: '{}' };

/** Watches `continued` until it has seen `count` rounds end. */
const watchingDone = (session: SessionHandle, count: number) => {
  let ended = 0;
  return Effect.forkChild(
    Stream.runDrain(
      Stream.takeUntil(session.continued, one => {
        /* `tools` pauses one round for a tool; any other `done` ends it. */
        if (!('failed' in one) && one.event.kind === 'done' && one.event.stop !== 'tools') {
          ended += 1;
        }
        return ended === count;
      })
    )
  );
};

it('does not reopen a finished turn budget when its result arrives later', async () => {
  const gate = Effect.runSync(Deferred.make<boolean>());
  const { calls } = await runWith({
    options: { ...options, maxRounds: 2 },
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['second answer'] },
      { deltas: ['the build passed'] },
    ],
    tools: registry(tool('slow', () => Effect.as(Deferred.await(gate), 'exit 0'))),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* watchingDone(session, 1);
        yield* Stream.runDrain(session.ask('one'));
        yield* Stream.runDrain(session.ask('two'));
        yield* Deferred.succeed(gate, true);
        yield* Fiber.join(watching);
      }),
  });

  expect(calls).toHaveLength(4);
  expect(calls[1]?.tools).toHaveLength(1);
  expect(calls[3]?.tools).toBeUndefined();
});

it('keeps an earlier turn budget when a later turn spends its own ceiling', async () => {
  const gate = Effect.runSync(Deferred.make<boolean>());
  const quick = tool('quick', () => Effect.succeed('ok'), Duration.minutes(1));
  const { calls } = await runWith({
    options: { ...options, tools: ['slow', 'quick'], maxRounds: 3 },
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: [], calls: [{ id: 'tc_2', name: 'quick', arguments: '{}' }], stop: 'tools' },
      { deltas: [], calls: [{ id: 'tc_3', name: 'quick', arguments: '{}' }], stop: 'tools' },
      { deltas: [], calls: [{ id: 'tc_4', name: 'quick', arguments: '{}' }], stop: 'tools' },
      { deltas: ['done'] },
      { deltas: ['the build passed'] },
    ],
    tools: registry(
      tool('slow', () => Effect.as(Deferred.await(gate), 'exit 0')),
      quick
    ),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* watchingDone(session, 1);
        yield* Stream.runDrain(session.ask('one'));
        yield* Stream.runDrain(session.ask('two'));
        yield* Deferred.succeed(gate, true);
        yield* Fiber.join(watching);
      }),
  });

  expect(calls).toHaveLength(7);
  expect(calls[5]?.tools).toBeUndefined();
  expect(calls[6]?.tools).toHaveLength(2);
});
