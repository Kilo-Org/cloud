import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';

const mockWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
}));

import { ai_gateway_config } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  gatewayModelEndpointsUrl,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  extractVercelEndpointRoutingInfo,
  extractVercelInferenceProviderIdsFromModel,
  getOpenRouterChatModelIds,
  getOpenRouterModelsMetadataFromDatabase,
  getSystemOneModelIds,
  getVercelLanguageModelIds,
  getVercelModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  CACHE_TTL_MS,
  clearStoredMetadata,
  endpointsRows,
  fillerModels,
  gatewayModel,
  listRow,
  loadColdGatewayModelsCache,
  storeOpenRouterModels,
  storeRows,
  storeVercelModels,
  textModel,
  withFillerModels,
} from '../../../tests/helpers/gateway-models-cache.test-helpers';

// The caches under test live at module scope, so each test starts a new cache window by moving
// the clock past the TTL instead of reloading the module.
const realDateNow = Date.now.bind(Date);
let clockOffsetMs = 0;

function startNextCacheWindow() {
  clockOffsetMs += CACHE_TTL_MS + 1;
}

beforeEach(async () => {
  await clearStoredMetadata();
  startNextCacheWindow();
  jest.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockOffsetMs);
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  mockWarnExceptInTest.mockClear();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
});

describe('getVercelLanguageModelIds', () => {
  it('includes Vercel language models even when they have no endpoints', () => {
    expect(
      getVercelLanguageModelIds({
        'vendor/with-endpoints': gatewayModel({ id: 'vendor/with-endpoints', type: 'language' }),
        'vendor/no-endpoints': gatewayModel({
          id: 'vendor/no-endpoints',
          type: 'language',
          endpoints: [],
        }),
        'vendor/untyped': gatewayModel({ id: 'vendor/untyped', endpoints: [] }),
        'vendor/embedding': gatewayModel({
          id: 'vendor/embedding',
          type: 'embedding',
          endpoints: [],
        }),
        'vendor/realtime': gatewayModel({ id: 'vendor/realtime', type: 'realtime' }),
        'vendor/evaluation': gatewayModel({ id: 'vendor/evaluation', type: 'evaluation' }),
        'vendor/image-gen': gatewayModel({ id: 'vendor/image-gen', type: 'image' }),
      })
    ).toEqual(['vendor/with-endpoints', 'vendor/no-endpoints']);
  });
});

describe('getOpenRouterChatModelIds', () => {
  it('includes only OpenRouter models that output text or images', () => {
    const outputs = (output_modalities: string[]) => ({ architecture: { output_modalities } });
    expect(
      getOpenRouterChatModelIds({
        'vendor/text': gatewayModel({ id: 'vendor/text', ...outputs(['text']) }),
        'vendor/image-text': gatewayModel({
          id: 'vendor/image-text',
          ...outputs(['image', 'text']),
        }),
        'vendor/decide': gatewayModel({ id: 'vendor/decide', ...outputs(['decisions']) }),
        'vendor/embed': gatewayModel({ id: 'vendor/embed', ...outputs(['embeddings']) }),
        'vendor/transcribe': gatewayModel({
          id: 'vendor/transcribe',
          ...outputs(['transcription']),
        }),
        'vendor/image': gatewayModel({ id: 'vendor/image', ...outputs(['image']) }),
      })
    ).toEqual(['vendor/text', 'vendor/image-text', 'vendor/image']);
  });
});

describe('getSystemOneModelIds', () => {
  it('includes free variants and aliases of models that output decisions', () => {
    const decisions = { output_modalities: ['decisions'] };
    expect(
      getSystemOneModelIds({
        'typesafe-ai/jev': gatewayModel({ id: 'typesafe-ai/jev', type: 'evaluation' }),
        'typesafe/jev-1.13': gatewayModel({ id: 'typesafe/jev-1.13', architecture: decisions }),
        '~typesafe/jev-latest': gatewayModel({
          id: '~typesafe/jev-latest',
          alias_target: { slug: 'typesafe/jev-1.13' },
          architecture: decisions,
          endpoints: [],
        }),
        'respan/span-01-lite:free': gatewayModel({
          id: 'respan/span-01-lite:free',
          architecture: decisions,
        }),
        'typesafe/jev-router': gatewayModel({
          id: 'typesafe/jev-router',
          architecture: { output_modalities: ['text'] },
        }),
        'vendor/untyped': gatewayModel({ id: 'vendor/untyped' }),
      })
    ).toEqual([
      'typesafe-ai/jev',
      'typesafe/jev-1.13',
      '~typesafe/jev-latest',
      'respan/span-01-lite:free',
    ]);
  });
});

describe('extractVercelInferenceProviderIdsFromModel', () => {
  it('builds a deduplicated plain provider list for a model', () => {
    const model: GatewayModelWithEndpoints = {
      id: 'anthropic/claude-sonnet-4.5',
      name: 'Claude Sonnet 4.5',
      endpoints: [
        { provider_name: 'anthropic' },
        { provider_name: 'bedrock' },
        { provider_name: 'anthropic' },
        { tag: 'fallback-without-provider-name' },
      ],
    };

    expect(extractVercelInferenceProviderIdsFromModel(model)).toEqual(['anthropic', 'bedrock']);
  });
});

describe('extractVercelEndpointRoutingInfo', () => {
  it('extracts per-endpoint provider, privacy guarantees, and pinnable regions', () => {
    const model = gatewayModel({
      id: 'vendor/regional',
      endpoints: [
        {
          provider_name: 'openai',
          has_no_training: true,
          has_zdr: true,
          inference_regions: [{ geo_region: 'eu' }, { geo_region: 'us' }],
        },
        {
          provider_name: 'bedrock',
          has_no_training: false,
          has_zdr: false,
          inference_regions: [{ geo_region: 'us' }],
        },
      ],
    });

    expect(extractVercelEndpointRoutingInfo(model)).toEqual([
      {
        providerId: 'openai',
        hasNoTraining: true,
        hasZdr: true,
        regions: new Set(['eu', 'us']),
      },
      {
        providerId: 'bedrock',
        hasNoTraining: false,
        hasZdr: false,
        regions: new Set(['us']),
      },
    ]);
  });

  it('pins a geography to zone, provider-specific and legacy entries, but not to global ones', () => {
    const model = gatewayModel({
      id: 'vendor/regional',
      endpoints: [
        {
          provider_name: 'zone-and-specific',
          inference_regions: [
            { scope: 'zone', geo_region: 'us' },
            { geo_region: 'eu' },
            { scope: 'specific', geo_region: 'jp', provider_region: 'ap-northeast-1' },
            { scope: 'global', geo_region: 'au' },
            { geo_region: 'eu', provider_region: 'eu-central-1' },
          ],
        },
        {
          provider_name: 'provider-specific-only',
          inference_regions: [
            { scope: 'specific', geo_region: 'us', provider_region: 'us-east-1' },
            { scope: 'global', geo_region: 'eu' },
            { provider_region: 'us-west-2', geo_region: 'us' },
          ],
        },
      ],
    });

    expect(extractVercelEndpointRoutingInfo(model)).toEqual([
      {
        providerId: 'zone-and-specific',
        hasNoTraining: false,
        hasZdr: false,
        regions: new Set(['eu', 'jp', 'us']),
      },
      {
        providerId: 'provider-specific-only',
        hasNoTraining: false,
        hasZdr: false,
        regions: new Set(['us']),
      },
    ]);
  });

  it('keeps multiple endpoints of one provider distinct so per-endpoint guarantees stay coupled', () => {
    const model = gatewayModel({
      id: 'vendor/regional',
      endpoints: [
        {
          provider_name: 'vertex',
          has_no_training: false,
          has_zdr: false,
          inference_regions: [{ geo_region: 'eu' }],
        },
        {
          provider_name: 'vertex',
          has_no_training: true,
          has_zdr: true,
          inference_regions: [{ geo_region: 'jp' }],
        },
      ],
    });

    expect(extractVercelEndpointRoutingInfo(model)).toEqual([
      { providerId: 'vertex', hasNoTraining: false, hasZdr: false, regions: new Set(['eu']) },
      { providerId: 'vertex', hasNoTraining: true, hasZdr: true, regions: new Set(['jp']) },
    ]);
  });

  it('ignores unknown and missing geo regions, defaults missing guarantees to false, and skips endpoints without a provider', () => {
    const model = gatewayModel({
      id: 'vendor/regional',
      endpoints: [
        {
          provider_name: 'bedrock',
          inference_regions: [
            {},
            { geo_region: 'mars' },
            { geo_region: 'au' },
            { geo_region: 'EU' },
          ],
        },
        { provider_name: 'vertex', has_no_training: true, inference_regions: [] },
        { provider_name: 'anthropic', has_zdr: true },
        { tag: 'fallback-without-provider-name', inference_regions: [{ geo_region: 'eu' }] },
      ],
    });

    expect(extractVercelEndpointRoutingInfo(model)).toEqual([
      { providerId: 'bedrock', hasNoTraining: false, hasZdr: false, regions: new Set(['au']) },
      { providerId: 'vertex', hasNoTraining: true, hasZdr: false, regions: new Set() },
      { providerId: 'anthropic', hasNoTraining: false, hasZdr: true, regions: new Set() },
    ]);
  });

  it('returns an empty list for a model without endpoints', () => {
    expect(
      extractVercelEndpointRoutingInfo(gatewayModel({ id: 'vendor/none', endpoints: [] }))
    ).toEqual([]);
  });
});

describe('gateway model metadata readers', () => {
  it('returns the stored models with their stored endpoints', async () => {
    await storeOpenRouterModels([
      textModel('openai/gpt-4o'),
      gatewayModel({
        id: '~openai/gpt-latest',
        alias_target: { slug: 'openai/gpt-4o' },
        endpoints: [],
      }),
    ]);
    await storeVercelModels([
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.5',
        type: 'language',
        endpoints: [{ provider_name: 'anthropic', has_zdr: true }, { provider_name: 'bedrock' }],
      }),
    ]);

    await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(
      withFillerModels({
        'openai/gpt-4o': textModel('openai/gpt-4o'),
        '~openai/gpt-latest': gatewayModel({
          id: '~openai/gpt-latest',
          endpoints: [],
        }),
      })
    );
    await expect(getVercelModelsMetadataFromDatabase()).resolves.toEqual(
      withFillerModels({
        'anthropic/claude-sonnet-4.5': gatewayModel({
          id: 'anthropic/claude-sonnet-4.5',
          type: 'language',
          endpoints: [{ provider_name: 'anthropic', has_zdr: true }, { provider_name: 'bedrock' }],
        }),
      })
    );
  });

  it('leaves out models without stored endpoints or without an endpoints resource', async () => {
    await storeRows([
      [
        vercelGatewayModelsSource.url,
        {
          data: [
            { id: 'vendor/listed', name: 'Listed' },
            { id: 'vendor/not-stored', name: 'Not stored' },
            { id: 'vendor/listed-batch', name: 'Batch' },
            { id: 'vendor/unparseable', name: 'Unparseable' },
            ...fillerModels.map(model => ({ ...model, endpoints: undefined })),
          ],
        },
      ],
      [
        gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, 'vendor/listed'),
        { data: { endpoints: [{ provider_name: 'test' }] } },
      ],
      [gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, 'vendor/listed-batch'), { status: 404 }],
      [
        gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, 'vendor/unparseable'),
        { data: { endpoints: 'not-a-list' } },
      ],
      ...endpointsRows(VERCEL_AI_GATEWAY, fillerModels),
    ]);

    await expect(getVercelModelsMetadataFromDatabase()).resolves.toEqual(
      withFillerModels({
        'vendor/listed': {
          id: 'vendor/listed',
          name: 'Listed',
          endpoints: [{ provider_name: 'test' }],
        },
      })
    );
    expect(mockWarnExceptInTest).toHaveBeenCalledWith(
      '[getGatewayModels] 2 Vercel models have no usable stored endpoints: vendor/not-stored, vendor/unparseable'
    );
  });

  it('keeps a pinned alias available until its new target has stored endpoints', async () => {
    const alias = '~vendor/model-latest';
    const previousTarget = textModel('vendor/model-a');
    const newTarget = textModel('vendor/model-b');
    await db.insert(ai_gateway_config).values({
      latest_alias_targets: { aliases: [{ alias, target: previousTarget.id }] },
    });
    await storeOpenRouterModels([
      { ...textModel(alias), alias_target: { slug: previousTarget.id } },
      previousTarget,
    ]);
    await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(previousTarget.id);

    await storeRows([
      listRow(openRouterGatewayModelsSource.url, [
        { ...textModel(alias), alias_target: { slug: newTarget.id } },
        previousTarget,
        newTarget,
        ...fillerModels,
      ]),
    ]);
    startNextCacheWindow();

    await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(previousTarget.id);
    await expect(isValidOpenRouterModelId(previousTarget.id)).resolves.toBe(true);
    await expect(isValidOpenRouterModelId(newTarget.id)).resolves.toBe(false);

    await storeRows(endpointsRows(OPENROUTER, [newTarget]));
    await db
      .update(ai_gateway_config)
      .set({
        latest_alias_targets: { aliases: [{ alias, target: newTarget.id }] },
      })
      .where(eq(ai_gateway_config.id, 1));
    startNextCacheWindow();

    await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(newTarget.id);
    await expect(isValidOpenRouterModelId(newTarget.id)).resolves.toBe(true);
  });

  it('keeps the previous entry of a listed model whose endpoints row becomes unusable', async () => {
    const model = gatewayModel({ id: 'vendor/flaky', endpoints: [{ provider_name: 'before' }] });
    await storeVercelModels([model]);
    await expect(getVercelModelsMetadataFromDatabase()).resolves.toHaveProperty(
      'vendor/flaky',
      model
    );

    await storeRows([
      [gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, model.id), { data: { endpoints: 'nope' } }],
    ]);
    startNextCacheWindow();

    await expect(getVercelModelsMetadataFromDatabase()).resolves.toHaveProperty(
      'vendor/flaky',
      model
    );
  });

  it('keeps a listed alias but does not expose a target without stored endpoints on a cold start', async () => {
    const coldCache = await loadColdGatewayModelsCache();
    await storeRows([
      listRow(openRouterGatewayModelsSource.url, [
        { ...textModel('~vendor/cold-latest'), alias_target: { slug: 'vendor/cold-new' } },
        textModel('vendor/cold-new'),
        ...fillerModels,
      ]),
      ...endpointsRows(OPENROUTER, [textModel('~vendor/cold-latest'), ...fillerModels]),
    ]);

    const models = await coldCache.getOpenRouterModelsMetadataFromDatabase();

    expect(models['~vendor/cold-latest']).toEqual(textModel('~vendor/cold-latest'));
    expect(models).not.toHaveProperty('vendor/cold-new');
    expect(Object.keys(models)).toHaveLength(fillerModels.length + 1);
  });

  it('keeps the last good map when the stored list row disappears', async () => {
    const good = withFillerModels({ 'openai/gpt-4o': textModel('openai/gpt-4o') });
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);
    await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(good);

    await clearStoredMetadata();
    await storeRows([
      [gatewayModelEndpointsUrl(OPENROUTER, 'openai/gpt-4o'), { data: { endpoints: [] } }],
    ]);
    startNextCacheWindow();

    await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(good);
    expect(mockWarnExceptInTest).toHaveBeenCalledWith(
      expect.stringContaining('[cached-fetch] gatewayModels[openrouter] refresh failed:')
    );
  });

  it('never fetches upstream when the list or endpoints rows are missing', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected upstream fetch'));
    await storeRows([
      listRow(vercelGatewayModelsSource.url, [
        textModel('vendor/no-endpoints-row'),
        ...fillerModels,
      ]),
      ...endpointsRows(VERCEL_AI_GATEWAY, fillerModels),
    ]);

    await expect(getVercelModelsMetadataFromDatabase()).resolves.toEqual(withFillerModels({}));
    const coldCache = await loadColdGatewayModelsCache();
    await expect(coldCache.getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual({});
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads the database once per cache window', async () => {
    const execute = jest.spyOn(readDb, 'execute');
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    await getOpenRouterModelsMetadataFromDatabase();
    await storeOpenRouterModels([textModel('openai/gpt-4o'), textModel('openai/gpt-5')]);

    await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(
      withFillerModels({ 'openai/gpt-4o': textModel('openai/gpt-4o') })
    );
    expect(execute).toHaveBeenCalledTimes(1);

    startNextCacheWindow();

    await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(
      withFillerModels({
        'openai/gpt-4o': textModel('openai/gpt-4o'),
        'openai/gpt-5': textModel('openai/gpt-5'),
      })
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });

  const unusableCatalogs: Array<[label: string, store: () => Promise<void>]> = [
    [
      'a list that does not parse',
      () => storeRows([[openRouterGatewayModelsSource.url, { data: 'not-a-list' }]]),
    ],
    [
      'a truncated list',
      () =>
        storeRows([
          listRow(openRouterGatewayModelsSource.url, fillerModels.slice(1)),
          ...endpointsRows(OPENROUTER, fillerModels.slice(1)),
        ]),
    ],
    [
      'too few models with stored endpoints',
      () =>
        storeRows([
          listRow(openRouterGatewayModelsSource.url, fillerModels),
          ...endpointsRows(OPENROUTER, fillerModels.slice(1)),
        ]),
    ],
    ['a missing list row', () => clearStoredMetadata()],
  ];

  it.each(unusableCatalogs)(
    'keeps serving the last good models when a refresh finds %s',
    async (_label, storeUnusableCatalog) => {
      await storeOpenRouterModels([textModel('openai/gpt-4o')]);
      await getOpenRouterModelsMetadataFromDatabase();
      await clearStoredMetadata();
      await storeUnusableCatalog();

      startNextCacheWindow();

      await expect(getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual(
        withFillerModels({ 'openai/gpt-4o': textModel('openai/gpt-4o') })
      );
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        expect.stringContaining('[cached-fetch] gatewayModels[openrouter] refresh failed:')
      );
    }
  );

  it.each(unusableCatalogs)(
    'returns an empty map on a cold start that finds %s',
    async (_label, storeUnusableCatalog) => {
      await storeUnusableCatalog();
      const coldCache = await loadColdGatewayModelsCache();

      await expect(coldCache.getOpenRouterModelsMetadataFromDatabase()).resolves.toEqual({});
      expect(mockWarnExceptInTest).toHaveBeenCalledWith(
        expect.stringContaining('[cached-fetch] gatewayModels[openrouter] refresh failed:')
      );
    }
  );
});
