import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  rewriteBilledResponse_UsageEndpoint,
  rewriteBilledUsageEndpointBody,
  rewriteModelResponse_UsageEndpoint,
  rewriteUsageEndpointBody,
  responseUsageContext,
} from './rewriteModelResponse.usageEndpoints';
import type { ResponseUsageContext } from './rewriteModelResponse.shared';
import type { MicrodollarUsageContext } from './processUsage.types';
import { parseJson, readResponseText, type ReadResponseBody } from './processUsage.shared';

const context = {
  requested_model: 'openai/text-embedding-3-small',
  provider: 'openrouter',
  api_kind: 'embeddings',
  is_free: false,
  user_byok: false,
  pricing: null,
} satisfies ResponseUsageContext;

const upstreamIds: string[] = [];
const responseIds = {
  usageId: '019e0000-0000-7000-8000-000000000001',
  onUpstreamId: (id: string) => upstreamIds.push(id),
};

beforeEach(() => {
  upstreamIds.length = 0;
});

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('response id', () => {
  test('rewriteUsageEndpointBody replaces the upstream id with the usage id and reports it', () => {
    const body = { id: 'gen-upstream', model: 'upstream/model', generationId: 'gen-upstream' };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body).toEqual({ id: responseIds.usageId, model: context.requested_model });
    expect(upstreamIds).toEqual(['gen-upstream']);
  });

  test.each([{}, { id: '' }])('rewriteUsageEndpointBody adds no id to %j', fields => {
    const body = { model: 'upstream/model', ...fields };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body.id).toBe(fields.id);
    expect(upstreamIds).toEqual([]);
  });

  test('rewriteBilledUsageEndpointBody replaces the upstream id', () => {
    const body = { id: 'gen-upstream', usage: { cost: 1 } };
    rewriteBilledUsageEndpointBody(body, { cost_mUsd: 7 }, context, responseIds);
    expect(body.id).toBe(responseIds.usageId);
    expect(upstreamIds).toEqual(['gen-upstream']);
  });

  test('rewriteModelResponse_UsageEndpoint replaces only the id of an error response', async () => {
    const rewritten = await rewriteModelResponse_UsageEndpoint({
      response: jsonResponse(
        { id: 'gen-failed', model: 'upstream/model', usage: { cost: 1 }, error: {} },
        { status: 500 }
      ),
      usageContext: context,
      responseIds,
      vercelRequestId: null,
    });
    expect(rewritten.status).toBe(500);
    expect(await rewritten.json()).toEqual({
      id: responseIds.usageId,
      model: 'upstream/model',
      usage: { cost: 1 },
      error: {},
    });
    expect(upstreamIds).toEqual(['gen-failed']);
  });

  test.each([
    ['an array', '[{"id":"gen-failed"}]'],
    ['invalid JSON', '{"id":'],
  ])(
    'rewriteModelResponse_UsageEndpoint passes an error body that is %s through',
    async (_n, text) => {
      const rewritten = await rewriteModelResponse_UsageEndpoint({
        response: new Response(text, {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
        usageContext: context,
        responseIds,
        vercelRequestId: null,
      });
      expect(await rewritten.text()).toBe(text);
      expect(upstreamIds).toEqual([]);
    }
  );

  test.each([
    ['rewriteModelResponse_UsageEndpoint'],
    ['rewriteBilledResponse_UsageEndpoint'],
  ] as const)('%s drops the Vercel copies of the id from an error response', async name => {
    const errorBody = {
      generationId: 'gen-vercel',
      provider_metadata: { gateway: { generationId: 'gen-vercel' } },
      providerMetadata: { gateway: { generationId: 'gen-vercel' } },
      error: {},
    };
    const text = JSON.stringify(errorBody);
    const response = jsonResponse(errorBody, { status: 422 });
    const rewritten =
      name === 'rewriteModelResponse_UsageEndpoint'
        ? await rewriteModelResponse_UsageEndpoint({
            response,
            usageContext: context,
            responseIds,
            vercelRequestId: null,
          })
        : await rewriteBilledResponse_UsageEndpoint({
            response,
            body: Promise.resolve({ text, json: parseJson(text) }),
            billed: Promise.resolve(null),
            usageContext: context,
            responseIds,
            vercelRequestId: null,
          });
    expect(await rewritten.json()).toEqual({ error: {} });
    expect(upstreamIds).toEqual(['gen-vercel']);
  });

  test('rewriteBilledResponse_UsageEndpoint replaces only the id of an error response', async () => {
    const text = JSON.stringify({ id: 'gen-failed', model: 'upstream/model', error: {} });
    const rewritten = await rewriteBilledResponse_UsageEndpoint({
      response: jsonResponse(JSON.parse(text), { status: 422 }),
      body: Promise.resolve({ text, json: parseJson(text) }),
      billed: Promise.resolve(null),
      usageContext: context,
      responseIds,
      vercelRequestId: null,
    });
    expect(rewritten.status).toBe(422);
    expect(await rewritten.json()).toEqual({
      id: responseIds.usageId,
      model: 'upstream/model',
      error: {},
    });
    expect(upstreamIds).toEqual(['gen-failed']);
  });

  describe('rewriteBilledResponse_UsageEndpoint header id', () => {
    const billedInput = (response: Response, body: Promise<ReadResponseBody | null>) => ({
      response,
      body,
      billed: Promise.resolve(null),
      usageContext: context,
      responseIds,
      vercelRequestId: null,
    });
    const readBody = (text: string) => Promise.resolve({ text, json: parseJson(text) });
    const withHeader = (response: Response) => {
      response.headers.set('x-generation-id', 'gen-from-header');
      return response;
    };

    test('archives the header id of a body that has none, without forwarding the header', async () => {
      const text = JSON.stringify({ model: 'upstream/model' });
      const rewritten = await rewriteBilledResponse_UsageEndpoint(
        billedInput(withHeader(jsonResponse(JSON.parse(text))), readBody(text))
      );
      expect(await rewritten.json()).toEqual({ model: context.requested_model });
      expect(rewritten.headers.has('x-generation-id')).toBe(false);
      expect(upstreamIds).toEqual(['gen-from-header']);
    });

    test('prefers the body id over the header id', async () => {
      const text = JSON.stringify({ id: 'gen-from-body', model: 'upstream/model' });
      const rewritten = await rewriteBilledResponse_UsageEndpoint(
        billedInput(withHeader(jsonResponse(JSON.parse(text))), readBody(text))
      );
      expect((await rewritten.json()).id).toBe(responseIds.usageId);
      expect(upstreamIds).toEqual(['gen-from-body', 'gen-from-header']);
    });

    test.each([
      [
        'not JSON',
        () => withHeader(new Response('x', { headers: { 'content-type': 'text/plain' } })),
        'x',
      ],
      ['missing', () => withHeader(new Response(null)), null],
    ])('archives the header id of a body that is %s', async (_name, response, text) => {
      const rewritten = await rewriteBilledResponse_UsageEndpoint(
        billedInput(
          response(),
          Promise.resolve(text === null ? null : { text, json: parseJson(text) })
        )
      );
      expect(rewritten.status).toBe(200);
      expect(upstreamIds).toEqual(['gen-from-header']);
    });

    test('archives the header id of a body that cannot be read', async () => {
      const readError = new DOMException('Synthetic upstream interruption', 'ResponseAborted');
      const rewritten = await rewriteBilledResponse_UsageEndpoint(
        billedInput(withHeader(jsonResponse({})), Promise.reject(readError))
      );
      expect(rewritten.status).toBe(503);
      expect(upstreamIds).toEqual(['gen-from-header']);
    });

    test('ignores the header of an error response', async () => {
      const text = JSON.stringify({ error: {} });
      await rewriteBilledResponse_UsageEndpoint(
        billedInput(withHeader(jsonResponse(JSON.parse(text), { status: 422 })), readBody(text))
      );
      expect(upstreamIds).toEqual([]);
    });
  });

  test('rewriteBilledResponse_UsageEndpoint answers with the usage id', async () => {
    const response = jsonResponse({ id: 'gen-upstream', model: 'upstream/model' });
    const text = JSON.stringify({ id: 'gen-upstream', model: 'upstream/model' });
    const rewritten = await rewriteBilledResponse_UsageEndpoint({
      response,
      body: Promise.resolve({ text, json: parseJson(text) }),
      billed: Promise.resolve({ cost_mUsd: 0 }),
      usageContext: context,
      responseIds,
      vercelRequestId: null,
    });
    expect(await rewritten.json()).toMatchObject({ id: responseIds.usageId });
    expect(upstreamIds).toEqual(['gen-upstream']);
  });
});

describe('rewriteUsageEndpointBody', () => {
  test('rewrites the model to the requested id', () => {
    const body = { model: 'openai/text-embedding-3-small-20240125', usage: { cost: 0 } };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body.model).toBe('openai/text-embedding-3-small');
  });

  test.each(['~anthropic/claude-sonnet-latest', 'openrouter/auto'])(
    'keeps the upstream model for the exempt id %s',
    requested => {
      const body = { model: 'upstream/model' };
      rewriteUsageEndpointBody(body, { ...context, requested_model: requested }, responseIds);
      expect(body.model).toBe('upstream/model');
    }
  );

  test('leaves a body without a model without adding one', () => {
    const body = {};
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body).toEqual({});
  });

  test('removes upstream provider metadata', () => {
    const body = { model: 'm', providerMetadata: { gateway: {} }, provider_metadata: {} };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body).toEqual({ model: 'openai/text-embedding-3-small' });
  });

  test('reports the billed cost of a paid request', () => {
    const body = { usage: { prompt_tokens: 10, cost: 0.000002, is_byok: false } };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body.usage).toEqual({ prompt_tokens: 10, cost: 0.000002, is_byok: false });
  });

  test('zeroes the cost of a free model', () => {
    const body = { usage: { prompt_tokens: 10, cost: 0.000002, is_byok: false } };
    rewriteUsageEndpointBody(body, { ...context, is_free: true }, responseIds);
    expect(body.usage).toEqual({ prompt_tokens: 10, cost: 0, is_byok: false });
  });

  test('zeroes the cost of a BYOK request and reports it as BYOK', () => {
    const body = {
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cost: 0.00001,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.0002 },
      },
    };
    rewriteUsageEndpointBody(body, { ...context, user_byok: true }, responseIds);
    expect(body.usage).toMatchObject({ cost: 0, is_byok: true });
  });

  test('bills the upstream inference cost of a BYOK response to a request not flagged as BYOK', () => {
    const body = {
      usage: {
        prompt_tokens: 10,
        cost: 0.0000105,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.0002 },
      },
    };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body.usage).toMatchObject({ cost: 0.0002, is_byok: false });
  });

  test('prices from the Vercel provider metadata when usage has no cost', () => {
    const body = {
      model: 'openai/text-embedding-3-small',
      usage: { prompt_tokens: 10 },
      providerMetadata: { gateway: { cost: '0.000003', marketCost: '0.000004' } },
    };
    rewriteUsageEndpointBody(body, { ...context, provider: 'vercel' }, responseIds);
    expect(body).toEqual({
      model: 'openai/text-embedding-3-small',
      usage: {
        prompt_tokens: 10,
        cost: 0.000004,
        is_byok: false,
        cost_details: { upstream_inference_cost: 0.000004 },
      },
    });
  });

  test.each([['n/a'], [5], [true], [[1]], [null]])('leaves the primitive usage %j alone', usage => {
    const body = { model: 'upstream/model', usage } as Parameters<
      typeof rewriteUsageEndpointBody
    >[0];
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body).toEqual({ model: 'openai/text-embedding-3-small', usage });
  });

  test('leaves a paid transcription cost without a BYOK flag as the upstream reported it', () => {
    const body = { usage: { input_tokens: 10, cost: 0.00002 } };
    rewriteUsageEndpointBody(body, { ...context, api_kind: 'audio_transcriptions' }, responseIds);
    expect(body.usage).toEqual({ input_tokens: 10, cost: 0.00002 });
  });

  test('applies custom pricing to a transcription cost without a BYOK flag and drops internal fields', () => {
    const body = {
      usage: { input_tokens: 1_000_000, output_tokens: 0, cost: 0.5, market_cost: 0.5 },
    };
    rewriteUsageEndpointBody(
      body,
      {
        ...context,
        api_kind: 'audio_transcriptions',
        pricing: [
          {
            start_context_length: 0,
            input: 2,
            output: 3,
          },
        ],
      },
      responseIds
    );
    expect(body.usage).toMatchObject({ cost: 2, is_byok: false });
    expect(body.usage).not.toHaveProperty('market_cost');
  });

  test('zeroes a free transcription even without a BYOK flag', () => {
    const body = { usage: { input_tokens: 10, cost: 0.00002 } };
    rewriteUsageEndpointBody(
      body,
      { ...context, api_kind: 'audio_transcriptions', is_free: true },
      responseIds
    );
    expect(body.usage).toEqual({ input_tokens: 10, cost: 0, is_byok: false });
  });

  test('drops the internal cost fields', () => {
    const body = {
      usage: { cost: 0.001, market_cost: 0.001, gateway_cost: 0.001 },
    };
    rewriteUsageEndpointBody(body, context, responseIds);
    expect(body.usage).not.toHaveProperty('market_cost');
    expect(body.usage).not.toHaveProperty('gateway_cost');
  });

  test('applies custom pricing to the input and output tokens', () => {
    const body = { usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, cost: 1 } };
    rewriteUsageEndpointBody(
      body,
      {
        ...context,
        pricing: [
          {
            start_context_length: 0,
            input: 2,
            output: 3,
          },
        ],
      },
      responseIds
    );
    expect(body.usage.cost).toBe(5);
  });
});

describe('rewriteModelResponse_UsageEndpoint', () => {
  const params = { usageContext: context, responseIds, vercelRequestId: null };

  test('rewrites the model and cost of a JSON response', async () => {
    const rewritten = await rewriteModelResponse_UsageEndpoint({
      ...params,
      usageContext: { ...context, is_free: true },
      response: jsonResponse({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.25, -0.5] }],
        model: 'openai/text-embedding-3-small-20240125',
        usage: { prompt_tokens: 3, total_tokens: 3, cost: 0.000001 },
      }),
    });

    expect(rewritten.status).toBe(200);
    expect(rewritten.headers.get('content-type')).toContain('application/json');
    expect(rewritten.headers.get('content-encoding')).toBe('identity');
    await expect(rewritten.json()).resolves.toEqual({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.25, -0.5] }],
      model: 'openai/text-embedding-3-small',
      usage: { prompt_tokens: 3, total_tokens: 3, cost: 0, is_byok: false },
    });
  });

  test('passes an error response through untouched', async () => {
    const rewritten = await rewriteModelResponse_UsageEndpoint({
      ...params,
      response: jsonResponse(
        { error: { message: 'nope' }, model: 'upstream/model' },
        { status: 404 }
      ),
    });

    expect(rewritten.status).toBe(404);
    await expect(rewritten.json()).resolves.toEqual({
      error: { message: 'nope' },
      model: 'upstream/model',
    });
  });

  test.each(['not json', '[1,2]', 'null'])('passes the body %j through', async text => {
    const rewritten = await rewriteModelResponse_UsageEndpoint({
      ...params,
      response: new Response(text, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });

    expect(rewritten.status).toBe(200);
    await expect(rewritten.text()).resolves.toBe(text);
  });

  test('passes a plain-text body through even when it looks like a JSON object', async () => {
    const text = '{"model":"spoken","usage":{"cost":1}}';
    const rewritten = await rewriteModelResponse_UsageEndpoint({
      ...params,
      response: new Response(text, { status: 200, headers: { 'content-type': 'text/plain' } }),
    });

    await expect(rewritten.text()).resolves.toBe(text);
  });

  test('answers a timeout while reading the body with a 503 naming the request', async () => {
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new DOMException('timed out', 'TimeoutError'));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

    const rewritten = await rewriteModelResponse_UsageEndpoint({
      ...params,
      vercelRequestId: 'fra1::abc',
      response,
    });

    expect(rewritten.status).toBe(503);
    await expect(rewritten.json()).resolves.toMatchObject({
      error_type: 'timeout',
      message: expect.stringContaining('fra1::abc'),
    });
  });
});

describe('rewriteBilledUsageEndpointBody', () => {
  test('reports the billed cost instead of pricing the body again', () => {
    const body = {
      model: 'openai/text-embedding-3-small-20240125',
      usage: { prompt_tokens: 10, cost: 0.000002, is_byok: true, market_cost: 0.000002 },
      provider_metadata: { gateway: {} },
    };
    rewriteBilledUsageEndpointBody(body, { cost_mUsd: 7 }, context, responseIds);
    expect(body).toEqual({
      model: 'openai/text-embedding-3-small',
      usage: { prompt_tokens: 10, cost: 0.000007, is_byok: false },
    });
  });

  test('reports a BYOK request as BYOK and the Vercel upstream cost', () => {
    const body = {
      usage: { prompt_tokens: 10 },
      providerMetadata: { gateway: { cost: '0', marketCost: '0.000004' } },
    };
    rewriteBilledUsageEndpointBody(
      body,
      { cost_mUsd: 0 },
      { ...context, user_byok: true },
      responseIds
    );
    expect(body).toEqual({
      usage: {
        prompt_tokens: 10,
        cost: 0,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.000004 },
      },
    });
  });

  test.each([['n/a'], [null]])('leaves the usage %j alone', usage => {
    const body = { model: 'upstream/model', usage } as Parameters<
      typeof rewriteBilledUsageEndpointBody
    >[0];
    rewriteBilledUsageEndpointBody(body, { cost_mUsd: 7 }, context, responseIds);
    expect(body).toEqual({ model: 'openai/text-embedding-3-small', usage });
  });
});

describe('rewriteBilledResponse_UsageEndpoint', () => {
  function respond(
    text: string,
    billed: Promise<{ cost_mUsd: number } | null>,
    init: ResponseInit = { headers: { 'content-type': 'application/json' } }
  ) {
    return rewriteBilledResponse_UsageEndpoint({
      responseIds,
      response: new Response(null, init),
      body: Promise.resolve({ text, json: parseJson(text) }),
      billed,
      usageContext: context,
      vercelRequestId: null,
    });
  }

  const upstream = JSON.stringify({
    model: 'openai/text-embedding-3-small-20240125',
    usage: { prompt_tokens: 3, cost: 0.000001, is_byok: false },
  });

  test('reports the billed cost and the requested model', async () => {
    const rewritten = await respond(upstream, Promise.resolve({ cost_mUsd: 9 }));

    expect(rewritten.status).toBe(200);
    expect(rewritten.headers.get('content-encoding')).toBe('identity');
    await expect(rewritten.json()).resolves.toEqual({
      model: 'openai/text-embedding-3-small',
      usage: { prompt_tokens: 3, cost: 0.000009, is_byok: false },
    });
  });

  test.each([
    { name: 'unpriced', billed: () => Promise.resolve(null) },
    { name: 'failed', billed: () => Promise.reject(new Error('pricing failed')) },
  ])('prices the body itself when the billing $name', async ({ billed }) => {
    const rewritten = await respond(upstream, billed());

    await expect(rewritten.json()).resolves.toEqual({
      model: 'openai/text-embedding-3-small',
      usage: { prompt_tokens: 3, cost: 0.000001, is_byok: false },
    });
  });

  test('passes an error response through untouched', async () => {
    const text = JSON.stringify({ error: { message: 'nope' }, model: 'upstream/model' });
    const rewritten = await respond(text, Promise.resolve({ cost_mUsd: 0 }), {
      status: 404,
      statusText: 'Not Found',
      headers: { 'content-type': 'application/json' },
    });

    expect(rewritten.status).toBe(404);
    expect(rewritten.statusText).toBe('Not Found');
    await expect(rewritten.text()).resolves.toBe(text);
  });

  test.each(['not json', '[1,2]', 'null'])('passes the body %j through', async text => {
    const rewritten = await respond(text, Promise.resolve(null));

    expect(rewritten.status).toBe(200);
    await expect(rewritten.text()).resolves.toBe(text);
  });

  test('passes a plain-text body through even when it looks like a JSON object', async () => {
    const text = '{"model":"spoken","usage":{"cost":1}}';
    const rewritten = await respond(text, Promise.resolve({ cost_mUsd: 0 }), {
      headers: { 'content-type': 'text/plain' },
    });

    await expect(rewritten.text()).resolves.toBe(text);
  });

  test('passes a response without a body through', async () => {
    const rewritten = await rewriteBilledResponse_UsageEndpoint({
      responseIds,
      response: new Response(null, { headers: { 'content-type': 'application/json' } }),
      body: Promise.resolve(null),
      billed: Promise.resolve(null),
      usageContext: context,
      vercelRequestId: null,
    });

    expect(rewritten.status).toBe(200);
    await expect(rewritten.text()).resolves.toBe('');
  });

  test('answers a body over the read limit with a controlled upstream error', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('12345'));
        controller.close();
      },
    });
    const body = readResponseText(stream, undefined, 4).then(read => ({
      text: read.text,
      json: parseJson(read.text),
    }));
    const rewritten = await rewriteBilledResponse_UsageEndpoint({
      responseIds,
      response: new Response(null, { headers: { 'content-type': 'application/json' } }),
      body,
      billed: Promise.resolve(null),
      usageContext: context,
      vercelRequestId: 'fra1::abc',
    });

    expect(rewritten.status).toBe(502);
    await expect(rewritten.json()).resolves.toEqual({
      error: 'The upstream response was too large to process. (request id: fra1::abc)',
      error_type: 'upstream_error',
      message: 'The upstream response was too large to process. (request id: fra1::abc)',
    });
  });

  test('answers a timeout while reading the body with a 503 naming the request', async () => {
    const rewritten = await rewriteBilledResponse_UsageEndpoint({
      responseIds,
      response: new Response(null, { headers: { 'content-type': 'application/json' } }),
      body: Promise.reject(new DOMException('timed out', 'TimeoutError')),
      billed: Promise.resolve(null),
      usageContext: context,
      vercelRequestId: 'fra1::abc',
    });

    expect(rewritten.status).toBe(503);
    await expect(rewritten.json()).resolves.toMatchObject({
      error_type: 'timeout',
      message: expect.stringContaining('fra1::abc'),
    });
  });

  test('rethrows any other read error', async () => {
    const readError = new Error('unexpected');
    await expect(
      rewriteBilledResponse_UsageEndpoint({
        responseIds,
        response: new Response(null, { headers: { 'content-type': 'application/json' } }),
        body: Promise.reject(readError),
        billed: Promise.resolve(null),
        usageContext: context,
        vercelRequestId: null,
      })
    ).rejects.toBe(readError);
  });
});

describe('responseUsageContext', () => {
  test('keeps only the fields that decide the response', () => {
    const usageContext = {
      api_kind: 'systemone',
      provider: 'openrouter',
      requested_model: 'typesafe/jev-1.13',
      is_free: false,
      user_byok: false,
      pricing: null,
      kiloUserId: 'user-1',
    } as MicrodollarUsageContext;

    expect(responseUsageContext(usageContext)).toEqual({
      api_kind: 'systemone',
      provider: 'openrouter',
      requested_model: 'typesafe/jev-1.13',
      is_free: false,
      user_byok: false,
      pricing: null,
    });
  });
});
