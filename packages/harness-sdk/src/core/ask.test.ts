import { Deferred, Duration, Effect, Fiber, Option, Ref, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { whileFreeWaiting } from './ask.js';

/**
 * Waiting for the holder in flight: the release token wakes a round, the wait
 * expires without taking the session, and an interruption never leaves the
 * lock held or a child wait behind.
 */

interface LockWiring {
  readonly id: string;
  readonly busy: Ref.Ref<Option.Option<Deferred.Deferred<boolean>>>;
}

interface WaitingWiring {
  readonly wiring: LockWiring;
  readonly busy: LockWiring['busy'];
  readonly holder: Deferred.Deferred<boolean>;
}

const waitingWiring = (): Effect.Effect<WaitingWiring> =>
  Effect.gen(function* () {
    const holder = yield* Deferred.make<boolean>();
    const busy = yield* Ref.make<Option.Option<Deferred.Deferred<boolean>>>(Option.some(holder));
    return { wiring: { id: 'ses_wake', busy }, busy, holder };
  });

const announce = (entered: Deferred.Deferred<boolean>): Effect.Effect<boolean> =>
  Effect.andThen(Deferred.succeed(entered, true), Effect.succeed(true));

const releaseHolder = (
  wiring: LockWiring,
  holder: Deferred.Deferred<boolean>
): Effect.Effect<void> =>
  Effect.andThen(Ref.set(wiring.busy, Option.none()), Deferred.succeed(holder, true));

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
          yield* expireWait;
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

it('interrupts while the wait observer is still running', async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { wiring, busy } = yield* waitingWiring();
        const entered = yield* Deferred.make<boolean>();
        const waiting = yield* Effect.forkDetach(
          whileFreeWaiting(
            {
              ...wiring,
              onWait: Effect.andThen(Deferred.succeed(entered, true), Effect.never),
            },
            { ready: Effect.succeed(true), work: Effect.void, wait: Duration.minutes(5) }
          )
        );
        yield* Deferred.await(entered);
        const interrupted = yield* Effect.timeoutOption(
          Fiber.interrupt(waiting),
          Duration.millis(100)
        );
        return { interrupted: Option.isSome(interrupted), busy: yield* Ref.get(busy) };
      })
    )
  );

  expect(outcome.interrupted).toBe(true);
  expect(Option.isSome(outcome.busy)).toBe(true);
});
