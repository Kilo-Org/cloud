import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Result,
  Stream,
} from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { layerSeededEntropy, seededEntropy } from '../plugins/entropy/seeded.js';
import { fakeModel } from '../plugins/model/fake.js';
import { layerAssembler } from '../plugins/prompt/default.js';
import { whileFreeWaiting } from './ask.js';
import type { SessionHandle } from './handle.js';
import { openWaiting, silentCatalog } from './session-fixture.js';
import { type Tool, ToolRegistry } from './tool.js';
import { wake, cancelQueued, enqueueMessage, makePending } from './queue.js';

/**
 * The driver waits on one token per entry that joined the line. A round it gives
 * up on took nothing out of the line, but the token that pointed at it is spent,
 * so somebody has to ring the bell again — otherwise the entries wait on
 * whatever joins next, which for a caller's last message is forever.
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

interface LockWiring {
  readonly id: string;
  readonly busy: Ref.Ref<Option.Option<Deferred.Deferred<void>>>;
}

const waitingWiring = (): Effect.Effect<{
  readonly wiring: LockWiring;
  readonly busy: LockWiring['busy'];
  readonly holder: Deferred.Deferred<void>;
}> =>
  Effect.gen(function* () {
    const holder = yield* Deferred.make<void>();
    const busy = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.some(holder));
    return { wiring: { id: 'ses_wake', busy }, busy, holder };
  });

const announce = (
  entered: Deferred.Deferred<boolean>,
  answer: Effect.Effect<boolean> = Effect.succeed(true)
): Effect.Effect<boolean> => Effect.andThen(Deferred.succeed(entered, true), answer);

const releaseHolder = (wiring: LockWiring, holder: Deferred.Deferred<void>): Effect.Effect<void> =>
  Effect.andThen(Ref.set(wiring.busy, Option.none()), Deferred.complete(holder, Effect.void));

const interruptedWhileWaiting = () =>
  Effect.gen(function* () {
    const { wiring, busy } = yield* waitingWiring();
    const entered = yield* Deferred.make<boolean>();
    const waiting = yield* Effect.forkChild(
      whileFreeWaiting(wiring, {
        ready: announce(entered),
        work: Effect.void,
        wait: Duration.minutes(5),
      })
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(waiting);
    yield* Fiber.await(waiting);
    return { busy: yield* Ref.get(busy) };
  });

const interruptedWhileWorking = (wiring: LockWiring) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<boolean>();
    const gate = yield* Deferred.make<boolean>();
    const working = yield* Effect.forkChild(
      whileFreeWaiting(wiring, {
        ready: Effect.succeed(true),
        work: Effect.andThen(Deferred.succeed(started, true), Deferred.await(gate)),
        wait: Duration.minutes(5),
      })
    );
    yield* Deferred.await(started);
    const during = yield* Ref.get(wiring.busy);
    yield* Fiber.interrupt(working);
    yield* Fiber.await(working);
    return { during, after: yield* Ref.get(wiring.busy) };
  });

it('reports busy after the wait expires without taking the held session', async () => {
  const outcome = await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.gen(function* () {
          const { wiring, busy } = yield* waitingWiring();
          const parked = yield* Deferred.make<boolean>();
          const ran = yield* Ref.make(false);
          const waiting = yield* Effect.forkChild(
            Effect.result(
              whileFreeWaiting(
                { ...wiring, onWait: Effect.asVoid(Deferred.succeed(parked, true)) },
                {
                  ready: Effect.succeed(true),
                  work: Ref.set(ran, true),
                  wait: Duration.minutes(5),
                }
              )
            )
          );
          /* The signal fires only once the timeout is registered, so advancing
             the clock here exercises the timer path rather than a remaining
             budget that already elapsed. */
          yield* Deferred.await(parked);
          yield* TestClock.adjust(Duration.minutes(5));
          return {
            outcome: yield* Fiber.join(waiting),
            busy: yield* Ref.get(busy),
            ran: yield* Ref.get(ran),
          };
        })
      ),
      TestClock.layer()
    )
  );

  expect(Result.getFailure(outcome.outcome).pipe(Option.map(error => error._tag))).toStrictEqual(
    Option.some('harness/SessionBusyError')
  );
  expect(outcome.ran).toBeFalsy();
  expect(Option.isSome(outcome.busy)).toBe(true);
});

it('does not take the session for a cancelled round when the holder releases', async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wiring, busy, holder } = yield* waitingWiring();
        const ready = yield* Ref.make(true);
        const parked = yield* Deferred.make<boolean>();
        const ran = yield* Ref.make(false);
        const waiting = yield* Effect.forkChild(
          whileFreeWaiting(
            { ...wiring, onWait: Effect.asVoid(Deferred.succeed(parked, true)) },
            {
              ready: Ref.get(ready),
              work: Ref.set(ran, true),
              wait: Duration.minutes(5),
            }
          )
        );
        yield* Deferred.await(parked);
        yield* Ref.set(ready, false);
        yield* releaseHolder(wiring, holder);
        return {
          value: yield* Fiber.join(waiting),
          busy: yield* Ref.get(busy),
          ran: yield* Ref.get(ran),
        };
      })
    )
  );

  expect(Option.isNone(outcome.value)).toBe(true);
  expect(outcome.ran).toBeFalsy();
  expect(Option.isNone(outcome.busy)).toBe(true);
});

it('does not leak the lock when waiting or work is interrupted', async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const waited = yield* interruptedWhileWaiting();
        const { wiring, holder } = yield* waitingWiring();
        yield* releaseHolder(wiring, holder);
        const worked = yield* interruptedWhileWorking(wiring);
        return { waited, worked };
      })
    )
  );

  expect(Option.isSome(outcome.waited.busy)).toBe(true);
  expect(Option.isSome(outcome.worked.during)).toBe(true);
  expect(Option.isNone(outcome.worked.after)).toBe(true);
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

const expireWait = Effect.gen(function* () {
  yield* TestClock.adjust(Duration.minutes(5));
  yield* Effect.yieldNow;
  yield* TestClock.adjust(Duration.minutes(5));
  yield* Effect.yieldNow;
});

const watchContinued = (session: SessionHandle) =>
  Effect.tap(
    Effect.forkChild(Stream.runCollect(Stream.take(session.continued, 1)), {
      startImmediately: true,
    }),
    () => Effect.yieldNow
  );

it('drops a message cancelled while busy without acquiring for an empty round or reporting busy', async () => {
  const started = Effect.runSync(Deferred.make<boolean>());
  const gate = Effect.runSync(Deferred.make<boolean>());
  const parked = Effect.runSync(Deferred.make<boolean>());
  const layers = cancelledLayers(started, gate);
  const program = Effect.scoped(
    Effect.flatMap(
      openWaiting(sessionOptions, Effect.asVoid(Deferred.succeed(parked, true))),
      session =>
        Effect.gen(function* () {
          const watching = yield* watchContinued(session);
          const asking = yield* Effect.forkChild(Stream.runDrain(session.ask('start the build')));
          yield* Deferred.await(started);
          const dropped = yield* session.queue('never mind');
          /* The driver is parked on the busy holder before the message is
             cancelled, so the cancellation lands while it waits. */
          yield* Deferred.await(parked);
          const cancelled = yield* session.cancel(dropped);
          yield* expireWait;
          yield* Deferred.succeed(gate, true);
          yield* Fiber.join(asking);
          const kept = yield* session.queue('carry on');
          return {
            cancelled,
            kept,
            seen: [...(yield* Fiber.join(watching))],
          };
        })
    )
  );
  const outcome = await Effect.runPromise(
    Effect.timeout(
      Effect.provide(program, Layer.mergeAll(layers, TestClock.layer())),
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
