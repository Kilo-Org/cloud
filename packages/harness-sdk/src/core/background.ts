import { Duration, Effect, PubSub, Queue, Ref, Stream } from 'effect';
import { askHeld, type SessionBusyError, whileFreeWaiting } from './ask.js';
import type { ModelError } from './model.js';
import { type Continued, takeRun, wake, type Waiting } from './queue.js';
import type { StoreError } from './storage.js';
import type { Wiring } from './wiring.js';

/**
 * What the session says when nobody is streaming an answer out of it.
 *
 * Two things reach the model this way. A message a caller queued while the
 * session was busy, and the result of a tool the model stopped waiting for. The
 * second cannot go back as a tool result: the call it belongs to was already
 * answered, and every shape refuses a second result for one call. So it goes
 * back as something the conversation says, in a turn of its own.
 *
 * Either way the session asks the model without anybody having asked a
 * question, and a caller watches through `session.continued`. That is the
 * difference between this and waiting for the next question: a build that
 * finishes, a person who answers ten minutes later, a message typed while the
 * last answer was still arriving — each is work to do at that moment, not at
 * whatever moment somebody next types.
 */

/**
 * How long a round the session started on its own waits for a question in
 * flight before giving up and telling the caller.
 *
 * One session does one thing at a time, so a round that is ready mid-question
 * waits for the current holder's release token. Nothing is lost by waiting:
 * what it will say is already in hand, and the round is built fresh once the
 * session is free.
 */
const busyTimeout = Duration.minutes(5);

const partsIn = (run: readonly Waiting[]) => run.flatMap(one => one.parts);

const idsIn = (run: readonly Waiting[]) => run.map(one => one.id);

/**
 * What the caller is told on `continued` when a round the session started fails.
 *
 * The round is what failed, and the failure goes out on the same stream that
 * carries every other round: a caller who lost their subscription to the first
 * refused round would never hear about any round after it.
 */
const sayFailed =
  (wiring: Wiring, answering: readonly string[]) =>
  (failed: ModelError | StoreError): Effect.Effect<void> =>
    Effect.asVoid(PubSub.publish(wiring.continued, { answering, failed }));

/**
 * One round: what waited goes in as a turn, the model answers, and everything
 * it says reaches whoever is watching.
 *
 * The session is held before anything is taken out of the line, and for the
 * whole round. That order is the point. Taking first and then finding the
 * session busy would leave a message neither waiting nor asked, so a caller
 * looking at `queued` would not see it and `cancel` would say it was too late
 * while nothing had been sent.
 */
const attempt = (wiring: Wiring): Effect.Effect<void, SessionBusyError> =>
  Effect.asVoid(
    whileFreeWaiting(wiring, {
      ready: Effect.map(Ref.get(wiring.pending.waiting), waiting => waiting.length > 0),
      work: Effect.flatMap(takeRun(wiring.pending), (run): Effect.Effect<void> => {
        const answering = idsIn(run);
        const say = (one: Continued) => PubSub.publish(wiring.continued, one);
        /* An empty run is what a cancelled message leaves behind. It starts no
           round rather than asking the model nothing at all. */
        return run.length === 0
          ? Effect.void
          : Stream.runForEach(
              askHeld(wiring)(partsIn(run), run[0]?.options, run[0]?.kind === 'toolResult'),
              event => say({ answering, event })
            ).pipe(Effect.catch(sayFailed(wiring, answering)));
      }),
      wait: busyTimeout,
    })
  );

/**
 * What the driver does with a round it never got to run: tells the caller when
 * the line still holds something.
 *
 * If everything waiting was cancelled while the session stayed busy, there is
 * no round left to fail and nothing to announce.
 */
const giveUp =
  (wiring: Wiring) =>
  (failed: SessionBusyError): Effect.Effect<void> =>
    Effect.flatMap(Ref.get(wiring.pending.waiting), held =>
      held.length === 0
        ? Effect.void
        : Effect.asVoid(PubSub.publish(wiring.continued, { answering: [], failed }))
    );

/**
 * Waits on the line for as long as the session lives.
 *
 * Forked into the session's own scope, so it stops when the session closes and
 * runs whether or not anybody is watching. A queued message that nobody listens
 * for is still asked; only the events go unseen, and the transcript holds them.
 *
 * A round waits for the session to go free on the holder's release token and is
 * given up on when the model or the store refuses it. The failure goes out on
 * `continued` as one more thing that happened, marked with the message it was
 * owed to. It is not a failure of the stream: the driver goes straight back to
 * the line, and a caller who lost their subscription to the first refused
 * round would never hear about any round after it.
 *
 * A wakeup token whose entries were already taken out or cancelled finds an
 * empty line and starts no round at all. When a round finishes, whatever is
 * still waiting gets its token back: a dropped duplicate wakeup must not strand
 * a second queued message.
 */
const drivePending = (wiring: Wiring): Effect.Effect<void> =>
  Effect.forever(
    Effect.andThen(
      Queue.take(wiring.pending.arrived),
      Effect.flatMap(Ref.get(wiring.pending.waiting), waiting =>
        waiting.length === 0
          ? Effect.void
          : attempt(wiring).pipe(
              /* Five minutes of a session that never went free leaves nothing
                 taken out of the line: the entries are still shown by `queued`
                 and can still be cancelled, and the wakeup below retries them. */
              Effect.catch(giveUp(wiring)),
              Effect.andThen(wake(wiring.pending))
            )
      )
    )
  );

/** What a caller reads to see the rounds it did not ask for. */
const continuedOf = (wiring: Wiring): Stream.Stream<Continued> =>
  Stream.fromPubSub(wiring.continued);

export { continuedOf, drivePending };
