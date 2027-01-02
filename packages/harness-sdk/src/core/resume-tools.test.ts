import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import { asked, bench, options } from './resume-fixture.js';
import { cloneSession, continueSession, SessionNotFoundError } from './resume.js';
import { openSession } from './run.js';
import { texts } from './session-fixture.js';
import { SessionStore, StoreError, type SessionStoreService } from './storage.js';
import { type Tool, ToolMissingError, ToolRegistry } from './tool.js';

/** A tool the registry holds. */
const named = (name: string): Tool => ({
  definition: { name, description: name, parameters: { type: 'object', properties: {} } },
  run: () => Effect.succeed('done'),
});

const registry = (...names: readonly string[]): Layer.Layer<ToolRegistry> =>
  Layer.succeed(ToolRegistry, { tools: names.map(name => named(name)) });

/** A registry layer that counts each read of its tool list. */
const trackedRegistry = (
  ...names: readonly string[]
): { readonly layer: Layer.Layer<ToolRegistry>; readonly reads: () => number } => {
  let reads = 0;
  const tools = names.map(name => named(name));
  return {
    reads: () => reads,
    layer: Layer.succeed(ToolRegistry, {
      get tools() {
        reads += 1;
        return tools;
      },
    }),
  };
};

/** Wraps a real store to record which methods a clone attempted to call. */
const counting = (
  store: SessionStoreService
): { readonly calls: readonly string[]; readonly layer: Layer.Layer<SessionStore> } => {
  const calls: string[] = [];
  return {
    calls,
    layer: Layer.succeed(SessionStore, {
      create: session => {
        calls.push('create');
        return store.create(session);
      },
      read: sessionId => {
        calls.push('read');
        return store.read(sessionId);
      },
      append: exchange => {
        calls.push('append');
        return store.append(exchange);
      },
      load: sessionId => {
        calls.push('load');
        return store.load(sessionId);
      },
      flush: () => {
        calls.push('flush');
        return store.flush();
      },
    }),
  };
};

const rowCounts = (desk: ReturnType<typeof bench>) => ({
  sessions: desk.rows('sessions'),
  turns: desk.rows('turns'),
  parts: desk.rows('parts'),
});

const opened = async (
  desk: ReturnType<typeof bench>,
  openOptions: typeof options & { readonly tools?: readonly string[] } = options,
  toolkit?: Layer.Layer<ToolRegistry>
): Promise<string> => {
  const run = Effect.flatMap(openSession(openOptions), session =>
    Effect.as(asked(session, 'first'), session.id)
  );
  const result = await desk.run(toolkit === undefined ? run : Effect.provide(run, toolkit));
  return result.value;
};

it('refuses a clone onto an unavailable tool before reading or writing the source', async () => {
  const desk = bench();
  const sessionId = await opened(desk);
  const before = rowCounts(desk);

  const attempt = await desk.run(
    Effect.gen(function* () {
      const store = yield* SessionStore;
      const spy = counting(store);
      const failed = yield* Effect.flip(
        Effect.provide(
          Effect.provide(cloneSession(sessionId, { tools: ['missing'] }), registry('time')),
          spy.layer
        )
      );
      return { failed, calls: spy.calls };
    })
  );

  expect(attempt.value.failed).toBeInstanceOf(ToolMissingError);
  expect(attempt.value.calls).toEqual(['read']);
  expect(rowCounts(desk)).toEqual(before);
});

it('refuses a clone whose stored tool is no longer registered without leaving rows', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['gone'] }, registry('gone'));
  const before = rowCounts(desk);

  const attempt = await desk.run(
    Effect.gen(function* () {
      const store = yield* SessionStore;
      const spy = counting(store);
      const failed = yield* Effect.flip(
        Effect.provide(Effect.provide(cloneSession(sessionId), registry('time')), spy.layer)
      );
      return { failed, calls: spy.calls };
    })
  );

  expect(attempt.value.failed).toBeInstanceOf(ToolMissingError);
  expect(attempt.value.calls).toEqual(['read']);
  expect(rowCounts(desk)).toEqual(before);
});

it('reports a missing session before a missing tool', async () => {
  const desk = bench();

  const failed = await desk.run(
    Effect.flip(
      Effect.provide(cloneSession('ses_nothing', { tools: ['missing'] }), registry('time'))
    )
  );

  expect(failed.value).toBeInstanceOf(SessionNotFoundError);
});

it('propagates a store read error before a missing tool', async () => {
  const desk = bench();
  const failingRead = Layer.succeed(SessionStore, {
    create: () => Effect.void,
    read: () => Effect.fail(new StoreError({ operation: 'read', cause: 'offline' })),
    append: () => Effect.void,
    load: () => Effect.succeed([]),
    flush: () => Effect.void,
  });

  const failed = await desk.run(
    Effect.flip(
      Effect.provide(
        Effect.provide(cloneSession('ses_1', { tools: ['missing'] }), registry('time')),
        failingRead
      )
    )
  );

  expect(failed.value).toBeInstanceOf(StoreError);
});

it('clones onto the available tools after a fallback from an unavailable set', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['gone'] }, registry('gone'));

  const firstAttempt = await desk.run(
    Effect.flip(Effect.provide(cloneSession(sessionId), registry('time')))
  );
  expect(firstAttempt.value).toBeInstanceOf(ToolMissingError);

  const cloned = await desk.run(
    Effect.provide(
      Effect.gen(function* () {
        const session = yield* cloneSession(sessionId, { tools: ['time'] });
        const history = yield* session.history;
        const store = yield* SessionStore;
        const stored = yield* store.read(session.id);
        return { history, stored };
      }),
      registry('time')
    )
  );

  expect(texts(cloned.value.history)).toEqual(['user:first', 'assistant:an answer']);
  expect(Option.getOrThrow(cloned.value.stored).tools).toEqual(['time']);
});

it('resolves a clone from the registry once', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['time'] }, registry('time'));
  const tracked = trackedRegistry('time');

  await desk.run(Effect.provide(Effect.asVoid(cloneSession(sessionId)), tracked.layer));

  expect(tracked.reads()).toBe(1);
});

it('resolves a continued session from the registry once', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['time'] }, registry('time'));
  const tracked = trackedRegistry('time');

  await desk.run(Effect.provide(Effect.asVoid(continueSession(sessionId)), tracked.layer));

  expect(tracked.reads()).toBe(1);
});

it('refuses to continue an unavailable stored tool before loading history', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['gone'] }, registry('gone'));

  const attempt = await desk.run(
    Effect.gen(function* () {
      const store = yield* SessionStore;
      const spy = counting(store);
      const failed = yield* Effect.flip(
        Effect.provide(Effect.provide(continueSession(sessionId), registry('time')), spy.layer)
      );
      return { failed, calls: spy.calls };
    })
  );

  expect(attempt.value.failed).toBeInstanceOf(ToolMissingError);
  expect(attempt.value.calls).toEqual(['read']);
});

it('clones onto an empty tool set without a registry', async () => {
  const desk = bench();
  const sessionId = await opened(desk, { ...options, tools: ['time'] }, registry('time'));

  const cloned = await desk.run(
    Effect.gen(function* () {
      const session = yield* cloneSession(sessionId, { tools: [] });
      const history = yield* session.history;
      const store = yield* SessionStore;
      const stored = yield* store.read(session.id);
      return { history, stored };
    })
  );

  expect(texts(cloned.value.history)).toEqual(['user:first', 'assistant:an answer']);
  expect(Option.getOrThrow(cloned.value.stored)).not.toHaveProperty('tools');
});
