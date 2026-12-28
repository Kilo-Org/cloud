/**
 * Proves the two things a session does on its own share one line, in order.
 *
 * A late tool result and a queued message are the same thing to the session: a
 * message it must say when it is free. They are held in one line so the order
 * between them is defined rather than a race, and this run makes them contend
 * for it — the answer to a question the model asked, and a message a person
 * typed after it, both waiting while the session is busy with a third thing.
 *
 * One session, three rounds:
 *
 * - **Several questions in one call.** The model is asked to find out two
 *   things, and the tool takes both at once, with choices. That is the question
 *   tool's richer shape, exercised by a model rather than by a test.
 * - **The answer outlives the request.** The asker takes far longer than the
 *   model waits, so the model is told the question is out and answers without
 *   it.
 * - **A slow message is queued**, and while its round runs the answer lands in
 *   the line behind it. A second message is queued only once the line is seen
 *   holding that answer, so the two are certainly waiting together.
 * - **The order is the order they joined.** The slow message, then the answer,
 *   then the message typed after it — and each round names what it answers.
 */
import { Duration, Effect, Layer, Schedule } from 'effect';
import type { SessionHandle } from '../src/core/handle.js';
import { said } from '../src/core/model.js';
import type { Waiting } from '../src/core/queue.js';
import { openSession } from '../src/core/run.js';
import { type Tool, ToolRegistry } from '../src/core/tool.js';
import {
  type Answer,
  type Asker,
  type Question,
  questionTool,
} from '../src/plugins/tools/question.js';
import { kilo, models, room } from './setup.js';
import { passed, under, wrongIf } from './report.js';
import { watch, type Round } from './rounds.js';

const system =
  'You are a test harness with tools. Call a tool whenever the person names ' +
  'one. When you need something only the person knows, ask with the question ' +
  'tool, and ask everything you need in one call. Answer in one or two short ' +
  "sentences, repeating the person's own words.";

const opening =
  'I want a bicycle. Use the question tool once to ask me two questions in ' +
  'that one call: which colour I want, offering ultramarine and vermilion as ' +
  'choices, and which animal should be on the bell, offering marmoset and ' +
  'kestrel as choices. Then tell me what I picked.';

/* Slow on purpose, and slow by the clock rather than by the token: its round
   must still be running when the answer lands, or the two never wait in the
   line together and the order is not under test. A model asked for a long
   answer writes it in a couple of seconds; a tool that sleeps holds the round
   for as long as it says. */
const slowly = "Call the wait tool once. When it answers, answer with the word 'narwhal'.";

const after = "Answer with the word 'pelican' and nothing else.";

/** What the model actually asked for, kept so the run can say what it saw. */
const takenUp: Question[][] = [];

/** Picks the first choice of every question, slower than any model waits. */
const asker: Asker = questions =>
  Effect.gen(function* () {
    takenUp.push([...questions]);
    yield* Effect.sleep('6 seconds');
    return questions.map((question): Answer => ({
      id: question.id,
      ...(question.choices === undefined || question.choices[0] === undefined
        ? { text: 'ultramarine' }
        : { chosen: [question.choices[0].value] }),
    }));
  });

/** Holds a round open for a known time, so the line is certainly contended. */
const waitTool: Tool = {
  definition: {
    name: 'wait',
    description: 'Waits a while and then answers. Takes nothing.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  run: () => Effect.as(Effect.sleep('10 seconds'), 'Waited.'),
};

const tools = Layer.succeed(ToolRegistry, {
  tools: [questionTool(asker, { inlineFor: Duration.millis(500) }), waitTool],
});

/**
 * Waits until the line holds the answer to the question, and says what it held.
 *
 * It watches the line rather than the clock. Queueing the second message on a
 * timer would prove nothing on a slow day: the two must be seen waiting
 * together, or the order between them was never tested.
 */
const untilAnswerWaits = (session: SessionHandle) =>
  Effect.retry(
    Effect.filterOrFail(
      session.queued,
      waiting => waiting.some(one => one.kind === 'toolResult'),
      () => 'not yet' as const
    ),
    Schedule.spaced('100 millis').pipe(Schedule.upTo({ duration: '60 seconds' }))
  );

/** The line entry that carries the answer to the question. */
const answerIn = (waiting: readonly Waiting[]): Waiting | undefined =>
  waiting.find(one => one.kind === 'toolResult');

const program = (model: string) =>
  Effect.gen(function* () {
    const session = yield* openSession({
      system,
      model,
      maxTokens: room,
      tools: ['question', 'wait'],
    });
    const watching = yield* watch(session, 3, '180 seconds');
    const first = yield* said(session.ask(opening));
    /* The question is still out: the asker sleeps longer than the model waited. */
    const long = yield* session.queue(slowly);
    const waiting = yield* untilAnswerWaits(session);
    const last = yield* session.queue(after);
    const both = yield* session.queued;
    const rounds = yield* watching.done;
    return { first, long, last, waiting, both, rounds, refused: watching.refused };
  });
/** The models that put a question out and left it out. The floor is that one did. */
const asked: string[] = [];

for (const model of models) {
  under(model);

  /* What the tool was asked, from this model only. */
  takenUp.length = 0;

  const ran = await Effect.runPromise(
    Effect.result(Effect.scoped(Effect.provide(program(model), tools.pipe(Layer.merge(kilo())))))
  );
  if (ran._tag === 'Failure') {
    /* `not yet` is the wait giving up: a minute passed and no answer ever
       joined the line, because the model never asked. Whether it calls the tool
       is the model's own — `openai/gpt-5.6-luna` answered the two questions out
       of its own head on 2026-09-06 — and there is no order to test between a
       message and an answer that was never asked for. */
    const why =
      ran.failure === 'not yet' ? 'never left a question outstanding' : String(ran.failure);
    console.log(`model ${model}: ${why}`);
    wrongIf(ran.failure !== 'not yet', `the run failed: ${why}`);
    continue;
  }
  asked.push(model);
  const got = ran.success;

  const rounds = got.rounds;
  const askedFor = takenUp[0] ?? [];

  const answered = answerIn(got.waiting);

  /**
   * Every identifier waiting in the line, in the order it joined.
   *
   * An identifier is made when its entry joins and sorts by when it was made, so
   * sorting them is the join order. Reading it off a snapshot of the line would
   * not do: by the time the caller looks, the session may already have taken the
   * first one out.
   */
  const joined = [got.long, got.last, answered?.id ?? ''].filter(id => id !== '').toSorted();

  /** What one identifier stands for, in words, so a failure reads as an order. */
  const idMarks = (id: string | undefined): string => {
    if (id === got.long) {
      return 'the slow message';
    }
    if (id === got.last) {
      return 'the message typed after';
    }
    return 'the late answer';
  };

  const marks = (round: Round | undefined): string => idMarks(round?.answering[0]);

  /** What the session said in the round that answered one identifier. */
  const textFor = (id: string): string | undefined =>
    rounds.find(round => round.answering.includes(id))?.text;

  console.log('model', model);
  console.log(`\nasked in one call: ${String(askedFor.length)} questions`);
  for (const question of askedFor) {
    const choices = (question.choices ?? []).map(one => one.value).join(', ');
    console.log(`  [${question.id}] ${question.prompt} {${choices}}`);
  }
  console.log(`\nanswered without waiting: ${JSON.stringify(got.first.trim())}`);
  console.log(
    `\nthe line, once the answer had joined it: ${JSON.stringify(got.waiting.map(one => one.kind))}`
  );
  console.log(
    `and once a message was typed after it:  ${JSON.stringify(got.both.map(one => one.kind))}`
  );
  for (const [at, round] of rounds.entries()) {
    const text = round.text.trim().replaceAll('\n', ' ');
    const shown = text.length > 90 ? `${text.slice(0, 90)}…` : text;
    console.log(`\nround ${String(at + 1)} (${marks(round)}): ${JSON.stringify(shown)}`);
  }

  if (takenUp.length !== 1 || askedFor.length < 2) {
    /* It asked one question at a time instead of both in one call, so there is
       no one late answer for a message to contend with and no order between
       them to test. `qwen/qwen3.8-flash` and `deepseek/deepseek-v4-flash` split
       them on 2026-09-06. Putting two questions in one call is the model's
       choice, and `pnpm test:e2e:tool-matrix` is the run that scores it. */
    console.log(
      `the model split the questions across ${String(takenUp.length)} calls, so there is no one answer to order against`
    );
    asked.pop();
    continue;
  }
  wrongIf(
    !askedFor.some(question => (question.choices ?? []).length > 1),
    'the model asked nothing with choices, so the richer shape never ran'
  );
  /* The asker sleeps longer than the model waited, so the word cannot have been
     handed over yet: a model that says it anyway guessed. `google/gemini-3.7-flash`
     guesses it on 2026-09-06. The guess is the model's own and the line it left
     behind is tested the same either way, so it is noted, not failed. */
  if (got.first.toLowerCase().includes('ultramarine')) {
    console.log('the model guessed the answer rather than waiting for it');
  }
  wrongIf(
    answered === undefined,
    'the answer never waited in the line, so nothing ever contended for it'
  );
  wrongIf(
    rounds.length !== 3,
    `the session ran ${String(rounds.length)} rounds of its own, not three`
  );
  /* The one claim this run exists for. The identifiers are made in the order
     they join the line and sort that way, so their order is the order the
     session owes them, whatever the model's speed did to the clock. */
  wrongIf(
    JSON.stringify(rounds.map(round => round.answering)) !== JSON.stringify(joined.map(id => [id])),
    `the rounds answered ${JSON.stringify(rounds.map(marks))}, not ${JSON.stringify(joined.map(idMarks))}`
  );
  wrongIf(
    !(textFor(got.long) ?? '').toLowerCase().includes('narwhal'),
    'the message that held the session open was not answered'
  );
  wrongIf(
    !(textFor(answered?.id ?? '') ?? '').toLowerCase().includes('ultramarine'),
    'the session never told the model what the person answered'
  );
  wrongIf(
    !(textFor(got.last) ?? '').toLowerCase().includes('pelican'),
    'the message typed after the answer was never answered'
  );

  wrongIf(
    got.refused.length > 0,
    `the session was refused ${String(got.refused.length)} of the rounds it ran on its own`
  );
}

under('');
console.log(`\nput a question out: ${String(asked.length)} of ${String(models.length)} models`);
/* The floor under the skip: a line that never held an answer for any model is
   the package, not eleven models each deciding the same way. */
wrongIf(
  asked.length === 0,
  'not one model left a question outstanding, so the line was never tested'
);

passed(
  'two questions went out in one call, and a late answer and a typed ' +
    'message waited in one line and were said in the order they joined it.'
);
