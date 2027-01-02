import { Effect, Fiber, type Duration, type Scope, Stream } from 'effect';
import type { SessionHandle } from '../src/core/handle.js';
import type { Continued } from '../src/core/queue.js';

/**
 * Watching the rounds a session runs on its own.
 *
 * A queued message and a late tool result are both answered without anybody
 * calling `ask`, and `session.continued` is where a caller sees that happen.
 * Reading it correctly is subtler than it looks — see `watch` — which is why
 * every run that does it shares one copy rather than keeping several in step.
 */

/** What one round the session ran on its own said, and which message it answers. */
interface Round {
  readonly answering: readonly string[];
  readonly text: string;
}

/** The event of one thing that happened, or nothing when the round failed. */
const eventIn = (one: Continued) => ('failed' in one ? undefined : one.event);

/**
 * True when a round is over rather than paused on a tool.
 *
 * `done` ends one call to the model, and a round that calls a tool makes
 * several. `tools` is the model waiting on a call the session is about to
 * answer, so it is the one stop reason that is not the end of anything. This is
 * how a caller knows a queued message has been answered in full.
 */
const over = (one: Continued): boolean => {
  const event = eventIn(one);
  return event?.kind === 'done' && event.stop !== 'tools';
};

/** A watch that has started: what it has seen, and the wait for the rest. */
interface Watching {
  /** The rounds seen so far. Complete once `done` has answered. */
  readonly rounds: readonly Round[];
  /** The rounds that were refused rather than answered. Empty is the healthy shape. */
  readonly refused: readonly string[];
  /** Waits for `count` rounds or for the deadline, and gives back the rounds. */
  readonly done: Effect.Effect<readonly Round[]>;
  /** Stops the watcher, leaving what it has already seen in `rounds`. */
  readonly stop: Effect.Effect<void>;
}

/**
 * Starts watching the rounds a session runs on its own, and hands back the
 * wait for them.
 *
 * With a `count` it stops after that many ended rounds, refused ones included.
 * Without one it watches for as long as the session does, and the caller stops
 * it with `stop`.
 *
 * **Nothing goes around the reading of `session.continued`.** Both
 * `Effect.timeout(...)` and `Stream.interruptAfter` read the same and are not:
 * either one puts a race around the subscription to the session's feed, the
 * scope of that subscription closes under the race, and the run then either
 * ends at once with nothing or waits forever on a queue no publisher can reach.
 * Measured against a live session on 2026-09-05, both ways, three times.
 *
 * So the reading is forked bare, the deadline is a plain sleep forked beside it
 * when the watch starts, and the race is on awaiting both, where a race costs
 * nothing. What was collected before the deadline is reported rather than
 * thrown away with the failure: two rounds of three is a far better failure to
 * read than none.
 *
 * Refusals are kept on the returned watch rather than in module state, so
 * concurrent conversations never share them.
 */
const watch = (
  session: SessionHandle,
  count: number | undefined,
  within: Duration.Input = '180 seconds'
): Effect.Effect<Watching, never, Scope.Scope> =>
  Effect.gen(function* () {
    const rounds: Round[] = [];
    const refused: string[] = [];
    let ended = 0;
    const held = { answering: [] as readonly string[], text: '' };
    const stream =
      count === undefined
        ? session.continued
        : Stream.takeUntil(
            session.continued,
            one => (over(one) || 'failed' in one) && ++ended === count
          );
    const reading = Stream.runForEach(stream, (one: Continued) =>
      Effect.sync(() => {
        held.answering = one.answering;
        const event = eventIn(one);
        if (event?.kind === 'delta') {
          held.text += event.text;
        }
        /* A refused round is one message's bad news, not the end of the feed.
           The run says so rather than waiting for words that never come. */
        if ('failed' in one) {
          refused.push(String(one.failed));
        }
        if (over(one) || 'failed' in one) {
          rounds.push({ answering: held.answering, text: held.text });
          held.text = '';
        }
      })
    );
    const fiber = yield* Effect.forkScoped(reading);
    const deadline = yield* Effect.forkScoped(Effect.sleep(within));
    const stop = Effect.andThen(Fiber.interrupt(fiber), Fiber.interrupt(deadline)).pipe(
      Effect.asVoid
    );
    return {
      rounds,
      refused,
      stop,
      done: Effect.raceFirst(Fiber.await(fiber), Fiber.await(deadline)).pipe(
        Effect.andThen(stop),
        Effect.as(rounds as readonly Round[])
      ),
    };
  });

export type { Round, Watching };
export { eventIn, over, watch };
