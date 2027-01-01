import { Effect, Option, Ref, Stream } from 'effect';
import { factsOf, factsOutcome } from './facts.js';
import { ModelError, type ModelUsage, type StopReason } from './model.js';
import { sessionRequest } from './request.js';
import { appendTurn } from './session.js';
import { onStore, type StoreError } from './storage.js';
import { countUsage } from './usage.js';
import { makeTurn } from './turn.js';
import type { Wiring } from './wiring.js';

/**
 * Compaction: the conversation is replaced by a summary of itself.
 *
 * A session grows until the model refuses the request. The answer is the simple
 * one: summarise everything into a single message, start the next request with
 * that summary, and replay nothing else.
 *
 * The shape matters. Summarising the old turns and keeping the recent ones
 * verbatim looks better and is refused: a thinking block is signed against the
 * whole history that stood when it was produced, so a retained turn replayed
 * after a summary fails on its signature. Nothing carried over here is tied to
 * the old transcript.
 *
 * Compaction throws the model cache away, because every byte of the prefix
 * changes. That is the price of the session continuing at all.
 */

/**
 * What the summariser is told to keep.
 *
 * Everything before the summary is gone from the prompt, so the summary is all
 * the model will have of that work. A summariser left to its own judgement
 * writes a readable paragraph and drops the identifiers.
 */
const instruction =
  'Summarise the conversation above so it can continue without the earlier messages. ' +
  'Keep every fact, decision, name, number, identifier, file path, and open question ' +
  'that a later turn could need. Write compact notes, not prose. ' +
  'Add nothing that was not said, do not answer anything, and do not call any tools.';

/** How the summary is introduced, so the model reads it as the record, not as a question. */
const heading = 'Summary of the conversation so far:';

/** The completed exchange occupies both its input and its generated answer. */
const promptedOf = (usage: ModelUsage): number =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;

/**
 * The share of the window a session may fill before it compacts. It leaves room
 * for the answer and for the question that triggers the check.
 */
const defaultCompactAt = 0.8;

/**
 * Whether the last call filled enough of the window to compact now.
 *
 * The provider's token counts include the completed answer, which occupies
 * context before the next question. A catalog that names no window never
 * compacts: guessing one could truncate a conversation that fit.
 */
const windowOf = (wiring: Wiring): Effect.Effect<Option.Option<number>> =>
  factsOf(wiring).pipe(
    Effect.map(facts => Option.fromNullishOr(facts.contextWindow)),
    Effect.orElseSucceed(() => Option.none())
  );

const isFull = (wiring: Wiring): Effect.Effect<boolean> =>
  Effect.zipWith(Ref.get(wiring.prompted), windowOf(wiring), (prompted, window) =>
    Option.match(window, {
      onNone: () => false,
      onSome: size => prompted >= size * (wiring.compactAt ?? defaultCompactAt),
    })
  );

/**
 * Checks that a summary reply is one, rather than an empty record or a tool
 * request that would drop the earlier conversation from the model's context.
 */
const checkedSummary = (said: string, stop: StopReason): Effect.Effect<string, ModelError> => {
  if (stop === 'tools') {
    return Effect.fail(
      new ModelError({ reason: 'stream', cause: 'the summariser asked for a tool' })
    );
  }
  if (said.length === 0) {
    return Effect.fail(
      new ModelError({ reason: 'stream', cause: 'the summariser returned no text' })
    );
  }
  return Effect.succeed(said);
};

/**
 * Asks the model to summarise what the session holds now.
 *
 * The counts go into the session's total. A summary is a call like any other
 * and is billed like one, so a caller reading `usage` to know what a session
 * spent must see it; leaving it out under-reports every session that ever
 * compacted.
 */
const summaryOf = (wiring: Wiring): Effect.Effect<string, ModelError> =>
  Effect.gen(function* () {
    const facts = yield* factsOutcome(wiring);
    const session = yield* Ref.get(wiring.state);
    const request = sessionRequest(wiring, session, {
      maxTokens: wiring.summaryTokens ?? defaultSummaryTokens,
      instruction,
    });
    return yield* wiring.client.stream(request, facts).pipe(
      Stream.tap(event => (event.kind === 'done' ? countUsage(wiring, event) : Effect.void)),
      Stream.runFold(
        (): { said: string; stop: StopReason } => ({ said: '', stop: 'unknown' }),
        (held, event) => {
          if (event.kind === 'delta') {
            held.said += event.text;
          } else if (event.kind === 'done') {
            held.stop = event.stop;
          }
          return held;
        }
      ),
      Effect.flatMap(({ said, stop }) => checkedSummary(said, stop))
    );
  });

/**
 * The ceiling on a summary. It is a wall, not a target: a summariser that runs
 * past it produces a summary cut off mid-note, which is worse than a short one.
 */
const defaultSummaryTokens = 2048;

/**
 * Replaces the conversation with a summary of itself.
 *
 * The summary is a turn like any other, so it is written to the store and read
 * back by a session that is continued later. The turns before it stay where
 * they are: they are the record of what happened, and only the prompt starts
 * after them.
 */
const compactSession = (wiring: Wiring): Effect.Effect<void, ModelError | StoreError> =>
  Effect.gen(function* () {
    const said = yield* summaryOf(wiring);
    const turn = yield* makeTurn(wiring.entropy, {
      sessionId: wiring.id,
      role: 'user',
      parts: [{ kind: 'summary', body: `${heading}\n\n${said}` }],
    });
    /* The next request starts from the summary, so what the last one cost says
       nothing about what the next one will, in memory and in the store alike.
       Persist first: a failed append must not leave a summary in memory that
       the store rejected. The append and the memory update share one
       uninterruptible region: store writes are asynchronous and commit even
       after the fiber is interrupted, so interruption must not land between
       the store committing the summary and memory applying it. */
    yield* Effect.uninterruptible(
      Effect.flatMap(
        onStore(wiring.store, plugin =>
          plugin.append({ sessionId: wiring.id, turns: [turn], prompted: 0 })
        ),
        () =>
          Effect.all(
            [
              Ref.update(wiring.state, session => appendTurn(session, turn)),
              Ref.set(wiring.prompted, 0),
            ],
            { discard: true }
          )
      )
    );
  });

/** Compacts when the last call filled the window, and does nothing otherwise. */
const compactIfFull = (wiring: Wiring): Effect.Effect<void, ModelError | StoreError> =>
  Effect.flatMap(isFull(wiring), full => (full ? compactSession(wiring) : Effect.void));

export { cachedFacts, factsOf, factsOutcome, resetFacts } from './facts.js';
export { compactIfFull, compactSession, defaultCompactAt, isFull, promptedOf };
