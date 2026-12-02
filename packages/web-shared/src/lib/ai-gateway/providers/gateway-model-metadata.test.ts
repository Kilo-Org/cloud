import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { EndpointsSchema, ModelSchema, VercelModelSchema } from '@kilocode/db/schema-types';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { fetchMetadata } from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import {
  NO_ENDPOINTS_RESOURCE,
  formatModelIds,
  gatewayModelEndpointsSource,
  gatewayModelEndpointsUrl,
  gatewayModelsSource,
  openRouterGatewayModelsSource,
  joinGatewayModelEndpoints,
  readStoredGatewayModels,
  retainPreviousEntries,
  type ListedGatewayModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

const gateway = {
  type: 'vercel',
  apiUrl: 'https://gateway.test/v1',
  apiUrlOverrides: {},
  disableUrlSuffix: false,
  apiKey: 'test-key',
  apiKeyHeader: null,
  supportedChatApis: ['chat_completions'],
  responseTransforms: null,
  async transformRequest() {},
} satisfies Provider;

const otherGateway = { ...gateway, apiUrl: 'https://other-gateway.test/v1' } satisfies Provider;

const modelsSource = gatewayModelsSource(gateway, '/models');

const fillerModels = Array.from({ length: 100 }, (_, index) => ({
  id: `filler/model-${index}`,
  name: `Filler ${index}`,
}));

async function storeRows(rows: ReadonlyArray<[url: string, data: unknown]>) {
  await db.insert(ai_gateway_metadata_cache).values(rows.map(([url, data]) => ({ url, data })));
}

function storeList(models: unknown[]) {
  return storeRows([[modelsSource.url, { data: [...models, ...fillerModels] }]]);
}

function endpointsRow(modelId: string, data: unknown): [string, unknown] {
  return [gatewayModelEndpointsUrl(gateway, modelId), data];
}

function endpointsBody(endpoints: unknown) {
  return { data: { id: 'ignored', endpoints } };
}

function read() {
  return readStoredGatewayModels(gateway, modelsSource, db);
}

function modelsOf(listed: ListedGatewayModel[] | null) {
  return listed?.map(({ model }) => model);
}

function storedEndpointsOf(listed: ListedGatewayModel[] | null) {
  return new Map(
    listed?.flatMap(({ model, endpoints }) =>
      endpoints === undefined ? [] : [[model.id, endpoints] as const]
    )
  );
}

const upstreamModel = {
  id: 'vendor/full',
  name: 'Full',
  description: 'A long upstream description',
  created: 1_700_000_000,
  pricing: { prompt: '0.000001', completion: '0.000002' },
  type: 'language',
  alias_target: { slug: 'vendor/full-0731' },
  architecture: {
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    tokenizer: 'Other',
  },
  reasoning: { mandatory: false, supported_efforts: ['low', 'high'] },
};

const upstreamEndpoints = [
  {
    name: 'Provider One | vendor/full',
    tag: 'provider-one/fp8',
    provider_name: 'Provider One',
    context_length: 200_000,
    pricing: {
      prompt: '0.000001',
      completion: '0.000002',
      input_cache_read: '0.0000001',
      discount: 0.25,
      display_pricing: [{ kind: 'token', price: '0.000003' }],
    },
    has_zdr: true,
    has_no_training: false,
    uptime_last_30m: 99.5,
    latency_last_30m: { p50: 120 },
  },
  { tag: 'provider-two', provider_name: 'Provider Two', status: 0 },
];

beforeEach(async () => {
  await db.delete(ai_gateway_metadata_cache).where(sql`true`);
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
});

it('does not read a key for stored OpenRouter metadata, but uses it on the live list and endpoints', async () => {
  const readSecret = jest.fn(async (_name: string, _fallback: string) => 'selected-openrouter');
  installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
  const modelList = { data: [upstreamModel, ...fillerModels] };
  await storeRows([[openRouterGatewayModelsSource.url, modelList]]);
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(modelList))
    .mockResolvedValueOnce(Response.json(endpointsBody(upstreamEndpoints)));

  await expect(
    readStoredGatewayModels(OPENROUTER, openRouterGatewayModelsSource, db)
  ).resolves.not.toBeNull();
  expect(readSecret).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  await fetchMetadata(openRouterGatewayModelsSource);
  await fetchMetadata(gatewayModelEndpointsSource(OPENROUTER, 'vendor/full'));

  expect(readSecret.mock.calls).toEqual([
    ['OPENROUTER_API_KEY', ''],
    ['OPENROUTER_API_KEY', ''],
  ]);
  expect(
    fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
  ).toEqual(['Bearer selected-openrouter', 'Bearer selected-openrouter']);
});

it('rejects a malformed OpenRouter key before fetching live metadata', async () => {
  const readSecret = async () => 'synthetic-credential-marker\r\ninvalid';
  installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));

  await expect(fetchMetadata(openRouterGatewayModelsSource)).rejects.toThrow(
    /^Invalid provider credential header$/
  );
  await expect(
    fetchMetadata(gatewayModelEndpointsSource(OPENROUTER, 'vendor/full'))
  ).rejects.toThrow(/^Invalid provider credential header$/);
  expect(fetch).not.toHaveBeenCalled();
});

it('never fetches model metadata with a malformed selected Gateway credential', async () => {
  const source = gatewayModelsSource(
    { ...gateway, apiKey: { serverSecret: 'AI_GATEWAY_PROVIDER_API_KEY' } },
    '/models'
  );
  const previousReader = globalThis.__kilocodeServerSecretRead;
  const read = jest.fn<(name: string, envValue: string) => Promise<string>>(
    async () => 'metadata-fixture-first\r\nmetadata-fixture-second'
  );
  installServerSecretRead(read);
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));

  try {
    await expect(fetchMetadata(source)).rejects.toThrow(/^Invalid provider credential header$/);
    expect(read).toHaveBeenCalledWith('AI_GATEWAY_PROVIDER_API_KEY', expect.any(String));
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    globalThis.__kilocodeServerSecretRead = previousReader;
  }
});

describe('readStoredGatewayModels', () => {
  it('returns null when the list is not stored', async () => {
    await storeRows([endpointsRow('vendor/a', endpointsBody([]))]);

    await expect(read()).resolves.toBeNull();
  });

  it('returns the listed models in order, each with its endpoints', async () => {
    await storeList([{ id: 'vendor/b', name: 'B' }, upstreamModel, { id: 'vendor/a', name: 'A' }]);
    await storeRows([
      endpointsRow('vendor/a', endpointsBody([{ provider_name: 'a' }])),
      endpointsRow('vendor/b', endpointsBody([])),
      endpointsRow('vendor/full', endpointsBody(upstreamEndpoints)),
    ]);

    const stored = await read();

    expect(modelsOf(stored)).toEqual([
      { id: 'vendor/b', name: 'B' },
      {
        id: 'vendor/full',
        name: 'Full',
        type: 'language',
        alias_target: { slug: 'vendor/full-0731' },
        architecture: { output_modalities: ['text'] },
        reasoning: { mandatory: false, supported_efforts: ['low', 'high'] },
      },
      { id: 'vendor/a', name: 'A' },
      ...fillerModels,
    ]);
    expect(storedEndpointsOf(stored)).toEqual(
      new Map([
        ['vendor/b', []],
        [
          'vendor/full',
          [
            {
              tag: 'provider-one/fp8',
              provider_name: 'Provider One',
              context_length: 200_000,
              pricing: {
                prompt: '0.000001',
                completion: '0.000002',
                input_cache_read: '0.0000001',
                discount: 0.25,
              },
              has_zdr: true,
              has_no_training: false,
            },
            { tag: 'provider-two', provider_name: 'Provider Two' },
          ],
        ],
        ['vendor/a', [{ provider_name: 'a' }]],
      ])
    );
  });

  it('queries only the keys the schemas read', async () => {
    const execute = jest.spyOn(db, 'execute');
    await storeList([upstreamModel]);
    await storeRows([endpointsRow('vendor/full', endpointsBody(upstreamEndpoints))]);

    await read();

    const [query] = execute.mock.calls[0];
    const { rows } = await db.execute(query);
    expect(rows).toEqual([
      {
        models: {
          data: [
            {
              id: 'vendor/full',
              name: 'Full',
              type: 'language',
              alias_target: { slug: 'vendor/full-0731' },
              architecture: { output_modalities: ['text'] },
              reasoning: { mandatory: false, supported_efforts: ['low', 'high'] },
            },
            ...fillerModels,
          ],
        },
        endpoints: [
          {
            endpoints: [
              {
                tag: 'provider-one/fp8',
                provider_name: 'Provider One',
                context_length: 200_000,
                pricing: {
                  prompt: '0.000001',
                  completion: '0.000002',
                  input_cache_read: '0.0000001',
                  discount: 0.25,
                },
                has_zdr: true,
                has_no_training: false,
              },
              { tag: 'provider-two', provider_name: 'Provider Two' },
            ],
          },
          ...fillerModels.map(() => null),
        ],
      },
    ]);
  });

  it("keeps Vercel's context-length price tiers of an endpoint", async () => {
    const pricing = {
      prompt: '0.0000005',
      prompt_tiers: [
        { cost: '0.0000005', min: 0, max: 256000 },
        { cost: '0.000002', min: 256000 },
      ],
      completion: '0.000003',
      completion_tiers: [
        { cost: '0.000003', min: 0, max: 256000 },
        { cost: '0.000006', min: 256000 },
      ],
      image: '0',
      discount: 0,
    };
    await storeList([{ id: 'vendor/tiered', name: 'Tiered' }]);
    await storeRows([
      endpointsRow('vendor/tiered', endpointsBody([{ provider_name: 'alibaba', pricing }])),
    ]);

    const stored = await read();

    expect(storedEndpointsOf(stored)).toEqual(
      new Map([['vendor/tiered', [{ provider_name: 'alibaba', pricing }]]])
    );
  });

  it('maps a stored missing endpoints resource to its marker', async () => {
    await storeList([{ id: 'vendor/a-batch', name: 'A batch' }]);
    await storeRows([endpointsRow('vendor/a-batch', { status: 404 })]);

    const stored = await read();

    expect(storedEndpointsOf(stored)).toEqual(new Map([['vendor/a-batch', NO_ENDPOINTS_RESOURCE]]));
  });

  it('leaves out models whose endpoints row is missing or does not parse', async () => {
    await storeList([
      { id: 'vendor/ok', name: 'OK' },
      { id: 'vendor/missing', name: 'Missing' },
      { id: 'vendor/not-a-list', name: 'Not a list' },
      { id: 'vendor/not-an-object', name: 'Not an object' },
      { id: 'vendor/no-data', name: 'No data' },
    ]);
    await storeRows([
      endpointsRow('vendor/ok', endpointsBody([{ provider_name: 'ok' }])),
      endpointsRow('vendor/not-a-list', endpointsBody('not-a-list')),
      endpointsRow('vendor/not-an-object', endpointsBody([{ provider_name: 'ok' }, 'nope'])),
      endpointsRow('vendor/no-data', { status: 500 }),
    ]);

    const stored = await read();

    expect(
      modelsOf(stored)
        ?.slice(0, 5)
        .map(model => model.id)
    ).toEqual([
      'vendor/ok',
      'vendor/missing',
      'vendor/not-a-list',
      'vendor/not-an-object',
      'vendor/no-data',
    ]);
    expect(storedEndpointsOf(stored)).toEqual(new Map([['vendor/ok', [{ provider_name: 'ok' }]]]));
  });

  it.each([
    ['a non-list data field', { data: 'nope' }],
    ['a model without an id', { data: [...fillerModels, { name: 'No id' }] }],
    ['a non-object model', { data: [...fillerModels, 'vendor/a'] }],
    ['a body without data', { models: fillerModels }],
  ])('throws when the stored list has %s', async (_label, list) => {
    await storeRows([[modelsSource.url, list]]);

    await expect(read()).rejects.toThrow();
  });

  it('throws when the stored list looks truncated', async () => {
    await storeRows([[modelsSource.url, { data: fillerModels.slice(1) }]]);

    await expect(read()).rejects.toThrow(
      `Suspicious: ${modelsSource.url} returned 99 entries, fewer than 100`
    );
  });

  it('keeps the zod semantics of JSON null values', async () => {
    const modelWithNulls = {
      id: 'vendor/nulls',
      name: 'Nulls',
      type: null,
      alias_target: null,
      architecture: null,
      reasoning: null,
    };
    const endpointsBodies = {
      'vendor/null-flags': endpointsBody([
        { provider_name: 'flags', has_zdr: null, has_no_training: null },
      ]),
      'vendor/null-tag': endpointsBody([{ tag: null, provider_name: 'tag' }]),
      'vendor/null-pricing': endpointsBody([{ provider_name: 'pricing', pricing: null }]),
      'vendor/null-price': endpointsBody([
        { provider_name: 'price', pricing: { prompt: '1', completion: '2', image: null } },
      ]),
      'vendor/null-context-length': endpointsBody([
        { provider_name: 'context', context_length: null },
      ]),
    };
    await storeList([
      modelWithNulls,
      ...Object.keys(endpointsBodies).map(id => ({ id, name: id })),
    ]);
    await storeRows(Object.entries(endpointsBodies).map(([id, body]) => endpointsRow(id, body)));

    const stored = await read();

    expect(stored?.[0]?.model).toEqual(ModelSchema.parse(modelWithNulls));
    expect(stored?.[0]?.model).toEqual({ id: 'vendor/nulls', name: 'Nulls' });
    for (const [id, body] of Object.entries(endpointsBodies)) {
      expect([id, storedEndpointsOf(stored).has(id)]).toEqual([
        id,
        EndpointsSchema.safeParse(body).success,
      ]);
    }
    expect(storedEndpointsOf(stored)).toEqual(
      new Map([['vendor/null-flags', [{ provider_name: 'flags' }]]])
    );
  });

  it('keeps only the geo region of each endpoint inference region', async () => {
    await storeList([{ id: 'vendor/regional', name: 'Regional' }]);
    await storeRows([
      endpointsRow(
        'vendor/regional',
        endpointsBody([
          {
            provider_name: 'bedrock',
            inference_regions: [
              { scope: 'zone', geo_region: 'us', pricing: { prompt: '1', completion: '2' } },
              { scope: 'global' },
              { scope: 'specific', geo_region: 'eu', provider_region: 'eu-central-1' },
            ],
          },
          { provider_name: 'vertex', inference_regions: null },
        ])
      ),
    ]);

    expect(storedEndpointsOf(await read())).toEqual(
      new Map([
        [
          'vendor/regional',
          [
            {
              provider_name: 'bedrock',
              inference_regions: [{ geo_region: 'us' }, {}, { geo_region: 'eu' }],
            },
            { provider_name: 'vertex' },
          ],
        ],
      ])
    );
  });

  it('keeps the model description fields only for a source whose schema has them', async () => {
    const described = {
      id: 'vendor/described',
      name: 'Described',
      type: 'language',
      owned_by: 'vendor',
      description: 'A described model',
      created: 1_755_815_280,
      released: 1_790_000_000,
      context_window: 256_000,
      max_tokens: 32_000,
      modalities: { input: ['text'], output: ['text'] },
      supported_parameters: ['tools'],
      pricing: { input: '0.000001', output: '0.000002', input_cache_read: null },
      deprecated_at: Date.UTC(2027, 0, 15),
      reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
    };
    await storeList([described]);
    const vercelSource = gatewayModelsSource(gateway, '/models', VercelModelSchema);

    const [vercelModel] = modelsOf(await readStoredGatewayModels(gateway, vercelSource, db)) ?? [];
    const [plainModel] = modelsOf(await read()) ?? [];

    expect(vercelModel).toEqual({
      id: 'vendor/described',
      name: 'Described',
      type: 'language',
      description: 'A described model',
      created: 1_755_815_280,
      released: 1_790_000_000,
      context_window: 256_000,
      max_tokens: 32_000,
      modalities: { input: ['text'], output: ['text'] },
      supported_parameters: ['tools'],
      pricing: { input: '0.000001', output: '0.000002' },
      deprecated_at: Date.UTC(2027, 0, 15),
      reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
    });
    expect(plainModel).toEqual({ id: 'vendor/described', name: 'Described', type: 'language' });
  });

  it('joins only endpoints rows of the given gateway', async () => {
    await storeList([
      { id: 'vendor/a', name: 'A' },
      { id: 'vendor/b', name: 'B' },
    ]);
    await storeRows([
      endpointsRow('vendor/a', endpointsBody([{ provider_name: 'own' }])),
      [gatewayModelEndpointsUrl(otherGateway, 'vendor/a'), endpointsBody([{ provider_name: 'x' }])],
      [gatewayModelEndpointsUrl(otherGateway, 'vendor/b'), endpointsBody([{ provider_name: 'x' }])],
    ]);

    const stored = await read();

    expect(storedEndpointsOf(stored)).toEqual(new Map([['vendor/a', [{ provider_name: 'own' }]]]));
  });

  it('matches model ids that contain alias and variant characters', async () => {
    const modelIds = ['~vendor/model-latest', 'vendor/model:free'];
    await storeList(modelIds.map(id => ({ id, name: id })));
    await storeRows(modelIds.map(id => endpointsRow(id, endpointsBody([{ provider_name: id }]))));

    const stored = await read();

    expect(storedEndpointsOf(stored)).toEqual(
      new Map([
        ['~vendor/model-latest', [{ provider_name: '~vendor/model-latest' }]],
        ['vendor/model:free', [{ provider_name: 'vendor/model:free' }]],
      ])
    );
  });
});

describe('joinGatewayModelEndpoints', () => {
  const listedFillers = fillerModels.map((model): ListedGatewayModel => ({
    model,
    endpoints: [{ provider_name: 'filler' }],
  }));

  it('attaches endpoints and reports models without endpoints or an endpoints resource', () => {
    const joined = joinGatewayModelEndpoints(gateway, [
      { model: { id: 'vendor/c', name: 'C' }, endpoints: undefined },
      { model: { id: 'vendor/b-batch', name: 'B batch' }, endpoints: NO_ENDPOINTS_RESOURCE },
      { model: { id: 'vendor/a', name: 'A' }, endpoints: [{ provider_name: 'a' }] },
      { model: { id: 'vendor/a-batch', name: 'A batch' }, endpoints: NO_ENDPOINTS_RESOURCE },
      { model: { id: 'vendor/b', name: 'B' }, endpoints: undefined },
      ...listedFillers,
    ]);

    expect(Object.keys(joined.models)).toEqual([
      'vendor/a',
      ...fillerModels.map(model => model.id),
    ]);
    expect(joined.models['vendor/a']).toEqual({
      id: 'vendor/a',
      name: 'A',
      endpoints: [{ provider_name: 'a' }],
    });
    expect(joined.withoutEndpointsResource).toEqual(['vendor/a-batch', 'vendor/b-batch']);
    expect(joined.withoutStoredEndpoints).toEqual(['vendor/b', 'vendor/c']);
  });

  it('throws when fewer than 100 models have usable endpoints', () => {
    expect(() =>
      joinGatewayModelEndpoints(gateway, [
        { model: { id: 'vendor/a-batch', name: 'A batch' }, endpoints: NO_ENDPOINTS_RESOURCE },
        ...listedFillers.slice(1),
      ])
    ).toThrow(
      'Suspicious: only 99 vercel models have usable endpoints, fewer than 100; excluded: vendor/a-batch'
    );
  });
});

describe('retainPreviousEntries', () => {
  const model = (id: string, provider: string, aliasTarget?: string) => ({
    id,
    name: id,
    ...(aliasTarget && { alias_target: { slug: aliasTarget } }),
    endpoints: [{ provider_name: provider }],
  });

  it('keeps previous entries for models without stored endpoints and aliases to them', () => {
    const previous = {
      '~vendor/a-latest': model('~vendor/a-latest', 'before', 'vendor/a'),
      'vendor/a': model('vendor/a', 'before'),
      'vendor/kept': model('vendor/kept', 'before'),
    };
    const joined = {
      models: {
        '~vendor/a-latest': model('~vendor/a-latest', 'now', 'vendor/new'),
        '~vendor/kept-latest': model('~vendor/kept-latest', 'now', 'vendor/kept'),
        '~vendor/fresh-latest': model('~vendor/fresh-latest', 'now', 'vendor/new'),
        'vendor/a': model('vendor/a', 'now'),
      },
      withoutEndpointsResource: [],
      withoutStoredEndpoints: ['vendor/kept', 'vendor/new'],
    };

    expect(retainPreviousEntries(joined, previous)).toEqual({
      '~vendor/a-latest': previous['~vendor/a-latest'],
      '~vendor/kept-latest': joined.models['~vendor/kept-latest'],
      'vendor/a': joined.models['vendor/a'],
      'vendor/kept': previous['vendor/kept'],
    });
  });

  it('leaves out a retargeted alias whose previous target left the catalog', () => {
    const previous = {
      '~vendor/delisted-latest': model('~vendor/delisted-latest', 'before', 'vendor/delisted'),
      '~vendor/batch-latest': model('~vendor/batch-latest', 'before', 'vendor/batch'),
      'vendor/delisted': model('vendor/delisted', 'before'),
      'vendor/batch': model('vendor/batch', 'before'),
    };
    const joined = {
      models: {
        '~vendor/delisted-latest': model('~vendor/delisted-latest', 'now', 'vendor/new'),
        '~vendor/batch-latest': model('~vendor/batch-latest', 'now', 'vendor/new'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: ['vendor/batch'],
      withoutStoredEndpoints: ['vendor/new'],
    };

    expect(retainPreviousEntries(joined, previous)).toEqual({
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('leaves out an alias to a model listed without an endpoints resource', () => {
    const previous = {
      '~vendor/batch-latest': model('~vendor/batch-latest', 'before', 'vendor/batch'),
      'vendor/batch': model('vendor/batch', 'before'),
    };
    const joined = {
      models: {
        '~vendor/batch-latest': model('~vendor/batch-latest', 'now', 'vendor/batch'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: ['vendor/batch'],
      withoutStoredEndpoints: [],
    };

    expect(retainPreviousEntries(joined, previous)).toEqual({
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('restores the previous target of a retargeted alias while that target is listed', () => {
    const previous = {
      '~vendor/batch-latest': model('~vendor/batch-latest', 'before', 'vendor/kept'),
      'vendor/batch': model('vendor/batch', 'before'),
    };
    const joined = {
      models: {
        '~vendor/batch-latest': model('~vendor/batch-latest', 'now', 'vendor/batch'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: ['vendor/batch'],
      withoutStoredEndpoints: [],
    };

    expect(retainPreviousEntries(joined, previous)).toEqual({
      '~vendor/batch-latest': previous['~vendor/batch-latest'],
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('leaves out a chained alias whose target alias is left out', () => {
    const joined = {
      models: {
        '~vendor/a-latest': model('~vendor/a-latest', 'now', '~vendor/b-latest'),
        '~vendor/b-latest': model('~vendor/b-latest', 'now', 'vendor/gone'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: [],
      withoutStoredEndpoints: ['vendor/gone'],
    };

    expect(retainPreviousEntries(joined, {})).toEqual({
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('leaves out an alias whose target is not listed at all', () => {
    const joined = {
      models: {
        '~vendor/unlisted-latest': model('~vendor/unlisted-latest', 'now', 'vendor/unlisted'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: [],
      withoutStoredEndpoints: [],
    };

    expect(retainPreviousEntries(joined, {})).toEqual({
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('leaves out a restored alias whose previous target is unavailable too', () => {
    const previous = {
      '~vendor/a-latest': model('~vendor/a-latest', 'before', 'vendor/gone'),
    };
    const joined = {
      models: {
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: [],
      withoutStoredEndpoints: ['~vendor/a-latest'],
    };

    expect(retainPreviousEntries(joined, previous)).toEqual({
      'vendor/kept': joined.models['vendor/kept'],
    });
  });

  it('restores a chained alias to a previous target that is still listed', () => {
    const previous = {
      '~vendor/a-latest': model('~vendor/a-latest', 'before', 'vendor/kept'),
    };
    const joined = {
      models: {
        '~vendor/a-latest': model('~vendor/a-latest', 'now', '~vendor/b-latest'),
        '~vendor/b-latest': model('~vendor/b-latest', 'now', 'vendor/gone'),
        'vendor/kept': model('vendor/kept', 'now'),
      },
      withoutEndpointsResource: [],
      withoutStoredEndpoints: ['vendor/gone'],
    };

    const result = retainPreviousEntries(joined, previous);

    expect(result).toEqual({
      '~vendor/a-latest': previous['~vendor/a-latest'],
      'vendor/kept': joined.models['vendor/kept'],
    });
    expect(Object.hasOwn(result, '~vendor/b-latest')).toBe(false);
  });
});

describe('formatModelIds', () => {
  const modelIds = (count: number) => Array.from({ length: count }, (_, index) => `m${index}`);

  it('lists up to 20 model ids', () => {
    expect(formatModelIds(modelIds(20))).toBe(modelIds(20).join(', '));
  });

  it('lists the first 20 model ids and counts the rest', () => {
    expect(formatModelIds(modelIds(23))).toBe(`${modelIds(20).join(', ')} and 3 more`);
  });
});
