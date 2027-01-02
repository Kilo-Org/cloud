import { Effect, Fiber, Layer, Option, Result, Stream } from 'effect';
import { expect, it } from 'vitest';
import { textIn } from './prompt.js';
import {
  brokenStore,
  catalogWindowed,
  recordingStore,
  run,
  runWith,
  texts,
} from './session-fixture.js';
import { SessionStore, StoreError, type StoredExchange } from './storage.js';
import { textOf, type Turn } from './turn.js';

const window = 1000;
const full = { deltas: ['answered'], usage: { inputTokens: 900, cacheReadTokens: 0 } };

const failingAppendStore = (
  failAt: number
): { readonly seen: string[]; readonly layer: Layer.Layer<SessionStore> } => {
  const seen: string[] = [];
  let appends = 0;
  const layer = Layer.succeed(SessionStore, {
    create: () => Effect.void,
    read: () => Effect.succeed(Option.none()),
    append: ({ turns }: StoredExchange) =>
      Effect.suspend(() => {
        appends += 1;
        if (appends === failAt) {
          return Effect.fail(new StoreError({ operation: 'append', cause: 'the disk is full' }));
        }
        return Effect.sync(() => {
          for (const turn of turns) {
            seen.push(`${turn.role}:${textOf(turn)}`);
          }
        });
      }),
    load: () => Effect.succeed([] as readonly Turn[]),
    flush: () => Effect.void,
  });
  return { seen, layer };
};

const gatedAppendStore = (): {
  readonly seen: string[];
  readonly layer: Layer.Layer<SessionStore>;
  readonly started: Promise<void>;
  readonly release: () => void;
} => {
  const seen: string[] = [];
  let appends = 0;
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const layer = Layer.succeed(SessionStore, {
    create: () => Effect.void,
    read: () => Effect.succeed(Option.none()),
    append: ({ turns }: StoredExchange) =>
      Effect.tryPromise({
        try: async () => {
          appends += 1;
          if (appends === 2) {
            started.resolve();
            await gate.promise;
          }
          for (const turn of turns) {
            seen.push(`${turn.role}:${textOf(turn)}`);
          }
        },
        catch: cause => new StoreError({ operation: 'append', cause }),
      }),
    load: () => Effect.succeed([] as readonly Turn[]),
    flush: () => Effect.void,
  });
  return {
    seen,
    layer,
    started: started.promise,
    release: () => {
      gate.resolve();
    },
  };
};

it('tells the store about every turn and asks it to flush on close', async () => {
  const store = recordingStore();
  await run([{ deltas: ['hello'] }], session => Stream.runDrain(session.ask('hi')), store.layer);
  expect(store.seen).toEqual(['user:hi', 'assistant:hello', 'flush']);
});

it('runs with no store at all', async () => {
  const { value } = await run([{ deltas: ['hello'] }], session =>
    Effect.andThen(Stream.runDrain(session.ask('hi')), Effect.map(session.history, texts))
  );
  expect(value).toEqual(['user:hi', 'assistant:hello']);
});

it('keeps memory and the store agreeing when the store refuses the write', async () => {
  const store = brokenStore('append');
  const { value } = await run(
    [{ deltas: ['x'] }],
    session =>
      Effect.andThen(
        Effect.ignore(Stream.runDrain(session.ask('hi'))),
        Effect.map(session.history, texts)
      ),
    store.layer
  );

  /* Neither holds the exchange. A session that kept a turn the store refused
     would load back from a different turn and miss the cache for good. */
  expect(value).toEqual([]);
  expect(store.seen).toEqual(['flush']);
});

it('reports the store failure to the caller rather than swallowing it', async () => {
  const store = brokenStore('append');
  const failure = await run(
    [{ deltas: ['x'] }],
    session => Effect.result(Stream.runDrain(session.ask('hi'))),
    store.layer
  );

  expect(failure.value).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'harness/StoreError', operation: 'append' },
  });
});

it('closes the session even when the final flush fails', async () => {
  const store = brokenStore('flush');
  const { value } = await run(
    [{ deltas: ['x'] }],
    session => Effect.andThen(Stream.runDrain(session.ask('hi')), Effect.succeed('closed')),
    store.layer
  );

  /* `run.ts` ignores a failing flush on purpose: a close that throws would
     hide the answer the caller already has. The cost is that whatever the
     store still buffered is lost silently, which is the plugin's risk to
     manage. Pinned here so that trade is a decision, not an accident. */
  expect(value).toBe('closed');
  expect(store.seen).toEqual(['user:hi', 'assistant:x']);
});

it('leaves memory untouched when the summary cannot be stored, and retries cleanly', async () => {
  /* An append that fails must not leave a summary turn in memory that the
     store never recorded. The retry must summarise the same transcript and
     then leave memory and the store in agreement. */
  const store = failingAppendStore(2);
  const { value, calls } = await runWith({
    replies: [full, { deltas: ['the notes'] }, { deltas: ['the notes'] }, { deltas: ['after'] }],
    catalog: catalogWindowed(window),
    store: store.layer,
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const failed = yield* Effect.result(Stream.runDrain(session.ask('two')));
        const afterFailure = yield* session.history;
        yield* Stream.runDrain(session.ask('three'));
        const afterRetry = yield* session.history;
        return { failed, afterFailure, afterRetry };
      }),
  });

  expect(Result.getFailure(value.failed).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/StoreError')
  );
  expect(texts(value.afterFailure)).toEqual(['user:one', 'assistant:answered']);
  expect(calls).toHaveLength(4);
  expect(calls[2]?.prompt.messages.map(textIn)).toEqual(calls[1]?.prompt.messages.map(textIn));
  expect(texts(value.afterRetry)).toEqual([
    'user:one',
    'assistant:answered',
    'user:',
    'user:three',
    'assistant:after',
  ]);
  expect(store.seen).toEqual(texts(value.afterRetry));
});

it('keeps memory and the store together when the summary append is interrupted', async () => {
  /* Store writes run as promises and commit even after the fiber asking for
     them is interrupted. The append and the memory update must therefore be
     one uninterruptible region: interruption during the append waits for both
     sides to agree before the compaction fiber unwinds. */
  const store = gatedAppendStore();
  const { value } = await runWith({
    replies: [full, { deltas: ['the notes'] }],
    catalog: catalogWindowed(window),
    store: store.layer,
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const compacting = yield* Effect.forkChild(session.compact);
        yield* Effect.promise(() => store.started);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(compacting));
        yield* Effect.sleep('10 millis');
        store.release();
        yield* Fiber.await(interrupting);
        return yield* session.history;
      }),
  });

  expect(texts(value)).toEqual(['user:one', 'assistant:answered', 'user:']);
  expect(store.seen).toEqual(texts(value));
});

it('keeps memory and the store together when an exchange append is interrupted', async () => {
  /* Interruption during the store append must wait for both the append and the
     answered flag, so the live history keeps the exchange the store recorded
     instead of rolling back past it. */
  const store = gatedAppendStore();
  const { value } = await runWith({
    replies: [{ deltas: ['first'] }, { deltas: ['second'] }],
    store: store.layer,
    use: session =>
      Effect.gen(function* () {
        yield* Stream.runDrain(session.ask('one'));
        const asking = yield* Effect.forkChild(Stream.runDrain(session.ask('two')));
        yield* Effect.promise(() => store.started);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(asking));
        yield* Effect.sleep('10 millis');
        store.release();
        yield* Fiber.await(interrupting);
        return yield* session.history;
      }),
  });

  expect(texts(value)).toEqual(['user:one', 'assistant:first', 'user:two', 'assistant:second']);
  expect(store.seen).toEqual(texts(value));
});
