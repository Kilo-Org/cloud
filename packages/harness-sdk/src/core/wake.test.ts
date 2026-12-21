import { Deferred, Duration, Effect, Fiber, Layer, Queue, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { layerSeededEntropy, seededEntropy } from '../plugins/entropy/seeded.js';
import { fakeModel } from '../plugins/model/fake.js';
import { layerAssembler } from '../plugins/prompt/default.js';
import type { SessionHandle } from './handle.js';
import { openWaiting, silentCatalog } from './session-fixture.js';
import { type Tool, ToolRegistry } from './tool.js';
import { wake, cancelQueued, enqueueMessage, makePending } from './queue.js';

/**
 * The driver waits on one wakeup token for the line. A round it gives up on
 * took nothing out of the line, so somebody has to ring the bell again —
 * otherwise the entries wait on whatever joins next, which for a caller's last
 * message is forever.
 */

it('rings the bell again for a line that still holds something', async () => {
  const taken = await Effect.runPromise(
    Effect.gen(function* () {
      const pending = yield* makePending(seededEntropy(1));
      yield* enqueueMessage(pending, 'still waiting', {});
      /* The driver's take, spending the token the message brought with it. */
      yield* Queue.take(pending.arrived);
      yield* wake(pending);
      return yield* Queue.take(pending.arrived);
    })
  );

  expect(taken).toMatch(/^que_/);
});

it('rings no bell for a line that emptied while the driver waited', async () => {
  const woken = await Effect.runPromise(
    Effect.gen(function* () {
      const pending = yield* makePending(seededEntropy(1));
      const id = yield* enqueueMessage(pending, 'cancelled', {});
      yield* Queue.take(pending.arrived);
      yield* cancelQueued(pending, id);
      yield* wake(pending);
      return yield* Queue.size(pending.arrived);
    })
  );

  expect(woken).toBe(0);
});

/**
 * Advances the test clock far enough for a wait's timeout to fire even when the
 * wait was forked and has not registered its timer yet. Yielding between
 * advances lets the forked wait reach its timeout registration.
 */
const expireWait = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* TestClock.adjust(Duration.minutes(5));
  yield* Effect.yieldNow;
  yield* TestClock.adjust(Duration.minutes(5));
  yield* Effect.yieldNow;
  yield* TestClock.adjust(Duration.minutes(5));
});

const sessionOptions = {
  system: 'sys',
  model: 'claude-opus-5',
  maxTokens: 1024,
  tools: ['slow'],
  inlineFor: Duration.days(1),
};

const cancelledLayers = (started: Deferred.Deferred<boolean>, gate: Deferred.Deferred<boolean>) => {
  const slow: Tool = {
    definition: {
      name: 'slow',
      description: 'slow',
      parameters: { type: 'object', properties: {} },
    },
    run: () =>
      Effect.andThen(Deferred.succeed(started, true), Effect.as(Deferred.await(gate), 'done')),
  };
  const model = fakeModel([
    { deltas: [], calls: [{ id: 'tc_1', name: 'slow', arguments: '{}' }], stop: 'tools' },
    { deltas: ['waited'] },
    { deltas: ['kept'] },
  ]);
  return Layer.mergeAll(
    layerAssembler,
    silentCatalog,
    layerSeededEntropy(1),
    model.layer,
    Layer.succeed(ToolRegistry, { tools: [slow] })
  );
};

const watchContinued = (session: SessionHandle) =>
  Effect.tap(
    Effect.forkChild(Stream.runCollect(Stream.take(session.continued, 1))),
    () => Effect.yieldNow
  );

const cancelWhileDriving = (
  session: SessionHandle,
  started: Deferred.Deferred<boolean>,
  parked: Deferred.Deferred<boolean>
) =>
  Effect.gen(function* () {
    yield* Deferred.await(started);
    const dropped = yield* session.queue('never mind');
    /* The driver is parked on the busy holder before the message is cancelled,
       so the cancellation lands while it waits. */
    yield* Deferred.await(parked);
    const cancelled = yield* session.cancel(dropped);
    yield* expireWait;
    return cancelled;
  });

const cancelledWhileBusy = (
  started: Deferred.Deferred<boolean>,
  gate: Deferred.Deferred<boolean>,
  parked: Deferred.Deferred<boolean>
) =>
  Effect.scoped(
    Effect.flatMap(
      openWaiting(sessionOptions, Effect.asVoid(Deferred.succeed(parked, true))),
      session =>
        Effect.gen(function* () {
          const watching = yield* watchContinued(session);
          const asking = yield* Effect.forkChild(Stream.runDrain(session.ask('start the build')));
          const cancelled = yield* cancelWhileDriving(session, started, parked);
          yield* Deferred.succeed(gate, true);
          yield* Fiber.join(asking);
          const kept = yield* session.queue('carry on');
          return { cancelled, kept, seen: [...(yield* Fiber.join(watching))] };
        })
    )
  );

it('drops a message cancelled while busy without acquiring for an empty round or reporting busy', async () => {
  const started = Effect.runSync(Deferred.make<boolean>());
  const gate = Effect.runSync(Deferred.make<boolean>());
  const parked = Effect.runSync(Deferred.make<boolean>());
  const outcome = await Effect.runPromise(
    Effect.timeout(
      Effect.provide(
        cancelledWhileBusy(started, gate, parked),
        Layer.mergeAll(cancelledLayers(started, gate), TestClock.layer())
      ),
      Duration.seconds(1)
    )
  );

  expect(outcome.cancelled).toBe(true);
  expect(outcome.seen).toHaveLength(1);
  const [first] = outcome.seen;
  expect(first).toBeDefined();
  expect(first !== undefined && 'failed' in first).toBeFalsy();
  expect(first !== undefined && !('failed' in first) ? first.answering : []).toEqual([
    outcome.kept,
  ]);
});
