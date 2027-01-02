import { Effect, Layer, Result, Stream } from 'effect';
import { expect, it } from 'vitest';
import { CatalogError, ModelCatalog } from '../../core/catalog.js';
import { type FactsOutcome, ModelClient } from '../../core/model.js';
import { openSession } from '../../core/run.js';
import { ToolRegistry } from '../../core/tool.js';
import { layerSeededEntropy } from '../entropy/seeded.js';
import { layerAssembler } from '../prompt/default.js';
import { fakeFetch, type Reply, sampleRequest, sse } from './fake.js';
import { testGateway } from './test-gateway.js';

const okReply: Reply = {
  ok: true,
  status: 200,
  body: '',
  chunks: sse(
    { type: 'message_start', message: { usage: { input_tokens: 7 } } },
    { type: 'content_block_delta', delta: { text: 'hi' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }
  ),
};

const toolReply: Reply = {
  ok: true,
  status: 200,
  body: '',
  chunks: sse(
    {
      type: 'message_start',
      message: { usage: { input_tokens: 5, cache_read_input_tokens: 0 } },
    },
    {
      type: 'content_block_start',
      content_block: { type: 'tool_use', id: 'tc_1', name: 'weather' },
    },
    { type: 'content_block_delta', delta: { partial_json: '{}' } },
    { type: 'content_block_stop' },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }
  ),
};

const finalReply: Reply = {
  ok: true,
  status: 200,
  body: '',
  chunks: sse(
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'content_block_delta', delta: { text: 'it rains' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }
  ),
};

const weatherTool = Layer.succeed(ToolRegistry, {
  tools: [
    {
      definition: {
        name: 'weather',
        description: 'weather',
        parameters: { type: 'object', properties: {} },
      },
      run: () => Effect.succeed('it rains'),
    },
  ],
});

it('uses pre-resolved facts for wire selection without asking the catalog again', async () => {
  let lookups = 0;
  const catalog = Layer.succeed(ModelCatalog, {
    facts: () => {
      lookups += 1;
      return Effect.fail(new CatalogError({ model: 'claude-opus-5', cause: 'not resolved' }));
    },
  });
  const { calls, fetch } = fakeFetch([okReply]);
  const preResolved: FactsOutcome = { ok: true, facts: { apiKinds: ['chat_completions'] } };
  const result = await ModelClient.pipe(
    Effect.map(client => client.stream(sampleRequest(), preResolved)),
    Stream.unwrap,
    Stream.runCollect,
    Effect.result,
    Effect.provide(testGateway({ fetch, catalog })),
    Effect.runPromise
  );

  expect(Result.isSuccess(result)).toBe(true);
  expect(lookups).toBe(0);
  expect(calls[0]?.url).toMatch(/\/chat\/completions$/u);
});

it('turns a cached catalog failure into unsupported without asking again', async () => {
  let lookups = 0;
  const catalog = Layer.succeed(ModelCatalog, {
    facts: () => {
      lookups += 1;
      return Effect.succeed({ apiKinds: ['messages'] });
    },
  });
  const { calls, fetch } = fakeFetch([okReply]);
  const failed: FactsOutcome = {
    ok: false,
    error: new CatalogError({
      model: 'claude-opus-5',
      cause: 'the catalog does not name this model',
    }),
  };
  const result = await ModelClient.pipe(
    Effect.map(client => client.stream(sampleRequest(), failed)),
    Stream.unwrap,
    Stream.runCollect,
    Effect.result,
    Effect.provide(testGateway({ fetch, catalog })),
    Effect.runPromise
  );

  expect(lookups).toBe(0);
  expect(calls).toHaveLength(0);
  expect(result).toMatchObject({
    failure: { reason: 'unsupported', cause: 'the catalog does not name this model' },
  });
});

it('shares one catalog answer across a session question through the gateway', async () => {
  let lookups = 0;
  const catalog = Layer.succeed(ModelCatalog, {
    facts: () => {
      lookups += 1;
      return Effect.succeed({
        apiKinds: ['messages'],
        maxOutputTokens: 1024,
        contextWindow: 100_000,
      });
    },
  });
  const { calls, fetch } = fakeFetch([toolReply, finalReply]);
  const layers = Layer.mergeAll(
    layerAssembler,
    catalog,
    layerSeededEntropy(1),
    weatherTool,
    testGateway({ fetch, catalog })
  );
  await Effect.runPromise(
    Effect.provide(
      Effect.scoped(
        Effect.flatMap(
          openSession({ system: 'sys', model: 'claude-opus-5', tools: ['weather'] }),
          session => Stream.runDrain(session.ask('what is it like out'))
        )
      ),
      layers
    )
  );

  expect(calls).toHaveLength(2);
  expect(lookups).toBe(1);
});
