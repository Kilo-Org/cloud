import { Duration, Effect, Layer, Stream } from 'effect';
import { expect, it } from 'vitest';
import { runWith } from './session-fixture.js';
import { type Tool, type ToolCall, ToolRegistry } from './tool.js';

/** How many calls of one turn run, when the provider decides how many it asks for. */

const seen = { running: 0, peak: 0, ran: 0 };

const started = Effect.sync(() => {
  seen.running += 1;
  seen.ran += 1;
  seen.peak = Math.max(seen.peak, seen.running);
});

const ended = Effect.sync(() => {
  seen.running -= 1;
});

const counted: Tool = {
  definition: {
    name: 'weather',
    description: 'weather',
    parameters: { type: 'object', properties: {} },
  },
  run: () =>
    started.pipe(
      Effect.andThen(Effect.sleep(Duration.millis(5))),
      Effect.andThen(ended),
      Effect.as('done')
    ),
};

const asked = Array.from({ length: 70 }, (_unused, index): ToolCall => ({
  id: `tc_${String(index)}`,
  name: 'weather',
  arguments: '{}',
}));

it('bounds how many calls of one turn run, and answers the ones it refuses', async () => {
  const { value } = await runWith({
    options: { system: 'sys', model: 'claude-opus-5', maxTokens: 1024, tools: ['weather'] },
    tools: Layer.succeed(ToolRegistry, { tools: [counted] }),
    replies: [{ deltas: [], calls: asked, stop: 'tools' }, { deltas: ['done'] }],
    use: session => Effect.map(Stream.runCollect(session.ask('go')), chunk => [...chunk]),
  });

  expect(seen).toEqual({ running: 0, peak: 16, ran: 64 });
  const results = value.filter(event => event.kind === 'toolResult').map(event => event.result);
  /* Every call has a result: a call without one is refused by every shape. */
  expect(results.map(result => result.callId)).toEqual(asked.map(one => one.id));
  expect(results.filter(result => result.failed).map(result => result.callId)).toEqual(
    asked.slice(64).map(one => one.id)
  );
});
