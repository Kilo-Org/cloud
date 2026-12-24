import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';

const mockWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
}));

import { ai_gateway_config } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type * as CachedFetchModule from '@kilocode/web-shared/lib/cached-fetch';
import { FAILURE_BACKOFF_MS } from '@kilocode/web-shared/lib/cached-fetch';
import * as drizzle from '@kilocode/web-shared/lib/drizzle';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getCachedVercelInferenceProviderIdsForModel,
  getCachedVercelLanguageModelEndpointsForModel,
  getCachedVercelModelEndpointsForModelWithSource,
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  CACHE_TTL_MS,
  clearStoredMetadata,
  gatewayModel,
  loadColdGatewayModelsCache,
  storeOpenRouterModels,
  storeVercelModels,
  textModel,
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

describe('isValidOpenRouterModelId', () => {
  it('reads Vercel inference providers from the database catalog', async () => {
    await storeVercelModels([
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.5',
        endpoints: [
          { provider_name: 'anthropic' },
          { provider_name: 'bedrock' },
          { provider_name: 'anthropic' },
        ],
      }),
    ]);

    await expect(
      getCachedVercelInferenceProviderIdsForModel('anthropic/claude-sonnet-4.5')
    ).resolves.toEqual(['anthropic', 'bedrock']);
  });

  it('reads Vercel endpoint routing and privacy info for language models from the database catalog', async () => {
    await storeVercelModels([
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.5',
        type: 'language',
        endpoints: [
          {
            provider_name: 'anthropic',
            has_no_training: true,
            has_zdr: true,
            inference_regions: [{ geo_region: 'us' }],
          },
          {
            provider_name: 'bedrock',
            has_no_training: false,
            inference_regions: [{ geo_region: 'eu' }, {}],
          },
        ],
      }),
      gatewayModel({
        id: 'vendor/embedding',
        type: 'embedding',
        endpoints: [{ provider_name: 'test', inference_regions: [{ geo_region: 'us' }] }],
      }),
      gatewayModel({ id: 'vendor/unpinnable', type: 'language' }),
    ]);

    await expect(
      getCachedVercelLanguageModelEndpointsForModel('anthropic/claude-sonnet-4.5')
    ).resolves.toEqual([
      { providerId: 'anthropic', hasNoTraining: true, hasZdr: true, regions: new Set(['us']) },
      { providerId: 'bedrock', hasNoTraining: false, hasZdr: false, regions: new Set(['eu']) },
    ]);
    await expect(
      getCachedVercelLanguageModelEndpointsForModel('vendor/unpinnable')
    ).resolves.toEqual([
      { providerId: 'test', hasNoTraining: false, hasZdr: false, regions: new Set() },
    ]);
    await expect(
      getCachedVercelLanguageModelEndpointsForModel('vendor/embedding')
    ).resolves.toBeNull();
    await expect(
      getCachedVercelLanguageModelEndpointsForModel('vendor/unlisted')
    ).resolves.toBeNull();
    await expect(
      getCachedVercelModelEndpointsForModelWithSource('vendor/embedding', 'embedding')
    ).resolves.toEqual({
      endpoints: [
        { providerId: 'test', hasNoTraining: false, hasZdr: false, regions: new Set(['us']) },
      ],
      coldDefault: false,
    });
    await expect(
      getCachedVercelModelEndpointsForModelWithSource('vendor/embedding', 'language')
    ).resolves.toEqual({ endpoints: null, coldDefault: false });
  });

  it('reports a cold metadata read with the Vercel endpoint lookup', async () => {
    const coldCache = await loadColdGatewayModelsCache();
    await expect(
      coldCache.getCachedVercelModelEndpointsForModelWithSource('vendor/regional', 'evaluation')
    ).resolves.toEqual({ endpoints: null, coldDefault: true });

    await storeVercelModels([
      gatewayModel({
        id: 'vendor/regional',
        type: 'evaluation',
        endpoints: [
          {
            provider_name: 'openai',
            has_no_training: true,
            has_zdr: true,
            inference_regions: [{ geo_region: 'eu' }],
          },
        ],
      }),
    ]);
    startNextCacheWindow();

    await expect(
      coldCache.getCachedVercelModelEndpointsForModelWithSource('vendor/regional', 'evaluation')
    ).resolves.toEqual({
      endpoints: [
        { providerId: 'openai', hasNoTraining: true, hasZdr: true, regions: new Set(['eu']) },
      ],
      coldDefault: false,
    });
  });

  describe('Vercel language model endpoints follow the metadata snapshot', () => {
    const regional = (region: 'eu' | 'us') =>
      gatewayModel({
        id: 'vendor/regional',
        type: 'language',
        endpoints: [
          {
            provider_name: 'openai',
            has_no_training: true,
            has_zdr: true,
            inference_regions: [{ geo_region: region }],
          },
        ],
      });

    it('projects each snapshot once', async () => {
      await storeVercelModels([regional('eu')]);

      const first = await getCachedVercelLanguageModelEndpointsForModel('vendor/regional');
      const second = await getCachedVercelLanguageModelEndpointsForModel('vendor/regional');

      expect(first).toBe(second);
    });

    it('serves a new snapshot as soon as the metadata refreshes, not after a cache window of its own', async () => {
      await storeVercelModels([regional('eu')]);
      await getVercelModelsMetadataFromDatabase();
      // An endpoint lookup half a window later starts no cache of its own that could outlive the metadata.
      clockOffsetMs += CACHE_TTL_MS / 2;
      await expect(
        getCachedVercelLanguageModelEndpointsForModel('vendor/regional')
      ).resolves.toEqual([
        { providerId: 'openai', hasNoTraining: true, hasZdr: true, regions: new Set(['eu']) },
      ]);
      await storeVercelModels([regional('us')]);
      clockOffsetMs += CACHE_TTL_MS / 2 + 1;

      await expect(
        getCachedVercelLanguageModelEndpointsForModel('vendor/regional')
      ).resolves.toEqual([
        { providerId: 'openai', hasNoTraining: true, hasZdr: true, regions: new Set(['us']) },
      ]);
    });

    it('replaces the empty fallback of a failed cold read once the metadata recovers', async () => {
      const coldCache = await loadColdGatewayModelsCache();
      await expect(
        coldCache.getCachedVercelLanguageModelEndpointsForModel('vendor/regional')
      ).resolves.toBeNull();

      await storeVercelModels([regional('eu')]);
      startNextCacheWindow();

      await expect(
        coldCache.getCachedVercelLanguageModelEndpointsForModel('vendor/regional')
      ).resolves.toEqual([
        { providerId: 'openai', hasNoTraining: true, hasZdr: true, regions: new Set(['eu']) },
      ]);
    });
  });

  it('answers every queried id from one catalog snapshot per window', async () => {
    const execute = jest.spyOn(readDb, 'execute');
    await storeVercelModels([
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.5',
        endpoints: [{ provider_name: 'anthropic' }, { provider_name: 'bedrock' }],
      }),
    ]);

    for (let index = 0; index < 200; index += 1) {
      await expect(
        getCachedVercelInferenceProviderIdsForModel(`vendor/unlisted-${index}`)
      ).resolves.toBeNull();
    }
    await expect(
      getCachedVercelInferenceProviderIdsForModel('anthropic/claude-sonnet-4.5')
    ).resolves.toEqual(['anthropic', 'bedrock']);
    expect(execute).toHaveBeenCalledTimes(1);

    await storeVercelModels([
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.5',
        endpoints: [{ provider_name: 'anthropic' }, { provider_name: 'bedrock' }],
      }),
      gatewayModel({
        id: 'anthropic/claude-sonnet-4.6',
        endpoints: [{ provider_name: 'google-vertex' }],
      }),
    ]);
    startNextCacheWindow();

    await expect(
      getCachedVercelInferenceProviderIdsForModel('anthropic/claude-sonnet-4.6')
    ).resolves.toEqual(['google-vertex']);
    await expect(
      getCachedVercelInferenceProviderIdsForModel('vendor/unlisted-0')
    ).resolves.toBeNull();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('recovers pins after a cold config failure without waiting for a catalog refresh', async () => {
    const alias = '~vendor/recover-latest';
    const target = 'vendor/recovered';
    const cold = await loadColdGatewayModelsCache();
    await storeOpenRouterModels([
      { ...textModel(alias), alias_target: { slug: target } },
      textModel(target),
    ]);
    await db
      .insert(ai_gateway_config)
      .values({ latest_alias_targets: { aliases: [{ alias, target }] } });
    jest.spyOn(readDb, 'select').mockImplementationOnce(() => {
      throw new Error('temporary read failure');
    });
    await expect(cold.resolveOpenRouterModelAlias(alias)).resolves.toBe(alias);
    await expect(cold.isValidOpenRouterModelId(alias)).resolves.toBe(true);
    clockOffsetMs += FAILURE_BACKOFF_MS + 1;
    await expect(cold.resolveOpenRouterModelAlias(alias)).resolves.toBe(target);
  });

  it.each(['', ':free', ':tee'])(
    'uses only the stored pin for ~vendor/latest%s when the advertised target is absent',
    async suffix => {
      const alias = `~vendor/latest${suffix}`;
      const target = `vendor/pinned${suffix}`;
      const entry = { ...textModel(alias), alias_target: { slug: 'vendor/unlisted' } };
      await storeOpenRouterModels([entry, textModel(target)]);
      await db
        .insert(ai_gateway_config)
        .values({ latest_alias_targets: { aliases: [{ alias, target }] } });

      await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(target);
      await storeOpenRouterModels([entry]);
      startNextCacheWindow();
      await expect(isValidOpenRouterModelId(alias)).resolves.toBe(true);
      await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(alias);
      expect(
        (await getOpenRouterModelsMetadataFromDatabase())[alias]?.alias_target
      ).toBeUndefined();
    }
  );

  it.each(['', ':free', ':tee', ':future'])(
    'leaves ~vendor/model-latest%s unchanged until sync stores a pin',
    async suffix => {
      const alias = `~vendor/model-latest${suffix}`;
      const target = 'vendor/model';
      await storeOpenRouterModels([
        { ...textModel(alias), alias_target: { slug: target } },
        textModel(target),
        ...(suffix ? [textModel(`${target}${suffix}`)] : []),
      ]);
      await expect(isValidOpenRouterModelId(alias)).resolves.toBe(true);
      await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(alias);
    }
  );

  it('uses only the stored target and stops resolving the alias when the pin is removed', async () => {
    const alias = '~vendor/pinned-latest';
    await storeOpenRouterModels([
      gatewayModel({ id: alias, alias_target: { slug: 'vendor/pinned-new' } }),
      gatewayModel({ id: 'vendor/pinned-old' }),
      gatewayModel({ id: 'vendor/pinned-new' }),
    ]);
    await db.insert(ai_gateway_config).values({
      latest_alias_targets: { aliases: [{ alias, target: 'vendor/pinned-old' }] },
    });
    await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe('vendor/pinned-old');

    await db
      .update(ai_gateway_config)
      .set({ latest_alias_targets: null })
      .where(eq(ai_gateway_config.id, 1));
    startNextCacheWindow();

    await expect(resolveOpenRouterModelAlias(alias)).resolves.toBe(alias);
  });

  it('returns an unresolved OpenRouter alias unchanged', async () => {
    await expect(resolveOpenRouterModelAlias('~vendor/model-latest')).resolves.toBe(
      '~vendor/model-latest'
    );
  });

  it('returns an ordinary model id without consulting the database', async () => {
    const execute = jest.spyOn(readDb, 'execute');

    await expect(resolveOpenRouterModelAlias('vendor/model')).resolves.toBe('vendor/model');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('getVercelLanguageModelIdsFromDatabase cold-failure recovery', () => {
  it('recovers after the 30s failure backoff instead of caching an empty set for 5 minutes', async () => {
    // Leave the metadata row missing so the cold fetch fails inside the isolated module.
    let coldCache: typeof GatewayModelsCache | undefined;
    let coldCachedFetch: typeof CachedFetchModule | undefined;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@kilocode/web-shared/lib/drizzle', () => drizzle);
      // Module boundary test: load fresh cache and its paired cold-default registry together.
      coldCachedFetch = await import('@kilocode/web-shared/lib/cached-fetch');
      coldCache =
        await import('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache');
    });
    if (!coldCache || !coldCachedFetch) throw new Error('isolated modules did not load');

    const emptyIds = await coldCache.getVercelLanguageModelIdsFromDatabase();
    expect(emptyIds.size).toBe(0);
    await expect(
      coldCachedFetch.readCachedWithSource(coldCache.getVercelModelsMetadataFromDatabase)
    ).resolves.toMatchObject({ coldDefault: true });

    // Populate Vercel models and advance past the 30s failure backoff (well short of the 5m TTL).
    await clearStoredMetadata();
    await storeVercelModels([gatewayModel({ id: 'google/gemini-4-neon', type: 'language' })]);
    clockOffsetMs += FAILURE_BACKOFF_MS + 1;

    const recoveredIds = await coldCache.getVercelLanguageModelIdsFromDatabase();
    expect(recoveredIds.has('google/gemini-4-neon')).toBe(true);
    await expect(
      coldCachedFetch.readCachedWithSource(coldCache.getVercelModelsMetadataFromDatabase)
    ).resolves.toMatchObject({ coldDefault: false });
  });
});
