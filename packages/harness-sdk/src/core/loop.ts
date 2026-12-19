import { Effect, Option, Ref, Stream } from 'effect';
import type { AskOptions } from './ask.js';
import { isFull } from './compact.js';
import {
  called,
  collect,
  commit,
  endRound,
  type Exchange,
  hidden,
  nextRound,
  said,
  thinking,
} from './exchange.js';
import type { ModelError, ModelEvent, ModelRequest } from './model.js';
import { sinceSummary } from './session.js';
import type { StoreError } from './storage.js';
import { definitionsOf, type ToolCall } from './tool.js';
import { callsIn, resultsTurn, runCalls } from './tools.js';
import type { Wiring } from './wiring.js';

/**
 * One question, and every round it takes to answer it.
 *
 * Without tools a question is one request and one reply. With them the model
 * answers by asking for something, the tools answer, and the model is asked
 * again, until it stops asking. All of it is one exchange: one entry in the
 * store, one question in the transcript, one stream to the caller.
 *
 * The loop ends three ways. The model stops asking, which is the usual one. The
 * round ceiling is reached. Or the last request filled enough of the window that
 * the next one would be refused. The last two end the same way, with one more
 * request that offers no tools at all, so the model has to answer in words: an
 * exchange that stopped on a tool result would leave the transcript ending on
 * something the model never replied to, which no shape will take back.
 */

/**
 * The last resort, for a model the catalog does not name a limit for. It is a
 * floor, not an opinion: a caller that cares names a number.
 */
const defaultMaxTokens = 4096;

/**
 * How many times one question may go back to the model. It is a wall against a
 * model that calls the same tool forever, and every round past it is real money.
 */
const defaultMaxRounds = 24;

/**
 * One question beats the session, and the session beats the catalog. The
 * catalog was asked once when the session opened, so there is no lookup here.
 * A catalog that could not answer leaves the package falling back rather than
 * refusing to ask the question.
 */
const ceilingOf = (wiring: Wiring, options: AskOptions | undefined): number => {
  const named = options?.maxTokens ?? wiring.maxTokens;
  if (named !== undefined) {
    return named;
  }
  return Option.match(wiring.facts, {
    onNone: () => defaultMaxTokens,
    onSome: facts => facts.maxOutputTokens ?? defaultMaxTokens,
  });
};

/** The stream one question answers with. */
type Answer = Stream.Stream<ModelEvent, ModelError | StoreError>;

/** What every round of one question shares. */
interface Round {
  readonly wiring: Wiring;
  readonly exchange: Exchange;
  readonly options: AskOptions | undefined;
}

/**
 * The request for one round. `offer` is false on the round that has to end the
 * exchange: the model cannot ask for what it is not given.
 */
const requestFor = (round: Round, offer: boolean): Effect.Effect<ModelRequest> =>
  Effect.gen(function* () {
    const { wiring } = round;
    const { turns } = yield* Ref.get(wiring.state);
    /* Everything from the last summary onward. Before the first compaction
       that is every turn, and the call costs one scan of a list already held. */
    const asked = sinceSummary(turns);
    const maxTokens = ceilingOf(wiring, round.options);
    const tools = offer ? definitionsOf(wiring.tools, wiring.inlineFor) : [];
    return {
      prompt: wiring.assembler.assemble({ system: wiring.system, turns: asked }),
      model: wiring.model,
      maxTokens,
      ...(wiring.effort === undefined ? {} : { effort: wiring.effort }),
      cacheKey: wiring.id,
      ...(tools.length === 0 ? {} : { tools }),
    };
  });

/** The tool-call decision for the round that just finished. */
type Settled = Ref.Ref<Option.Option<readonly ToolCall[]>>;

/** Where a round's events go and what it remembers. */
interface Listening {
  readonly offered: boolean;
  readonly settled: Settled;
}

/** Everything one round hears, kept where it belongs. */
const heard = (
  round: Round,
  listening: Listening,
  event: ModelEvent
): Effect.Effect<void, StoreError> => {
  switch (event.kind) {
    case 'delta': {
      return said(round.exchange.spoken, event.text);
    }
    case 'reasoning': {
      return thinking(round.exchange.spoken, event);
    }
    case 'redacted': {
      return hidden(round.exchange.spoken, event.data);
    }
    case 'toolCall': {
      return called(round.exchange.spoken, event.call);
    }
    case 'done': {
      return Effect.gen(function* () {
        const turn = yield* endRound(round.wiring, round.exchange, event);
        const calls = listening.offered && event.stop === 'tools' ? callsIn(turn) : [];
        yield* Ref.set(listening.settled, Option.some(calls));
        /* The write happens while the `done` event is still being handled, so
           a caller that closes the session on the last event cannot lose the
           exchange between the event and the end of the stream. */
        if (calls.length === 0) {
          yield* commit(round.wiring, round.exchange);
        }
      });
    }
    /* Made here, from a tool, and never by the model. It is on the stream for
       the caller to show, and there is nothing to collect. */
    case 'toolResult': {
      return Effect.void;
    }
  }
};

/** Whether the model may be asked once more with its tools in hand. */
const mayContinue = (wiring: Wiring, rounds: number): Effect.Effect<boolean> =>
  Effect.map(isFull(wiring), full => !full && rounds < (wiring.maxRounds ?? defaultMaxRounds));

const roundsFrom = (round: Round, offer: boolean, rounds = 1): Answer =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* nextRound(round.exchange);
      const request = yield* requestFor(round, offer);
      const settled = yield* Ref.make<Option.Option<readonly ToolCall[]>>(Option.none());
      const listening: Listening = { offered: offer, settled };
      return round.wiring.client.stream(request).pipe(
        Stream.tap(event => heard(round, listening, event)),
        Stream.concat(Stream.unwrap(afterRound(round, rounds, settled)))
      );
    })
  );

/**
 * Runs what the round asked for, and decides whether there is another.
 *
 * The results reach the caller as events of their own, so a harness can show
 * what its tools did without reading the transcript back.
 */
const answering = (
  round: Round,
  calls: readonly ToolCall[],
  rounds: number
): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const results = yield* runCalls(round.wiring, calls);
    yield* collect(round.wiring, round.exchange, yield* resultsTurn(round.wiring, results));
    const again = yield* mayContinue(round.wiring, rounds);
    const events = results.map((result): ModelEvent => ({ kind: 'toolResult', result }));
    return Stream.concat(Stream.fromIterable(events), roundsFrom(round, again, rounds + 1));
  });

/**
 * What happens when a round's stream ends: either the exchange is written, or
 * the tools run and the model is asked again.
 */
const afterRound = (
  round: Round,
  rounds: number,
  settled: Settled
): Effect.Effect<Answer, StoreError> =>
  Effect.gen(function* () {
    const decided = yield* Ref.get(settled);
    if (Option.isSome(decided) && decided.value.length > 0) {
      return yield* answering(round, decided.value, rounds);
    }
    if (Option.isNone(decided)) {
      /* The `done` handler writes it, so a stream that ends without one still
         has this path to fall back on. */
      const answered = yield* Ref.get(round.exchange.answered);
      if (!answered) {
        yield* commit(round.wiring, round.exchange);
      }
    }
    return Stream.empty;
  });

export type { Answer, Round };
export { defaultMaxRounds, defaultMaxTokens, roundsFrom };
