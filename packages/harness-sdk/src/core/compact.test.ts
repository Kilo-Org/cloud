/* eslint-disable max-lines -- compaction cases share one session fixture and contract */
import { Duration, Effect, Fiber, Layer, Option, Result, Stream } from 'effect';
import { assert } from 'typia';
import { expect, it } from 'vitest';
import { completionsWire } from '../plugins/gateway/wire/completions.js';
import { messagesWire } from '../plugins/gateway/wire/messages.js';
import { responsesWire } from '../plugins/gateway/wire/responses.js';
import { ModelError, type ModelRequest } from './model.js';
import { type Tool, ToolRegistry } from './tool.js';
import { textIn } from './prompt.js';
import { catalogWindowed, options, recordingStore, runWith, texts } from './session-fixture.js';

/**
 * A session grows until the model refuses the request. Compaction replaces the
 * conversation with a summary of itself and replays nothing before it.
 *
 * The window is tiny in these tests and the usage is scripted, so the trigger
 * fires on the call the test intends and not on a token count that drifts.
 */

const window = 1000;

/** A call that fills the window, so the next question compacts first. */
const full = { deltas: ['answered'], usage: { inputTokens: 900, cacheReadTokens: 0 } };
/** A call that does not. */
const roomy = { deltas: ['answered'], usage: { inputTokens: 10, cacheReadTokens: 0 } };

const askTwice = runWith({
  replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
  catalog: catalogWindowed(window),
  use: session =>
    Effect.andThen(
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
      session.history
    ),
});

it('summarises the conversation once it fills the window', async () => {
  const { value, calls } = await askTwice;

  /* The summariser is a call of its own, between the two questions, and it
     carries the transcript plus the instruction. */
  expect(calls).toHaveLength(3);
  expect(calls[1]?.prompt.messages.map(textIn).at(-1)).toContain('Summarise the conversation');

  expect(texts(value)).toEqual([
    'user:one',
    'assistant:answered',
    'user:',
    'user:two',
    'assistant:after',
  ]);
});

it('asks the next question with the summary and nothing before it', async () => {
  const { calls } = await askTwice;

  /* The whole point: the turns before the summary are gone from the prompt.
     Keeping the recent ones verbatim is the shape that fails, because a
     thinking block is signed against the history that stood when it was made. */
  const asked = calls[2]?.prompt.messages.map(textIn);
  expect(asked).toEqual(['Summary of the conversation so far:\n\nthe notes', 'two']);
});

it('asks the summariser with the session key and the session effort', async () => {
  /* The gateway reads `cacheKey` as the session, so a summary sent without it
     routes on its own and pays full price for a prefix the session already has
     cached — and this is the one call that resends everything. `effort` is part
     of that key, so leaving it off would miss the entry even with the key. */
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: { ...options, effort: 'high' },
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls[1]).toMatchObject({ cacheKey: calls[0]?.cacheKey, effort: 'high' });
});

it('leaves a session that still fits alone', async () => {
  const { calls } = await runWith({
    replies: [roomy, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  /* Two questions, two calls. A summariser that ran here would cost a request
     and throw the cache away for nothing. */
  expect(calls).toHaveLength(2);
  expect(calls[1]?.prompt.messages.map(textIn)).toEqual(['one', 'answered', 'two']);
});

it('never compacts when the catalog names no window', async () => {
  /* Guessing a window would either cut a conversation that fit, or fail to
     save one that did not. Saying nothing is the honest answer. */
  const { calls } = await runWith({
    replies: [full, { deltas: ['after'] }],
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(2);
});

it('counts what the cache read towards the window', async () => {
  /* A cached prefix still fills the window. Counting only the uncached tokens
     would let a long session run until the provider refused it. */
  const { calls } = await runWith({
    replies: [
      { deltas: ['answered'], usage: { inputTokens: 3, cacheReadTokens: 900 } },
      { deltas: ['the notes'] },
      { deltas: ['after'] },
    ],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
});

it('counts the completed answer and newly cached input before the next question', async () => {
  const { calls } = await runWith({
    replies: [
      {
        deltas: ['a long answer'],
        usage: { inputTokens: 100, cacheWriteTokens: 400, outputTokens: 350 },
      },
      { deltas: ['the summary'] },
      { deltas: ['the next answer'] },
    ],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });
  expect(calls.at(-1)?.prompt.messages.map(textIn)).toEqual([
    'Summary of the conversation so far:\n\nthe summary',
    'two',
  ]);
});

it('obeys a caller who sets the share', async () => {
  const { calls } = await runWith({
    replies: [roomy, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: { ...options, compactAt: 0.001 },
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
});

it('compacts when the caller says so, whatever the window says', async () => {
  const { value, calls } = await runWith({
    replies: [roomy, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(
        Effect.andThen(
          Effect.andThen(Stream.runDrain(session.ask('one')), session.compact),
          Stream.runDrain(session.ask('two'))
        ),
        session.history
      ),
  });

  expect(calls).toHaveLength(3);
  expect(calls[2]?.prompt.messages.map(textIn)).toEqual([
    'Summary of the conversation so far:\n\nthe notes',
    'two',
  ]);
  /* The earlier turns are still the record of what happened. They are simply
     not what the model is asked with. */
  expect(value.length).toBe(5);
});

it('writes the summary to the store, so a continued session starts there too', async () => {
  const store = recordingStore();
  await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    store: store.layer,
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(store.seen).toEqual([
    'user:one',
    'assistant:answered',
    'user:',
    'user:two',
    'assistant:after',
    'flush',
  ]);
});

it('stops charging the old prompt size against the new one', async () => {
  /* After a compaction the request is small again, so a second compaction
     must not fire on the size the call before it reported. */
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, roomy, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(
        Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
        Stream.runDrain(session.ask('three'))
      ),
  });

  /* Three questions and one summariser. A second summariser would mean the
     session compacted on a number that no longer described it. */
  expect(calls).toHaveLength(4);
});

it('leaves the session alone when the summary call fails, and tries again', async () => {
  /* A summariser that cannot answer must not take the conversation with it.
     The question fails, the turns stand as they were, and the next question
     tries to compact again — the session is still too full not to. */
  const { value, calls } = await runWith({
    replies: [
      full,
      { deltas: [], fail: new ModelError({ reason: 'transport', cause: 'the socket died' }) },
      { deltas: ['the notes'] },
      { deltas: ['after'] },
    ],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(
        Effect.andThen(
          Stream.runDrain(session.ask('one')),
          Effect.result(Stream.runDrain(session.ask('two')))
        ),
        Effect.andThen(Stream.runDrain(session.ask('three')), session.history)
      ),
  });

  /* Four calls: the question, the summary that failed, the summary that did
     not, and the question that followed it. */
  expect(calls).toHaveLength(4);
  expect(texts(value)).toEqual([
    'user:one',
    'assistant:answered',
    'user:',
    'user:three',
    'assistant:after',
  ]);
});

it('refuses to compact while a question is still streaming', async () => {
  /* Compaction rewrites the whole conversation, and a question already in
     flight holds the session as it stood before it was asked, to put back if
     no answer comes. The two together lose the summary from memory while the
     store keeps it, so the session and its record disagree. One session does
     one thing at a time, which is the rule `ask` already follows. */
  const { value, calls } = await runWith({
    replies: [{ deltas: ['said'], stall: true }, { deltas: ['after'] }],
    use: session =>
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(Stream.runDrain(session.ask('why')));
        yield* Effect.sleep('10 millis');
        const refused = yield* Effect.result(session.compact);
        yield* Fiber.interrupt(reading);
        /* The refusal must not hold the lock it did not take, so the session
           still answers. */
        yield* Stream.runDrain(session.ask('and'));
        return { refused, history: yield* session.history };
      }),
  });

  expect(Result.getFailure(value.refused).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/SessionBusyError')
  );
  /* Two calls: the question that stalled, and the one after it. No summary was
     ever asked for. */
  expect(calls).toHaveLength(2);
  expect(texts(value.history)).toEqual(['user:and', 'assistant:after']);
});

it('counts what the summary call cost', async () => {
  /* A summary is a call to the model like any other: it is billed, and a
     caller reading `usage` to know what a session spent must see it. Leaving
     it out under-reports every session that ever compacted. */
  const { value } = await runWith({
    replies: [
      { deltas: ['answered'], usage: { inputTokens: 900, outputTokens: 5 } },
      { deltas: ['the notes'], usage: { inputTokens: 40, outputTokens: 20 } },
      { deltas: ['after'], usage: { inputTokens: 7, outputTokens: 3 } },
    ],
    catalog: catalogWindowed(1000),
    use: session =>
      Effect.andThen(
        Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
        session.usage
      ),
  });

  expect(value).toMatchObject({ inputTokens: 947, outputTokens: 28 });
});

const registry = (...tools: readonly Tool[]) => Layer.succeed(ToolRegistry, { tools });

const namedTool = (name: string, extra?: Partial<Tool>): Tool => ({
  definition: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('ok'),
  ...extra,
});

const questionTool = namedTool('question', { inlineFor: Duration.zero });
const taskTool = namedTool('task');

const optionsWith = (names: readonly string[]) => ({ ...options, tools: names });

const waitDefaultsOf = (request: ModelRequest | undefined): readonly unknown[] =>
  (request?.tools ?? []).map(tool => {
    const { wait } = tool.parameters.properties;
    return typeof wait === 'object' && wait !== null && 'default' in wait
      ? wait.default
      : undefined;
  });

/**
 * The tools sit ahead of the system prompt in every shape, so the summary
 * request must carry the same frozen definitions as the turns around it or the
 * cached prefix breaks from byte 0 on the largest call of the session.
 */
it('asks the summariser with the frozen session tools in order and with their wait defaults', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
  expect(calls[1]?.tools).toEqual(calls[0]?.tools);
  expect(calls[1]?.tools?.map(tool => tool.name)).toEqual(['task', 'question']);
  expect(waitDefaultsOf(calls[1])).toEqual([true, false]);
});

it('asks an explicit summary with the frozen session tools too', async () => {
  const { calls } = await runWith({
    replies: [roomy, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(
        Effect.andThen(Stream.runDrain(session.ask('one')), session.compact),
        Stream.runDrain(session.ask('two'))
      ),
  });

  expect(calls).toHaveLength(3);
  expect(calls[1]?.tools).toEqual(calls[0]?.tools);
});

it('omits tools from the summary when the session offers none', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(calls).toHaveLength(3);
  expect('tools' in (calls[1] ?? {})).toBeFalsy();
});

it('never runs a tool the summariser asks for', async () => {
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
      { deltas: ['after'] },
    ],
    catalog: catalogWindowed(window),
    options: optionsWith(['question']),
    tools: registry(watched),
    use: session =>
      Effect.andThen(
        Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
        session.history
      ),
  });

  expect(ran).toBe(0);
  expect(calls).toHaveLength(3);
  expect(value[2]?.parts).toMatchObject([
    { kind: 'summary', body: 'Summary of the conversation so far:\n\nthe notes' },
  ]);
});

const prefixOf = (request: ModelRequest | undefined): unknown => {
  if (request === undefined) {
    return undefined;
  }
  const messages = assert<{ system: unknown; tools: unknown }>(messagesWire.toBody(request));
  const completions = assert<{
    messages: readonly { role: string }[];
    tools: unknown;
  }>(completionsWire.toBody(request));
  const responses = assert<{ instructions: unknown; tools: unknown }>(
    responsesWire.toBody(request)
  );
  return {
    messages: { system: messages.system, tools: messages.tools },
    chat_completions: { system: completions.messages[0], tools: completions.tools },
    responses: { system: responses.instructions, tools: responses.tools },
  };
};

it('keeps tools and the system prefix byte-identical across all wire shapes', async () => {
  const { calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    options: optionsWith(['task', 'question']),
    tools: registry(taskTool, questionTool),
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('one')), Stream.runDrain(session.ask('two'))),
  });

  expect(prefixOf(calls[1])).toEqual(prefixOf(calls[0]));
});
