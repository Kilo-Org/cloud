import { Clock, Data, Deferred, Duration, Effect, Fiber, Option, Ref, Stream } from 'effect';
import { compactIfFull, resetFacts } from './compact.js';
import { exchangeFor, remember, rollback } from './exchange.js';
import { type Answer, defaultMaxRounds, roundsFrom } from './loop.js';
import type { ModelError, ModelEvent } from './model.js';
import type { StoreError } from './storage.js';
import type { PartDraft } from './turn.js';
import type { Wiring } from './wiring.js';

/**
 * Something else already holds the session: a question was asked, or a
 * compaction started, while an answer was still streaming. One session does
 * one thing at a time, so the second is refused rather than queued. Wait for
 * the stream to end, then try again.
 */
class SessionBusyError extends Data.TaggedError('harness/SessionBusyError')<{
  readonly sessionId: string;
}> {}

/**
 * What one question may change. Only `maxTokens` may: it never reaches the
 * rendered prefix, so it costs no cache. The model, the system prompt, the
 * effort, and the tools are frozen for the life of the session.
 */
interface AskOptions {
  readonly maxTokens?: number;
}

/** One question's options and whether it continues the turn under way. */
interface AskRequest {
  readonly options: AskOptions | undefined;
  readonly continuing?: boolean;
}

/**
 * Adds the question, then builds the stream of everything that answers it.
 *
 * A turn is added to the session as it is made and to the store only when the
 * whole exchange is done, because a half written exchange would poison the
 * prefix of every later request. If no answer arrives, `rollback` takes the
 * question back out again. What the rounds do is `loop.ts`.
 */
const answerOf = (
  wiring: Wiring,
  input: string | readonly PartDraft[],
  { options, continuing = false }: AskRequest
): Effect.Effect<Answer, ModelError | StoreError> =>
  Effect.gen(function* () {
    /* Before anything else. A session that has filled the window would be
       refused, and compacting after the question was added would summarise the
       question along with the answers it has not had yet. */
    yield* Effect.andThen(resetFacts(wiring), compactIfFull(wiring));
    const exchange = yield* exchangeFor(wiring, input);
    yield* remember(wiring, exchange.question);
    /* A background tool result continues the turn that started the call; any
       other question starts a fresh budget. */
    if (!continuing) {
      yield* Ref.set(wiring.rounds, 0);
    }
    const completed = yield* Ref.get(wiring.rounds);
    const offer = wiring.tools.length > 0 && completed < (wiring.maxRounds ?? defaultMaxRounds);
    const rounds = roundsFrom({ wiring, exchange, options }, offer, completed);
    return Stream.ensuring(rounds, rollback(wiring, exchange));
  });

/**
 * Asks the model with the session already held.
 *
 * It is what `askWith` does once it has the lock, and what the driver in
 * `background.ts` uses under `whileFreeWaiting`: that driver has to hold the
 * session before it takes anything out of the line, or a message could be
 * taken out, find the session busy, and be neither queued nor asked while a
 * caller is looking at it.
 */
const askHeld =
  (wiring: Wiring) =>
  (
    input: string | readonly PartDraft[],
    options?: AskOptions,
    continuing = false
  ): Stream.Stream<ModelEvent, ModelError | StoreError> =>
    Stream.unwrap(answerOf(wiring, input, { options, continuing }));

/** What waiting needs from a session: its name and the holder in flight. */
type SessionLock = Pick<Wiring, 'id' | 'busy'> & {
  /**
   * Optional observer run once a waiting round has parked on the holder's
   * release token and its timeout is registered. Tests use it to serialize on
   * the wait itself rather than guessing at the scheduler; sessions leave it
   * unset.
   */
  readonly onWait?: Effect.Effect<void>;
};

/** What one wait for the session is waiting to run. */
interface WaitingRound<A, E> {
  readonly ready: Effect.Effect<boolean>;
  readonly work: Effect.Effect<A, E>;
  readonly wait: Duration.Duration;
}

/** Takes the session when it is free, answering the token that releases it. */
const tryHold = (wiring: SessionLock): Effect.Effect<Option.Option<Deferred.Deferred<boolean>>> =>
  Effect.flatMap(Ref.get(wiring.busy), held =>
    Option.isSome(held)
      ? Effect.succeed(Option.none<Deferred.Deferred<boolean>>())
      : Effect.flatMap(Deferred.make<boolean>(), release =>
          Ref.modify(wiring.busy, current =>
            Option.isSome(current)
              ? [Option.none<Deferred.Deferred<boolean>>(), current]
              : [Option.some(release), Option.some(release)]
          )
        )
  );

/** Sleeps until the current holder lets the session go. */
const awaitRelease = (wiring: SessionLock): Effect.Effect<void> =>
  Effect.flatMap(Ref.get(wiring.busy), held =>
    Option.match(held, {
      onNone: () => Effect.void,
      onSome: release => Effect.asVoid(Deferred.await(release)),
    })
  );

/** Waits on the current holder for at most `remaining`, interruptibly. */
const waitUntil = (
  wiring: SessionLock,
  remaining: number,
  onWait: Effect.Effect<void> | undefined
): Effect.Effect<boolean> => {
  const waited = Effect.interruptible(
    Effect.timeoutOption(awaitRelease(wiring), Duration.millis(remaining))
  );
  if (onWait === undefined) {
    return Effect.map(waited, Option.isSome);
  }
  return Effect.interruptible(
    Effect.gen(function* () {
      /* Starting the wait in a child makes the timeout and release subscription
         exist before the observer runs, so a test that releases the holder or
         advances the clock on the signal exercises the parked path. */
      const running = yield* Effect.forkChild(waited, { startImmediately: true });
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* onWait;
          return Option.isSome(yield* Fiber.join(running));
        }),
        Fiber.interrupt(running)
      );
    })
  );
};

/** Ends a wait as cancelled, or as busy if the line still wants the session. */
const concludeWait = (
  wiring: SessionLock,
  ready: Effect.Effect<boolean>
): Effect.Effect<Option.Option<Deferred.Deferred<boolean>>, SessionBusyError> =>
  Effect.flatMap(ready, wanted =>
    wanted
      ? Effect.fail(new SessionBusyError({ sessionId: wiring.id }))
      : Effect.succeed(Option.none())
  );

/**
 * Takes the session once the line still wants it and the holder in flight has
 * let it go, bounded by `wait`.
 *
 * The whole effect runs inside the acquire side of `acquireUseRelease`, which
 * is uninterruptible; only the sleep is marked interruptible. Committing
 * `wiring.busy` therefore cannot be interrupted between taking the token and
 * handing it to `acquireUseRelease` to release. `ready` is checked again after
 * every wakeup so entries cancelled while waiting never cause a lock
 * acquisition.
 */
const acquireWaiting = (
  wiring: SessionLock,
  ready: Effect.Effect<boolean>,
  wait: Duration.Duration
): Effect.Effect<Option.Option<Deferred.Deferred<boolean>>, SessionBusyError> => {
  const waitMillis = Duration.toMillis(wait);
  return Effect.flatMap(Clock.currentTimeMillis, started => {
    const loop = (): Effect.Effect<Option.Option<Deferred.Deferred<boolean>>, SessionBusyError> =>
      Effect.gen(function* () {
        const wanted = yield* ready;
        if (!wanted) {
          return Option.none();
        }
        const held = yield* tryHold(wiring);
        if (Option.isSome(held)) {
          return held;
        }
        const remaining = waitMillis - ((yield* Clock.currentTimeMillis) - started);
        if (remaining > 0 && (yield* waitUntil(wiring, remaining, wiring.onWait))) {
          return yield* loop();
        }
        return yield* concludeWait(wiring, ready);
      });
    return loop();
  });
};

/** Lets go of the session and wakes everything waiting on its release token. */
const releaseHeld = (
  wiring: SessionLock,
  release: Deferred.Deferred<boolean>
): Effect.Effect<void> =>
  Effect.flatMap(
    Ref.modify(wiring.busy, current =>
      Option.isSome(current) && current.value === release
        ? [true, Option.none<Deferred.Deferred<boolean>>()]
        : [false, current]
    ),
    released => (released ? Effect.asVoid(Deferred.succeed(release, true)) : Effect.void)
  );

/**
 * Asks the model and streams the reply.
 *
 * One session does one thing at a time: two answers at once would both build
 * on the same prefix, and the second would miss the cache. A second question
 * asked while the first still streams fails with `SessionBusyError`. It is
 * refused rather than queued because a queued question cannot be released
 * under `Stream.merge` — the merged stream holds every child resource until
 * all children finish, so waiting would deadlock, and uninterruptibly.
 */
const askWith =
  (wiring: Wiring) =>
  (
    input: string | readonly PartDraft[],
    options?: AskOptions
  ): Stream.Stream<ModelEvent, ModelError | StoreError | SessionBusyError> =>
    Stream.unwrap(
      Effect.flatMap(
        tryHold(wiring),
        (held): Effect.Effect<Answer, ModelError | StoreError | SessionBusyError> =>
          Option.match(held, {
            onNone: () => Effect.fail(new SessionBusyError({ sessionId: wiring.id })),
            onSome: release =>
              answerOf(wiring, input, { options }).pipe(
                Effect.map(answer => Stream.ensuring(answer, releaseHeld(wiring, release))),
                Effect.onError(() => releaseHeld(wiring, release))
              ),
          })
      )
    );

/**
 * Runs the work only when nothing else holds the session.
 *
 * Compaction rewrites the whole conversation, and a question in flight holds
 * the session as it stood before it was asked, to put back if no answer comes.
 * Both at once lose the summary from memory while the store keeps it. So
 * compaction takes the same lock a question takes, and is refused the same way.
 */
const whileFree = <A, E>(
  wiring: Wiring,
  work: Effect.Effect<A, E>
): Effect.Effect<A, E | SessionBusyError> =>
  Effect.acquireUseRelease(
    Effect.flatMap(tryHold(wiring), held =>
      Option.match(held, {
        onNone: () => Effect.fail(new SessionBusyError({ sessionId: wiring.id })),
        onSome: release => Effect.succeed(release),
      })
    ),
    () => work,
    release => releaseHeld(wiring, release)
  );

/**
 * Runs the work once the session is free and `ready` still says there is
 * something to do, waiting for whoever holds it rather than failing busy.
 *
 * The wait is event driven: it sleeps on the holder's own release token, so a
 * round that becomes ready mid-question starts as soon as that question ends
 * instead of polling for the lock. The timeout bounds only the wait; a round
 * that already started is not interrupted by it. Answers `None` when `ready`
 * became false before the lock was taken.
 */
const whileFreeWaiting = <A, E>(
  wiring: SessionLock,
  { ready, work, wait }: WaitingRound<A, E>
): Effect.Effect<Option.Option<A>, E | SessionBusyError> =>
  Effect.acquireUseRelease(
    acquireWaiting(wiring, ready, wait),
    held =>
      Option.match(held, {
        onNone: () => Effect.succeed(Option.none<A>()),
        onSome: () => Effect.map(work, value => Option.some(value)),
      }),
    (held, _exit) =>
      Option.match(held, {
        onNone: () => Effect.void,
        onSome: release => releaseHeld(wiring, release),
      })
  );

export type { AskOptions };
export { askHeld, askWith, SessionBusyError, whileFree, whileFreeWaiting };
