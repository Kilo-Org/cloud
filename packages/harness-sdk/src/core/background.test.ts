import { Deferred, Duration, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { layerSeededEntropy } from '../plugins/entropy/seeded.js';
import { fakeModel } from '../plugins/model/fake.js';
import { layerAssembler } from '../plugins/prompt/default.js';
import type { ModelEvent } from './model.js';
import { openWaiting, recordingStore, runWith, silentCatalog } from './session-fixture.js';
import { type Tool, ToolFailure, ToolRegistry } from './tool.js';

/**
 * What happens to a call the model stopped waiting for.
 *
 * Every tool can be backgrounded, and the harness decides when, not the tool.
 * The model is told the call is still running and carries on; the work keeps
 * going; and when it finally answers, the session starts a round of its own to
 * say so. Nothing about that is optional or opt-in — a person answering a
 * question, a build finishing, a deploy landing: all of them outlive a request,
 * and a harness that could only wait would be useless for every one of them.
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
  /* Nothing waits: every call to this session's tool is backgrounded at once. */
  inlineFor: Duration.zero,
};

const call = { id: 'tc_1', name: 'slow', arguments: '{}' };

const resultsIn = (events: readonly ModelEvent[]) =>
  events.filter(event => event.kind === 'toolResult').map(event => event.result);

/** The text of every request, so a test can see what the model was told. */
const askedWith = (parts: readonly { readonly kind: string }[]): readonly string[] =>
  parts.filter(part => part.kind === 'text').map(part => String(Reflect.get(part, 'text')));

it('tells the model a call is still running rather than holding the request open', async () => {
  const { value, calls } = await runWith({
    options,
    tools: registry(
      /* Never answers while the question is in flight. A harness that waited on
         this would sit on an open request until the provider gave up. */
      tool('slow', () => Effect.never)
    ),
    replies: [{ deltas: [], calls: [call], stop: 'tools' }, { deltas: ['I will wait'] }],
    use: session =>
      Effect.map(Stream.runCollect(session.ask('start the build')), chunk => [...chunk]),
  });

  const [result] = resultsIn(value);
  expect(result).toMatchObject({ callId: 'tc_1', failed: false });
  expect(result?.body).toContain('still running');
  /* The exchange finished. The model answered on top of a call it never got. */
  expect(calls).toHaveLength(2);
});

it('starts a round of its own when the call finally answers', async () => {
  const store = recordingStore();
  const seen = await runWith({
    options,
    store: store.layer,
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['the build passed'] },
    ],
    tools: registry(tool('slow', () => Effect.succeed('exit 0'))),
    use: session =>
      Effect.gen(function* () {
        /* Watch before asking, so the round the session starts on its own has
           somewhere to go the moment it happens. */
        const watching = yield* Effect.forkChild(
          Stream.runCollect(Stream.take(session.continued, 2))
        );
        yield* Stream.runDrain(session.ask('start the build'));
        return [...(yield* Fiber.join(watching))];
      }),
  });

  /* Nobody asked a question. The result landing is what started the round. */
  const deltas = seen.value.flatMap(one =>
    'failed' in one || one.event.kind !== 'delta' ? [] : [one.event.text]
  );
  expect(deltas).toEqual(['the build passed']);
  /* And the request carried the answer as something the conversation said,
     never as a second result for a call that was already answered. */
  const said = askedWith(seen.calls[2]?.prompt.messages.at(-1)?.parts ?? []);
  expect(said.join('')).toContain('exit 0');
  expect(said.join('')).toContain('has finished');
});

it('reports a zero-wait call later without tracking it as running', async () => {
  const started = Effect.runSync(Deferred.make<boolean>());
  const gate = Effect.runSync(Deferred.make<string>());
  const { value, calls } = await runWith({
    options,
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['the build passed'] },
    ],
    tools: registry(
      tool('slow', () => Effect.andThen(Deferred.succeed(started, true), Deferred.await(gate)))
    ),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* Effect.forkChild(
          Stream.runDrain(Stream.take(session.continued, 2))
        );
        const asking = yield* Effect.forkChild(Stream.runDrain(session.ask('start the build')));
        yield* Deferred.await(started);
        const running = yield* session.running;
        const backgrounded = yield* session.background(call.id);
        yield* Fiber.join(asking);
        yield* Deferred.succeed(gate, 'exit 0');
        yield* Fiber.join(watching);
        return { running, backgrounded };
      }),
  });

  /* A zero-wait call never joins the running map: it cannot be sent away. */
  expect(value.running).toEqual([]);
  expect(value.backgrounded).toBe(false);
  /* And its work still runs to completion and reports in a round of its own. */
  const said = askedWith(calls[2]?.prompt.messages.at(-1)?.parts ?? []).join('');
  expect(said).toContain('exit 0');
  expect(said).toContain('has finished');
});

it('writes the round it started on its own, like any other exchange', async () => {
  const store = recordingStore();
  await runWith({
    options,
    store: store.layer,
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['the build passed'] },
    ],
    tools: registry(tool('slow', () => Effect.succeed('exit 0'))),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* Effect.forkChild(
          Stream.runDrain(Stream.take(session.continued, 2))
        );
        yield* Stream.runDrain(session.ask('start the build'));
        yield* Fiber.await(watching);
      }),
  });

  /* Two exchanges: the one that was asked for, and the one the session ran on
     its own. The second is in the store like anything else. */
  expect(store.seen).toEqual([
    'user:start the build',
    'assistant:',
    'user:',
    'assistant:I will wait',
    expect.stringContaining('user:The slow call you made earlier'),
    'assistant:the build passed',
    'flush',
  ]);
});

it('tells the model a backgrounded call failed, in the round it starts', async () => {
  const { calls } = await runWith({
    options,
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['it did not work'] },
    ],
    tools: registry(tool('slow', () => Effect.fail(new ToolFailure({ cause: 'exit 1' })))),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* Effect.forkChild(
          Stream.runDrain(Stream.take(session.continued, 2))
        );
        yield* Stream.runDrain(session.ask('start the build'));
        yield* Fiber.await(watching);
      }),
  });

  const said = askedWith(calls[2]?.prompt.messages.at(-1)?.parts ?? []).join('');
  expect(said).toContain('has failed');
  expect(said).toContain('exit 1');
});

it('waits for the question in flight rather than asking over it', async () => {
  const gate = Effect.runSync(Deferred.make<boolean>());
  const { calls } = await runWith({
    options,
    replies: [
      { deltas: [], calls: [call], stop: 'tools' },
      { deltas: ['I will wait'] },
      { deltas: ['and now the build'] },
    ],
    /* Answers immediately, so the result lands while the second round of the
       first question is still streaming. */
    tools: registry(tool('slow', () => Effect.as(Deferred.await(gate), 'exit 0'))),
    use: session =>
      Effect.gen(function* () {
        const watching = yield* Effect.forkChild(
          Stream.runDrain(Stream.take(session.continued, 2))
        );
        yield* Deferred.succeed(gate, true);
        yield* Stream.runDrain(session.ask('start the build'));
        yield* Fiber.await(watching);
      }),
  });

  /* Three calls and not four: the round the session started waited for the
     question, rather than running beside it and missing the cache. */
  expect(calls).toHaveLength(3);
  expect(askedWith(calls[2]?.prompt.messages.at(-1)?.parts ?? []).join('')).toContain('exit 0');
});

it('continues nothing on its own when nothing is waiting', async () => {
  const { calls } = await runWith({
    replies: [{ deltas: ['hello'] }],
    use: session =>
      Effect.andThen(
        Stream.runDrain(session.ask('hi')),
        /* Nothing joined the line, so this ends on the timeout rather than on
           an event, and the session is none the worse for it. */
        Effect.ignore(Effect.timeout(Stream.runDrain(session.continued), Duration.millis(30)))
      ),
  });

  expect(calls).toHaveLength(1);
});

const layersForRelease = (
  started: Deferred.Deferred<boolean>,
  gate: Deferred.Deferred<boolean>
) => {
  const slow = tool('slow', () =>
    Effect.andThen(Deferred.succeed(started, true), Effect.as(Deferred.await(gate), 'exit 0'))
  );
  const model = fakeModel([
    { deltas: [], calls: [call], stop: 'tools' },
    { deltas: ['I will wait'] },
    { deltas: ['the queued round ran'] },
  ]);
  return Layer.mergeAll(
    layerAssembler,
    silentCatalog,
    layerSeededEntropy(1),
    model.layer,
    registry(slow)
  );
};

it('starts a queued round when the session releases, without advancing the clock', async () => {
  const started = Effect.runSync(Deferred.make<boolean>());
  const gate = Effect.runSync(Deferred.make<boolean>());
  const parked = Effect.runSync(Deferred.make<boolean>());
  const layers = layersForRelease(started, gate);
  const program = Effect.scoped(
    Effect.flatMap(
      openWaiting(
        { ...options, tools: ['slow'], inlineFor: Duration.minutes(1) },
        Effect.asVoid(Deferred.succeed(parked, true))
      ),
      session =>
        Effect.gen(function* () {
          const watching = yield* Effect.forkChild(
            Stream.runCollect(Stream.take(session.continued, 1))
          );
          const asking = yield* Effect.forkChild(Stream.runDrain(session.ask('start the build')));
          yield* Deferred.await(started);
          yield* session.queue('carry on');
          /* The driver is parked on the holder's release token before the gate
             opens, so the wakeup has to come from the release itself and not
             from a poll. */
          yield* Deferred.await(parked);
          yield* Deferred.succeed(gate, true);
          yield* Fiber.join(asking);
          return [...(yield* Fiber.join(watching))];
        })
    )
  );

  const seen = await Effect.runPromise(
    Effect.timeout(
      Effect.provide(program, Layer.mergeAll(layers, TestClock.layer())),
      Duration.seconds(1)
    )
  );
  const deltas = seen.flatMap(one =>
    'failed' in one || one.event.kind !== 'delta' ? [] : [one.event.text]
  );
  expect(deltas).toEqual(['the queued round ran']);
});
