import { Duration, Effect, Option } from 'effect';
import { expect, it } from 'vitest';
import { asked, bench, options } from './resume-fixture.js';
import { cloneSession, continueSession } from './resume.js';
import { openSession } from './run.js';
import { SessionStore } from './storage.js';
import { texts } from './session-fixture.js';
import type { Tool } from './tool.js';

/** A tool the registry holds. */
const named = (name: string): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('done'),
});

/**
 * Moving a conversation to another effort. A session freezes its effort with
 * its model, so a new effort is a copy, the same as a new model.
 */
it('opens the copy on the effort it was moved onto, and on none when it is cleared', async () => {
  const desk = bench();
  const opened = await desk.run(
    Effect.flatMap(openSession({ ...options, effort: 'high' }), session =>
      Effect.as(asked(session, 'first'), session.id)
    )
  );

  const lowered = await desk.run(
    Effect.flatMap(cloneSession(opened.value, { effort: 'none' }), session =>
      Effect.as(asked(session, 'next'), session.id)
    )
  );
  const cleared = await desk.run(
    Effect.flatMap(cloneSession(lowered.value, { effort: 'default' }), session =>
      asked(session, 'last')
    )
  );

  expect(lowered.calls[0]?.effort).toBe('none');
  expect(cleared.calls[0]).not.toHaveProperty('effort');
});

/**
 * Moving a conversation to another model.
 *
 * A session freezes its model, so this is the only way there is: the turns are
 * copied onto a session opened on the other one. What cannot come with them is
 * the thinking, because a provider reads back the signature it issued and
 * refuses one it did not.
 */
it('opens the copy on the model it was moved onto', async () => {
  const desk = bench();
  const opened = await desk.run(
    Effect.flatMap(openSession(options), session => Effect.as(asked(session, 'first'), session.id))
  );

  const moved = await desk.run(
    Effect.flatMap(cloneSession(opened.value, { model: 'z-ai/glm-5.3-flash' }), session =>
      asked(session, 'next')
    )
  );

  expect(moved.calls[0]?.model).toBe('z-ai/glm-5.3-flash');
  /* The system prompt still comes from the store: the model moves, and
     everything the caller never asked to change stays as it was. */
  expect(moved.calls[0]?.prompt.system[0]?.text).toBe(options.system);
});

it('leaves the thinking behind when the copy moves to another model', async () => {
  const desk = bench({ reply: { deltas: ['an answer'], reasoning: ['because of this'] } });
  const opened = await desk.run(
    Effect.flatMap(openSession(options), session => Effect.as(asked(session, 'first'), session.id))
  );

  const moved = await desk.run(
    Effect.flatMap(
      cloneSession(opened.value, { model: 'z-ai/glm-5.3-flash' }),
      session => session.history
    )
  );

  const kinds = moved.value.flatMap(turn => turn.parts.map(part => part.kind));
  expect(kinds).not.toContain('reasoning');
  /* Everything else is still there. The conversation moved; only the signed
     thinking, which no other model can read back, did not. */
  expect(texts(moved.value)).toEqual(['user:first', 'assistant:an answer']);
});

it('keeps the thinking when the copy stays on the same model', async () => {
  const desk = bench({ reply: { deltas: ['an answer'], reasoning: ['because of this'] } });
  const opened = await desk.run(
    Effect.flatMap(openSession(options), session => Effect.as(asked(session, 'first'), session.id))
  );

  const branched = await desk.run(
    Effect.flatMap(cloneSession(opened.value), session => session.history)
  );

  const kinds = branched.value.flatMap(turn => turn.parts.map(part => part.kind));
  expect(kinds).toContain('reasoning');
});

it('reopens with the stored compaction share rather than the default', async () => {
  const desk = bench({
    window: 1000,
    reply: { deltas: ['an answer'], usage: { inputTokens: 900, cacheReadTokens: 0 } },
  });
  const opened = await desk.run(
    Effect.flatMap(openSession({ ...options, compactAt: 0.95 }), session =>
      Effect.as(asked(session, 'first'), session.id)
    )
  );

  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  /* 900 of a 1000 window is under the stored 0.95 share, and over the default
     0.8 that a store dropping the option would fall back to. */
  expect(resumed.calls).toHaveLength(1);
});

it('reopens with the stored summary ceiling', async () => {
  const desk = bench({
    window: 1000,
    reply: { deltas: ['an answer'], usage: { inputTokens: 900, cacheReadTokens: 0 } },
  });
  const opened = await desk.run(
    Effect.flatMap(openSession({ ...options, summaryTokens: 64 }), session =>
      Effect.as(asked(session, 'first'), session.id)
    )
  );

  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  expect(resumed.calls).toHaveLength(2);
  expect(resumed.calls[0]?.maxTokens).toBe(64);
});

it('reopens with the stored inline deadline', async () => {
  const desk = bench({ tools: [named('slow')] });
  const opened = await desk.run(
    Effect.flatMap(
      openSession({ ...options, tools: ['slow'], inlineFor: Duration.zero }),
      session => Effect.as(asked(session, 'first'), session.id)
    )
  );

  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  /* A zero deadline advertises that the model does not wait by default; the
     default 30 seconds would advertise that it does. */
  expect(resumed.calls[0]?.tools?.[0]?.parameters.properties?.['wait']).toMatchObject({
    default: false,
  });
});

it('reopens with the stored round ceiling', async () => {
  const desk = bench({
    replies: [
      { deltas: ['an answer'] },
      {
        deltas: [],
        calls: [{ id: 'tc_1', name: 'slow', arguments: '{}' }],
        stop: 'tools',
      },
      { deltas: ['after the tool'] },
    ],
    tools: [named('slow')],
  });
  const { calls } = await desk.run(
    Effect.gen(function* () {
      const opened = yield* openSession({ ...options, tools: ['slow'], maxRounds: 1 });
      yield* asked(opened, 'first');
      const resumed = yield* continueSession(opened.id);
      yield* asked(resumed, 'second');
      return opened.id;
    })
  );

  /* The reopened session's first request offers the tool, the round ceiling is
     spent after it, and the next request asks for words without tools. */
  expect(calls).toHaveLength(3);
  expect(calls[1]?.tools).toHaveLength(1);
  expect(calls[2]?.tools).toBeUndefined();
});

it('copies every stored option when cloning, replacing only the chosen ones', async () => {
  const desk = bench();
  const stored = await desk.run(
    Effect.gen(function* () {
      const opened = yield* openSession({
        ...options,
        compactAt: 0.7,
        summaryTokens: 128,
        inlineFor: '5 seconds',
        maxRounds: 8,
      });
      yield* asked(opened, 'first');
      const copy = yield* cloneSession(opened.id, {
        model: 'z-ai/glm-5.3-flash',
        effort: 'high',
      });
      const store = yield* SessionStore;
      return Option.getOrThrow(yield* store.read(copy.id));
    })
  );

  expect(stored.value).toMatchObject({
    system: options.system,
    model: 'z-ai/glm-5.3-flash',
    effort: 'high',
    compactAt: 0.7,
    summaryTokens: 128,
    maxRounds: 8,
  });
  expect(Duration.toMillis(Duration.fromInputUnsafe(stored.value.inlineFor ?? 0))).toBe(5000);
});
