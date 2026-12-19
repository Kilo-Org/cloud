import { Effect, Layer, Stream } from 'effect';
import { expect, it } from 'vitest';
import { layerSeededEntropy } from '../plugins/entropy/seeded.js';
import { fakeModel } from '../plugins/model/fake.js';
import { layerAssembler } from '../plugins/prompt/default.js';
import { ModelCatalog } from './catalog.js';
import { openSession } from './run.js';
import { catalogSaying, emptyCatalog, options, run, runWith } from './session-fixture.js';
import { type Tool, ToolRegistry } from './tool.js';

it('raises the token ceiling for one question only', async () => {
  const { calls } = await run([{ deltas: ['x'] }], session =>
    Effect.andThen(
      Stream.runDrain(session.ask('a', { maxTokens: 4096 })),
      Stream.runDrain(session.ask('b'))
    )
  );
  expect(calls.map(call => call.maxTokens)).toEqual([4096, 1024]);
});

it('takes the ceiling from the model catalog when the caller names none', async () => {
  const model = fakeModel([{ deltas: ['x'] }]);
  await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.flatMap(openSession({ system: 'sys', model: 'm' }), session =>
          Stream.runDrain(session.ask('a'))
        )
      ),
      Layer.mergeAll(layerAssembler, catalogSaying(2048), layerSeededEntropy(1), model.layer)
    )
  );
  expect(model.calls[0]?.maxTokens).toBe(2048);
});

it('lets the session and then the question beat the catalog', async () => {
  const model = fakeModel([{ deltas: ['x'] }]);
  await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.flatMap(openSession({ ...options, maxTokens: 512 }), session =>
          Effect.andThen(
            Stream.runDrain(session.ask('a')),
            Stream.runDrain(session.ask('b', { maxTokens: 99 }))
          )
        )
      ),
      Layer.mergeAll(layerAssembler, catalogSaying(2048), layerSeededEntropy(1), model.layer)
    )
  );
  expect(model.calls.map(call => call.maxTokens)).toEqual([512, 99]);
});

it('falls back to 4096 when the catalog cannot name a limit', async () => {
  const model = fakeModel([{ deltas: ['x'] }]);
  await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.flatMap(openSession({ system: 'sys', model: 'm' }), session =>
          Stream.runDrain(session.ask('a'))
        )
      ),
      Layer.mergeAll(layerAssembler, emptyCatalog, layerSeededEntropy(1), model.layer)
    )
  );

  /* A catalog that cannot answer must not stop the question. The ceiling is
     the package's floor, not the catalog's opinion. */
  expect(model.calls[0]?.maxTokens).toBe(4096);
});

it('asks anyway when the catalog fails and the caller named a ceiling', async () => {
  const model = fakeModel([{ deltas: ['x'] }]);
  await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.flatMap(openSession({ ...options, maxTokens: 77 }), session =>
          Stream.runDrain(session.ask('a'))
        )
      ),
      Layer.mergeAll(layerAssembler, emptyCatalog, layerSeededEntropy(1), model.layer)
    )
  );

  expect(model.calls[0]?.maxTokens).toBe(77);
});

it('reads the catalog once per session across questions and tool rounds', async () => {
  let lookups = 0;
  const catalog = Layer.succeed(ModelCatalog, {
    facts: () =>
      Effect.sync(() => {
        lookups += 1;
        return { apiKinds: ['messages'], maxOutputTokens: 2048, contextWindow: 100000 };
      }),
  });
  const weather: Tool = {
    definition: {
      name: 'weather',
      description: 'weather',
      parameters: { type: 'object', properties: {} },
    },
    run: () => Effect.succeed('rains'),
  };
  const { calls } = await runWith({
    catalog,
    options: { system: 'sys', model: 'm', tools: ['weather'] },
    tools: Layer.succeed(ToolRegistry, { tools: [weather] }),
    replies: [
      { deltas: [], calls: [{ id: 'tc_1', name: 'weather', arguments: '{}' }], stop: 'tools' },
      { deltas: ['rains'] },
      { deltas: ['again'] },
    ],
    use: session =>
      Effect.andThen(Stream.runDrain(session.ask('a')), Stream.runDrain(session.ask('b'))),
  });

  expect(lookups).toBe(1);
  expect(calls.map(call => call.maxTokens)).toEqual([2048, 2048, 2048]);
});
