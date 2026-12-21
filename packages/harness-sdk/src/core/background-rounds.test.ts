import { Effect, Fiber, Layer, Stream } from 'effect';
import { expect, it } from 'vitest';
import type { ModelEvent } from './model.js';
import { runWith } from './session-fixture.js';
import { type Tool, ToolRegistry } from './tool.js';

/**
 * How `maxRounds` applies across the background rounds a wait-free tool call
 * starts. A tool the model stops waiting for runs on and reports back in a
 * round of its own, but that round is still part of the same turn: the model
 * must not reset its budget by backgrounding every call it makes.
 */

const tool = (name: string, run: Tool['run']): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  run,
});

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const options = {
  system: 'sys',
  model: 'claude-opus-5',
  maxTokens: 1024,
  tools: ['slow'],
};

const call = (id: string, args = '{}') => ({ id, name: 'slow', arguments: args });

const waitingCall = call('tc_1', '{"wait":false}');

/** The text of every request, so a test can see what the model was told. */
const askedWith = (parts: readonly { readonly kind: string }[]): readonly string[] =>
  parts.filter(part => part.kind === 'text').map(part => String(Reflect.get(part, 'text')));

const isText = (event: ModelEvent, text: string): boolean =>
  event.kind === 'delta' && event.text === text;

it('offers no tools to a background continuation once maxRounds is spent', async () => {
  const { calls } = await runWith({
    options: { ...options, maxRounds: 1 },
    tools: registry(tool('slow', () => Effect.succeed('exit 0'))),
    replies: [
      { deltas: [], calls: [waitingCall], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['the build passed'] },
    ],
    use: session =>
      Effect.gen(function* () {
        const watching = yield* Effect.forkChild(
          Stream.runDrain(Stream.take(session.continued, 2))
        );
        yield* Stream.runDrain(session.ask('start the build'));
        yield* Fiber.join(watching);
      }),
  });

  expect(calls).toHaveLength(3);
  expect(calls[0]?.tools).toHaveLength(1);
  expect(calls[1]?.tools).toBeUndefined();
  expect(calls[2]?.tools).toBeUndefined();
  const said = askedWith(calls[2]?.prompt.messages.at(-1)?.parts ?? []).join('');
  expect(said).toContain('exit 0');
});

it('resets the round budget for the next ask question', async () => {
  const { calls } = await runWith({
    options: { ...options, maxRounds: 1 },
    tools: registry(tool('slow', () => Effect.succeed('exit 0'))),
    replies: [
      { deltas: [], calls: [call('tc_1')], stop: 'tools' },
      { deltas: ['one'] },
      { deltas: [], calls: [call('tc_2')], stop: 'tools' },
      { deltas: ['two'] },
    ],
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('first'));
        yield* Stream.runDrain(session.ask('second'));
      }),
  });

  expect(calls).toHaveLength(4);
  expect(calls[0]?.tools).toHaveLength(1);
  expect(calls[1]?.tools).toBeUndefined();
  expect(calls[2]?.tools).toHaveLength(1);
  expect(calls[3]?.tools).toBeUndefined();
});

it('resets the round budget for a queued message', async () => {
  const { calls } = await runWith({
    options: { ...options, maxRounds: 1 },
    tools: registry(tool('slow', () => Effect.succeed('exit 0'))),
    replies: [
      { deltas: [], calls: [call('tc_1')], stop: 'tools' },
      { deltas: ['one'] },
      { deltas: [], calls: [call('tc_2')], stop: 'tools' },
      { deltas: ['queued done'] },
    ],
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('first'));
        const watching = yield* Effect.forkChild(
          Stream.runDrain(
            Stream.take(
              Stream.filter(
                session.continued,
                one => !('failed' in one) && isText(one.event, 'queued done')
              ),
              1
            )
          )
        );
        yield* session.queue('carry on');
        yield* Fiber.join(watching);
      }),
  });

  expect(calls).toHaveLength(4);
  expect(calls[2]?.tools).toHaveLength(1);
  expect(calls[3]?.tools).toBeUndefined();
});
