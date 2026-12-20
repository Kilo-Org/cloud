import { Duration, Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import { asked, bench, options, prompted } from './resume-fixture.js';
import { cloneSession, continueSession, SessionNotFoundError } from './resume.js';
import { openSession } from './run.js';
import { texts } from './session-fixture.js';
import { textIn } from './prompt.js';
import { type SessionOptions, SessionStore } from './storage.js';
import { type Tool, ToolRegistry } from './tool.js';

/** A tool the registry holds. Its definition is what reaches the model. */
const named = (name: string): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('done'),
});

const registry = Layer.succeed(ToolRegistry, {
  tools: [named('time'), named('mcp_kilo_search')],
});

const open = (desk: ReturnType<typeof bench>, chosen: SessionOptions = options, text = 'first') =>
  desk.run(
    Effect.provide(
      Effect.flatMap(openSession(chosen), session => Effect.as(asked(session, text), session.id)),
      registry
    )
  );

it('carries the turns of an earlier run into the next one', async () => {
  const desk = bench();
  const opened = await open(desk, options, 'the first question');
  const carried = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => session.history)
  );

  expect(texts(carried.value)).toEqual(['user:the first question', 'assistant:an answer']);
});

it('reopens with the options it was stored with, not the ones a caller has now', async () => {
  const desk = bench();
  const opened = await open(desk);
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  /* The system prompt is the front of the cached prefix. A resumed session that
     took a system prompt from its caller would drop the prefix on this call. */
  expect(resumed.calls[0]?.prompt.system[0]?.text).toBe(options.system);
  expect(resumed.calls[0]?.model).toBe(options.model);
});

it('asks the next question with the whole restored conversation in front of it', async () => {
  const desk = bench();
  const opened = await open(desk);
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  expect(resumed.calls[0]?.prompt.messages.map(textIn)).toEqual(['first', 'an answer', 'second']);
});

it('refuses an identifier the store has never held', async () => {
  const desk = bench();
  const failed = await desk.run(Effect.flip(continueSession('ses_nothing')));

  expect(failed.value).toBeInstanceOf(SessionNotFoundError);
});

it('gives a clone its own identifier and its own turns', async () => {
  const desk = bench();
  const opened = await open(desk);
  const cloned = await desk.run(
    Effect.flatMap(cloneSession(opened.value), session =>
      Effect.map(session.history, turns => ({ id: session.id, turns }))
    )
  );

  expect(cloned.value.id).not.toBe(opened.value);
  const ids = cloned.value.turns.map(turn => turn.id);
  expect(new Set(ids).size).toBe(2);
  expect(texts(cloned.value.turns)).toEqual(['user:first', 'assistant:an answer']);
});

it('sends a clone the same prompt bytes as the session it came from', async () => {
  const desk = bench();
  const opened = await open(desk);
  const clone = await desk.run(
    Effect.flatMap(cloneSession(opened.value), session => asked(session, 'next'))
  );
  const original = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'next'))
  );

  expect(prompted(clone.calls[0])).toBe(prompted(original.calls[0]));
});

it('leaves the original alone when the clone is asked something', async () => {
  const desk = bench();
  const opened = await open(desk);
  await desk.run(
    Effect.flatMap(cloneSession(opened.value), session => asked(session, 'only on the branch'))
  );
  const original = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => session.history)
  );

  expect(texts(original.value)).toEqual(['user:first', 'assistant:an answer']);
});

it('opens the copy on the model it was moved onto', async () => {
  const desk = bench();
  const opened = await open(desk);
  const moved = await desk.run(
    Effect.flatMap(cloneSession(opened.value, { model: 'z-ai/glm-5.3-flash' }), session =>
      asked(session, 'next')
    )
  );

  expect(moved.calls[0]?.model).toBe('z-ai/glm-5.3-flash');
  expect(moved.calls[0]?.prompt.system[0]?.text).toBe(options.system);
});

it('leaves the thinking behind when the copy moves to another model', async () => {
  const desk = bench({ reply: { deltas: ['an answer'], reasoning: ['because of this'] } });
  const opened = await open(desk);
  const moved = await desk.run(
    Effect.flatMap(
      cloneSession(opened.value, { model: 'z-ai/glm-5.3-flash' }),
      session => session.history
    )
  );

  const kinds = moved.value.flatMap(turn => turn.parts.map(part => part.kind));
  expect(kinds).not.toContain('reasoning');
  expect(texts(moved.value)).toEqual(['user:first', 'assistant:an answer']);
});

it('keeps the thinking when the copy stays on the same model', async () => {
  const desk = bench({ reply: { deltas: ['an answer'], reasoning: ['because of this'] } });
  const opened = await open(desk);
  const branched = await desk.run(
    Effect.flatMap(cloneSession(opened.value), session => session.history)
  );

  const kinds = branched.value.flatMap(turn => turn.parts.map(part => part.kind));
  expect(kinds).toContain('reasoning');
});

it('opens the copy on the tools it was moved onto', async () => {
  const desk = bench();
  const opened = await open(desk);
  const moved = await desk.run(
    Effect.provide(
      Effect.gen(function* () {
        const session = yield* cloneSession(opened.value, {
          tools: ['time', 'mcp_kilo_search'],
        });
        const history = yield* session.history;
        const store = yield* SessionStore;
        const stored = yield* store.read(session.id);
        yield* asked(session, 'next');
        return { history, stored };
      }),
      registry
    )
  );

  expect(moved.calls[0]?.tools?.map(tool => tool.name)).toEqual(['time', 'mcp_kilo_search']);
  expect(Option.getOrThrow(moved.value.stored).tools).toEqual(['time', 'mcp_kilo_search']);
  expect(texts(moved.value.history)).toEqual(['user:first', 'assistant:an answer']);
  expect(moved.calls[0]?.prompt.system[0]?.text).toBe(options.system);
});

it('leaves the tools as they were when the copy names none', async () => {
  const desk = bench();
  const opened = await open(desk, { ...options, tools: ['time'] });
  const branched = await desk.run(
    Effect.provide(
      Effect.flatMap(cloneSession(opened.value), session => asked(session, 'next')),
      registry
    )
  );

  expect(branched.calls[0]?.tools?.map(tool => tool.name)).toEqual(['time']);
});

it('compacts before its first question when the stored count fills the window', async () => {
  const desk = bench({
    window: 1000,
    reply: { deltas: ['an answer'], usage: { inputTokens: 900, cacheReadTokens: 0 } },
  });
  const opened = await open(desk);
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  expect(resumed.calls).toHaveLength(2);
  const sent = resumed.calls[1]?.prompt.messages.map(textIn) ?? [];
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain('Summary of the conversation');
  expect(sent[1]).toBe('second');
});

it('reopens a compacted session without compacting it again', async () => {
  const desk = bench({
    window: 1000,
    reply: { deltas: ['an answer'], usage: { inputTokens: 900, cacheReadTokens: 0 } },
  });
  const opened = await open(desk);
  await desk.run(Effect.flatMap(continueSession(opened.value), session => session.compact));
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  expect(resumed.calls).toHaveLength(1);
});

it('reopens with the compaction threshold the session was stored with', async () => {
  const desk = bench({
    window: 1000,
    reply: { deltas: ['an answer'], usage: { inputTokens: 900, cacheReadTokens: 0 } },
  });
  const opened = await open(desk, { ...options, compactAt: 2 });
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  /* 900 tokens is below 1000 * 2, so nothing compacts; default 0.8 would summarize first. */
  expect(resumed.calls).toHaveLength(1);
});

it('reopens with the summary ceiling the session was stored with', async () => {
  const desk = bench({ window: 1000 });
  const opened = await open(desk, { ...options, compactAt: 0, summaryTokens: 123 });
  const resumed = await desk.run(
    Effect.flatMap(continueSession(opened.value), session => asked(session, 'second'))
  );

  expect(resumed.calls[0]?.maxTokens).toBe(123);
});

it('reopens with the tool deadline the session was stored with', async () => {
  const desk = bench();
  const opened = await open(desk, { ...options, tools: ['time'], inlineFor: Duration.zero });
  const resumed = await desk.run(
    Effect.provide(
      Effect.flatMap(continueSession(opened.value), session => asked(session, 'next')),
      registry
    )
  );

  const wait = resumed.calls[0]?.tools?.[0]?.parameters.properties['wait'];
  expect(wait).toEqual(expect.objectContaining({ default: false }));
});

it('reopens with the round limit the session was stored with', async () => {
  const desk = bench();
  const opened = await open(desk, { ...options, tools: ['time'], maxRounds: 0 });
  const resumed = await desk.run(
    Effect.provide(
      Effect.flatMap(continueSession(opened.value), session => asked(session, 'next')),
      registry
    )
  );

  expect(resumed.calls[0]).not.toHaveProperty('tools');
});

it('copies every stored option onto a clone', async () => {
  const desk = bench();
  const chosen: SessionOptions = {
    ...options,
    tools: ['time'],
    compactAt: 0.7,
    summaryTokens: 512,
    inlineFor: Duration.seconds(2),
    maxRounds: 3,
  };
  const opened = await open(desk, chosen);
  const stored = await desk.run(
    Effect.provide(
      Effect.flatMap(cloneSession(opened.value), session =>
        Effect.flatMap(SessionStore, store => store.read(session.id))
      ),
      registry
    )
  );

  expect(Option.getOrThrow(stored.value)).toMatchObject({
    compactAt: 0.7,
    summaryTokens: 512,
    inlineFor: 2000,
    maxRounds: 3,
  });
});
