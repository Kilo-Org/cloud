import { beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { NextRequest } from 'next/server';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { handleModelEndpointsRequest } from './model-endpoints';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn((modelId: string) => Promise.resolve(modelId)),
}));

const mockedGetOpenRouterModelsMetadataFromDatabase = jest.mocked(
  getOpenRouterModelsMetadataFromDatabase
);
const mockedGetVercelModelsMetadataFromDatabase = jest.mocked(getVercelModelsMetadataFromDatabase);

beforeEach(() => {
  mockedGetVercelModelsMetadataFromDatabase.mockResolvedValue({});
});

beforeAll(async () => {
  await cleanupDbForTest();
  await db.insert(ai_gateway_config).values({
    unavailable_models: { models: ['google/gemma-4-31b-it:free'] },
  });
});

function request(modelId: string) {
  return new NextRequest(`https://example.test/api/openrouter/models/${modelId}/endpoints`);
}

describe('GET /api/openrouter/models/[provider]/[model]/endpoints', () => {
  test('undoes discounts for every priced endpoint without adding missing fields', async () => {
    const model = {
      id: 'deepseek/deepseek-v4-pro',
      name: 'DeepSeek: DeepSeek V4 Pro',
      endpoints: [
        {
          provider_name: 'DeepSeek',
          context_length: 1_048_576,
          pricing: { prompt: '0.000000435', completion: '0.00000087', discount: 0.5 },
        },
        {
          provider_name: 'Baidu',
          pricing: { prompt: '0.0000006253', completion: '0.0000012506', discount: 0.63 },
        },
        { provider_name: 'Unpriced' },
      ],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });

    const response = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4-pro' }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=60'
    );
    await expect(response.json()).resolves.toEqual({
      data: {
        id: model.id,
        name: model.name,
        endpoints: [
          {
            provider_name: 'DeepSeek',
            context_length: 1_048_576,
            pricing: { prompt: '0.000000870000', completion: '0.000001740000' },
          },
          {
            provider_name: 'Baidu',
            pricing: { prompt: '0.000001690000', completion: '0.000003380000' },
          },
          { provider_name: 'Unpriced' },
        ],
      },
    });
  });

  test('reuses the serialized endpoints payload for the same model snapshot', async () => {
    const model: GatewayModelWithEndpoints = {
      id: 'deepseek/deepseek-v4.2-cache',
      name: 'DeepSeek: DeepSeek V4.2 Cache',
      endpoints: [{ provider_name: 'DeepSeek' }],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    const first = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4.2-cache' }),
    });
    const second = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4.2-cache' }),
    });

    expect(second.headers.get('etag')).toBe(first.headers.get('etag'));
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    stringifySpy.mockRestore();
  });

  test('omits model reasoning metadata from the endpoints response', async () => {
    const model: GatewayModelWithEndpoints = {
      id: 'deepseek/deepseek-v4.1-flash-1017',
      name: 'DeepSeek: DeepSeek V4.1 Flash 1017',
      architecture: { output_modalities: ['text'] },
      reasoning: { mandatory: false, supported_efforts: ['max', 'high', 'low', 'none'] },
      endpoints: [{ provider_name: 'DeepSeek' }],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });

    const response = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4.1-flash-1017' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      data: {
        id: model.id,
        name: model.name,
        architecture: model.architecture,
        endpoints: model.endpoints,
      },
    });
  });

  test('returns 404 when the model is absent from the cache', async () => {
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({});

    const response = await handleModelEndpointsRequest(request('missing/model'), {
      params: Promise.resolve({ provider: 'missing', model: 'model' }),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=60'
    );
    await expect(response.json()).resolves.toEqual({
      error: { message: 'Not Found', code: 404 },
    });
  });

  test.each(['google/gemma-4-26b-a4b-it:free', 'google/gemma-4-31b-it:free'])(
    'returns 404 for unavailable model %s without reading cached metadata',
    async modelId => {
      mockedGetOpenRouterModelsMetadataFromDatabase.mockClear();
      const [provider, model] = modelId.split('/');

      const response = await handleModelEndpointsRequest(request(modelId), {
        params: Promise.resolve({ provider, model }),
      });

      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe(
        'public, max-age=0, s-maxage=60, stale-while-revalidate=60'
      );
      await expect(response.json()).resolves.toEqual({
        error: { message: 'Not Found', code: 404 },
      });
      expect(mockedGetOpenRouterModelsMetadataFromDatabase).not.toHaveBeenCalled();
    }
  );

  test('shows the higher of the OpenRouter and Vercel price of each provider', async () => {
    const model = {
      id: 'z-ai/glm-5',
      name: 'Z.ai: GLM 5',
      endpoints: [
        {
          tag: 'z-ai/fp8',
          provider_name: 'Z.AI',
          pricing: {
            prompt: '0.000001',
            completion: '0.000003',
            input_cache_read: '0.0000002',
            discount: 0.5,
          },
        },
        {
          tag: 'together',
          provider_name: 'Together',
          pricing: { prompt: '0.000002', completion: '0.000004' },
        },
        {
          tag: 'novita',
          provider_name: 'Novita',
          pricing: { prompt: '0.000003', completion: '0.000005' },
        },
      ],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });
    mockedGetVercelModelsMetadataFromDatabase.mockResolvedValue({
      'zai/glm-5': {
        id: 'zai/glm-5',
        name: 'GLM 5',
        endpoints: [
          {
            provider_name: 'zai',
            pricing: { prompt: '0.0000021', completion: '0.000005', input_cache_read: '0.0000003' },
          },
          {
            provider_name: 'togetherai',
            pricing: { prompt: '0.0000025', completion: '0.0000035' },
          },
          {
            provider_name: 'deepinfra',
            pricing: { prompt: '0.00001', completion: '0.00001' },
          },
        ],
      },
    });

    const response = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'z-ai', model: 'glm-5' }),
    });

    expect(response.status).toBe(200);
    expect(
      (await response.json()).data.endpoints.map((e: { pricing?: unknown }) => e.pricing)
    ).toEqual([
      // OpenRouter's undiscounted price, raised where Vercel charges more
      { prompt: '0.0000021', completion: '0.000006000000', input_cache_read: '0.000000400000' },
      { prompt: '0.0000025', completion: '0.000004' },
      { prompt: '0.000003', completion: '0.000005' },
      // DeepInfra serves the model through Vercel only
      { prompt: '0.00001', completion: '0.00001' },
    ]);
  });

  test("compares both gateways' peak prices", async () => {
    const model = {
      id: 'deepseek/deepseek-v4.1-flash-1017',
      name: 'DeepSeek: DeepSeek V4.1 Flash',
      endpoints: [
        {
          tag: 'alibaba',
          provider_name: 'Alibaba',
          pricing: {
            prompt: '0.00000018',
            completion: '0.00000072',
            input_cache_read: '0.0000000036',
            overrides: [
              { utc_start: 0, utc_end: 1400, prompt: '0.00000018', completion: '0.00000072' },
              { utc_start: 1400, utc_end: 0, prompt: '0.00000009', completion: '0.00000036' },
            ],
          },
        },
      ],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });
    mockedGetVercelModelsMetadataFromDatabase.mockResolvedValue({
      [model.id]: {
        id: model.id,
        name: 'DeepSeek V4.1 Flash',
        endpoints: [
          {
            provider_name: 'alibaba',
            pricing: {
              prompt: '0.00000015',
              completion: '0.0000006',
              input_cache_read: '0.000000015',
              peak_pricing: { multiplier: 2 },
            },
          },
        ],
      },
    });

    const response = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4.1-flash-1017' }),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).data.endpoints).toEqual([
      {
        tag: 'alibaba',
        provider_name: 'Alibaba',
        pricing: {
          prompt: '0.000000300000',
          completion: '0.000001200000',
          input_cache_read: '0.000000030000',
        },
      },
    ]);
  });

  test('shows the short-context price, ignoring long-context overrides', async () => {
    const model = {
      id: 'openai/gpt-6.2-astra',
      name: 'OpenAI: GPT-6.2 Astra',
      endpoints: [
        {
          tag: 'openai',
          provider_name: 'OpenAI',
          pricing: {
            prompt: '0.000008',
            completion: '0.00004',
            overrides: [{ min_prompt_tokens: 272000, prompt: '0.000016', completion: '0.00006' }],
          },
        },
      ],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });

    const response = await handleModelEndpointsRequest(request(model.id), {
      params: Promise.resolve({ provider: 'openai', model: 'gpt-6.2-astra' }),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).data.endpoints).toEqual([
      {
        tag: 'openai',
        provider_name: 'OpenAI',
        pricing: { prompt: '0.000008', completion: '0.00004' },
      },
    ]);
  });

  describe('Vercel-only providers', () => {
    const model = {
      id: 'deepseek/deepseek-v4.1-flash-1017',
      name: 'DeepSeek: DeepSeek V4.1 Flash 1017',
      endpoints: [
        {
          tag: 'together',
          provider_name: 'Together',
          pricing: { prompt: '0.0000002', completion: '0.0000008' },
        },
      ],
    };

    beforeEach(() => {
      mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });
      mockedGetVercelModelsMetadataFromDatabase.mockResolvedValue({
        [model.id]: {
          id: model.id,
          name: 'DeepSeek V4.1 Flash 1017',
          endpoints: [
            {
              provider_name: 'togetherai',
              pricing: { prompt: '0.0000001', completion: '0.0000004' },
            },
            {
              provider_name: 'telnyx',
              context_length: 1_048_576,
              has_zdr: false,
              pricing: {
                prompt: '0.0000003',
                completion: '0.0000012',
                input_cache_read: '0.000000006',
                discount: 0,
              },
            },
          ],
        },
      });
    });

    test('lists the Vercel endpoints of providers OpenRouter does not list', async () => {
      const response = await handleModelEndpointsRequest(request(model.id), {
        params: Promise.resolve({ provider: 'deepseek', model: 'deepseek-v4.1-flash-1017' }),
      });

      expect(response.status).toBe(200);
      expect((await response.json()).data.endpoints).toEqual([
        model.endpoints[0],
        {
          tag: 'telnyx',
          provider_name: 'telnyx',
          context_length: 1_048_576,
          has_zdr: false,
          pricing: {
            prompt: '0.0000003',
            completion: '0.0000012',
            input_cache_read: '0.000000006',
            discount: 0,
          },
        },
      ]);
    });
  });

  test('lists the endpoints and prices of the model a latest alias resolves to', async () => {
    const alias = {
      id: '~anthropic/claude-sonnet-latest',
      name: 'Anthropic: Claude Sonnet Latest',
      alias_target: { slug: 'anthropic/claude-sonnet-5' },
      endpoints: [{ tag: 'anthropic', pricing: { prompt: '0.000003', completion: '0.000015' } }],
    };
    const target = {
      id: 'anthropic/claude-sonnet-5',
      name: 'Anthropic: Claude Sonnet 5',
      endpoints: [
        { tag: 'anthropic', pricing: { prompt: '0.000004', completion: '0.00002' } },
        { tag: 'google-vertex', pricing: { prompt: '0.000004', completion: '0.00002' } },
      ],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({
      [alias.id]: alias,
      [target.id]: target,
    });
    mockedGetVercelModelsMetadataFromDatabase.mockResolvedValue({
      [target.id]: {
        id: target.id,
        name: 'Claude Sonnet 5',
        endpoints: [
          {
            provider_name: 'vertexAnthropic',
            pricing: { prompt: '0.000005', completion: '0.00002' },
          },
        ],
      },
    });

    const response = await handleModelEndpointsRequest(request(alias.id), {
      params: Promise.resolve({ provider: '~anthropic', model: 'claude-sonnet-latest' }),
    });

    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.id).toBe(alias.id);
    expect(data.name).toBe(alias.name);
    expect(data.endpoints).toEqual([
      { tag: 'anthropic', pricing: { prompt: '0.000004', completion: '0.00002' } },
      { tag: 'google-vertex', pricing: { prompt: '0.000005', completion: '0.00002' } },
    ]);
  });

  test('supports ETag revalidation and HEAD with matching headers', async () => {
    const model = {
      id: 'openai/gpt-6.2-astra',
      name: 'OpenAI: GPT-6.2 Astra',
      endpoints: [{ provider_name: 'OpenAI' }],
    };
    mockedGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue({ [model.id]: model });
    const params = { params: Promise.resolve({ provider: 'openai', model: 'gpt-6.2-astra' }) };

    const get = await handleModelEndpointsRequest(request(model.id), params);
    const etag = get.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(get.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=60'
    );
    expect(get.headers.get('Vary')).toBe('Authorization');

    const notModified = await handleModelEndpointsRequest(
      new NextRequest(`https://example.test/api/openrouter/models/${model.id}/endpoints`, {
        headers: { 'If-None-Match': `W/${etag}` },
      }),
      params
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('ETag')).toBe(etag);

    const head = await handleModelEndpointsRequest(
      new NextRequest(`https://example.test/api/openrouter/models/${model.id}/endpoints`, {
        method: 'HEAD',
      }),
      params
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('ETag')).toBe(etag);
    expect(head.headers.get('Content-Type')).toBe(get.headers.get('Content-Type'));
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Cache-Control')).toBe(get.headers.get('Cache-Control'));
    expect(head.headers.get('Vary')).toBe(get.headers.get('Vary'));
  });
});
