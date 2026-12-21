import { Effect, Layer, Option, Result, Stream } from 'effect';
import { expect, it } from 'vitest';
import { promptedOf } from './compact.js';
import { textIn } from './prompt.js';
import { type Tool, ToolRegistry } from './tool.js';
import { catalogWindowed, options, recordingStore, runWith, texts } from './session-fixture.js';

/**
 * A summary reply that says nothing, or that asks for a tool, cannot stand in
 * for the conversation it was asked to sum up.
 */

const window = 1000;

/** A call that fills the window, so the next question compacts first. */
const full = { deltas: ['answered'], usage: { inputTokens: 900, cacheReadTokens: 0 } };

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const namedTool = (name: string, extra?: Partial<Tool>): Tool => ({
  definition: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('ok'),
  ...extra,
});

it('aborts compaction when the summariser answers with only a tool call, and retries later', async () => {
  let ran = 0;
  const watched = namedTool('question', {
    run: () => {
      ran += 1;
      return Effect.succeed('ok');
    },
  });
  const { value, calls } = await runWith({
    replies: [
      full,
      {
        deltas: [],
        calls: [{ id: 'tc_1', name: 'question', arguments: '{}' }],
        stop: 'tools',
      },
      { deltas: ['the notes'] },
      { deltas: ['after'] },
    ],
    catalog: catalogWindowed(window),
    options: { ...options, tools: ['question'] },
    tools: registry(watched),
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const refused = yield* Effect.result(Stream.runDrain(session.ask('two')));
        yield* Stream.runDrain(session.ask('three'));
        return { refused, history: yield* session.history };
      }),
  });

  expect(ran).toBe(0);
  expect(calls).toHaveLength(4);
  expect(Result.getFailure(value.refused).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/ModelError')
  );
  expect(texts(value.history)).toEqual([
    'user:one',
    'assistant:answered',
    'user:',
    'user:three',
    'assistant:after',
  ]);
  expect(calls[3]?.prompt.messages.map(textIn)).toEqual([
    'Summary of the conversation so far:\n\nthe notes',
    'three',
  ]);
});

it('aborts compaction when the summariser stops to ask for a tool even after saying words', async () => {
  let ran = 0;
  const watched = namedTool('question', {
    run: () => {
      ran += 1;
      return Effect.succeed('ok');
    },
  });
  const { value, calls } = await runWith({
    replies: [
      full,
      {
        deltas: ['the notes'],
        calls: [{ id: 'tc_1', name: 'question', arguments: '{}' }],
        stop: 'tools',
      },
    ],
    catalog: catalogWindowed(window),
    options: { ...options, tools: ['question'] },
    tools: registry(watched),
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const refused = yield* Effect.result(session.compact);
        return { refused, history: yield* session.history };
      }),
  });

  expect(ran).toBe(0);
  expect(calls).toHaveLength(2);
  expect(Result.getFailure(value.refused).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/ModelError')
  );
  expect(texts(value.history)).toEqual(['user:one', 'assistant:answered']);
});

it('aborts compaction when the summariser returns no text and writes nothing to the store', async () => {
  const store = recordingStore();
  const { value, calls } = await runWith({
    replies: [full, { deltas: [] }],
    catalog: catalogWindowed(window),
    store: store.layer,
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const refused = yield* Effect.result(Stream.runDrain(session.ask('two')));
        return { refused, history: yield* session.history };
      }),
  });

  expect(calls).toHaveLength(2);
  expect(Result.getFailure(value.refused).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/ModelError')
  );
  expect(texts(value.history)).toEqual(['user:one', 'assistant:answered']);
  expect(store.seen).toEqual(['user:one', 'assistant:answered', 'flush']);
});

it('counts every part of the last completed exchange as prompted occupancy', () => {
  /* The mobile chat and the compaction threshold share this formula, so a
     call's cached prompt and its answer are all part of what filled the window. */
  expect(
    promptedOf({
      inputTokens: 2,
      cacheReadTokens: 80,
      cacheWriteTokens: 16,
      outputTokens: 4,
      cost: 0.01,
    })
  ).toBe(102);
});
