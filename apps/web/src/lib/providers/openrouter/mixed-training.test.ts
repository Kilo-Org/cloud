import { afterEach, expect, test } from '@jest/globals';
import { modelsByProvider } from '@kilocode/db/schema';
import { OpenRouterProvidersResponse, OpenRouterSearchResponse } from '@kilocode/db/schema-types';
import { toStoredModelsByProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  buildDataCollectionRequiredModelIds,
  getModelNonTrainingProviderSlugsIndex,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { createUserOpenRouterProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { createUserVercelAiGatewayProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { applyProviderSpecificLogic } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { buildDirectProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/build-direct-provider';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { withOpenRouterTrainingPolicy } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy';
import * as unavailableModels from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { renderProviders, stageTrainingRestrictions } from './sync-providers';
import { openRouterModelPolicy, type ZdrRoutes } from './endpoint-retention';

jest.mock('./inject-direct-byok-providers', () => ({
  injectDirectByokProviders: async (providers: unknown) => providers,
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => {
  const actual = jest.requireActual<typeof unavailableModels>(
    '@kilocode/web-shared/lib/ai-gateway/unavailable-models'
  );
  return { ...actual, getUnavailableModelIds: jest.fn(actual.getUnavailableModelIds) };
});

afterEach(() => {
  jest.restoreAllMocks();
});

const id = 'mistralai/mistral-5-nano';
const alias = '~mistralai/nano-latest';
const provider = {
  slug: 'mistral',
  name: 'Mistral',
  displayName: 'Mistral',
  dataPolicy: { noTraining: true, zdr: true, canPublish: false },
};
const card = {
  slug: id,
  name: 'Nano',
  author: 'mistralai',
  group: '',
  description: '',
  updated_at: null,
  context_length: 1000,
  input_modalities: ['text'],
  output_modalities: ['text'],
  endpoint: {
    provider_display_name: 'Mistral Contributor',
    provider_slug: 'mistral/contributor',
    variant: 'standard',
    is_free: false,
    pricing: { prompt: '1', completion: '2' },
    data_policy: { noTraining: false, zdr: false },
  },
};
const inventory = {
  [alias]: { id: alias, name: 'Latest', endpoints: [], alias_target: { slug: id } },
  [id]: {
    id,
    name: 'Nano',
    endpoints: [{ tag: 'mistral/contributor' }, { tag: 'mistral/zdr' }, { tag: 'other' }],
  },
};
const routes: ZdrRoutes = new Map([[id, new Map([['mistral/zdr', 'zdr']])]]);

/** `card` as OpenRouter sends it, so the sync tests also cover parsing. */
const upstreamCard = {
  ...card,
  endpoint: { ...card.endpoint, data_policy: { training: true, retainsPrompts: true } },
};

function render({
  hasNoTraining = true,
  zdrRoutes = routes,
  trainingDefault = false,
  hasZdr = true,
}: {
  hasNoTraining?: boolean;
  zdrRoutes?: ZdrRoutes | null;
  trainingDefault?: boolean;
  hasZdr?: boolean;
} = {}) {
  const { models } = OpenRouterSearchResponse.parse({ data: { models: [upstreamCard] } }).data;
  return renderProviders({
    providerModelData: [
      {
        provider: {
          ...provider,
          dataPolicy: { ...provider.dataPolicy, noTraining: !trainingDefault },
        },
        models,
      },
    ],
    openRouterModels: inventory,
    zdrRoutes,
    openRouterCatalogModels: [],
    customLlms: [],
    vercelModelIdOverrides: new Map(),
    vercelModels: {
      'mistral/mistral-5-nano': {
        id: 'mistral/mistral-5-nano',
        name: 'Nano',
        endpoints: [{ provider_name: 'mistral', has_no_training: hasNoTraining, has_zdr: hasZdr }],
      },
    },
  });
}

function mistralEndpoint(snapshot: Awaited<ReturnType<typeof render>>) {
  return snapshot.providers.find(p => p.slug === 'mistral')?.models.find(m => m.slug === id)
    ?.endpoint;
}

test('an unavailable free card neither appears alone nor replaces its standard sibling', async () => {
  jest
    .mocked(unavailableModels.getUnavailableModelIds)
    .mockResolvedValueOnce(new Set([`${id}:free`]));
  const free = {
    ...card,
    name: 'Nano (free)',
    endpoint: { ...card.endpoint, variant: 'free', is_free: true },
  };
  const snapshot = await renderProviders({
    providerModelData: [
      { provider, models: [card, free] },
      { provider: { ...provider, slug: 'free-only' }, models: [free] },
    ],
    openRouterModels: inventory,
    zdrRoutes: routes,
    openRouterCatalogModels: [],
    customLlms: [],
    vercelModelIdOverrides: new Map(),
    vercelModels: {},
  });

  expect(snapshot.providers.map(p => p.slug)).toEqual(['mistral']);
  expect(mistralEndpoint(snapshot)).toMatchObject({
    variant: 'standard',
    data_policy: { noTraining: true, zdr: true },
  });
});

test('the snapshot excludes Contributor from both warnings and restricts only managed OpenRouter requests', async () => {
  const snapshot = await render();
  expect(snapshot.openRouterDenyDataCollection?.map(rule => rule.id)).toEqual([id, alias]);
  expect(buildDataCollectionRequiredModelIds(snapshot)).not.toContain(id);
  expect(mistralEndpoint(snapshot)?.provider_display_name).toBe('Mistral');
  expect(mistralEndpoint(snapshot)?.data_policy).toEqual({
    noTraining: true,
    zdr: true,
  });
  await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(snapshot) });
  const catalog = await getModelsByProviderSnapshot();
  expect(catalog).not.toHaveProperty('openRouterDenyDataCollection');
  // The public catalog and other deployed versions read the stored names.
  expect(catalog?.providers.find(p => p.slug === 'mistral')).toMatchObject({
    dataPolicy: { training: false, retainsPrompts: false },
    models: [alias, id].map(slug => ({
      slug,
      endpoint: { data_policy: { training: false, retainsPrompts: false } },
    })),
  });
  expect((await getModelNonTrainingProviderSlugsIndex()).get(id)).toEqual(new Set(['mistral']));

  // All cache entries expire before real time resumes, including the simulated failed refresh.
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 180_000);
  const openRouter = createUserOpenRouterProvider('test-key');
  const prepare = async (
    model: string,
    preferences?: OpenRouterProviderConfig,
    gateway = openRouter
  ) => {
    const body = { model, messages: [], provider: preferences };
    const rejection = await applyProviderSpecificLogic({
      provider: gateway,
      requestedModel: model,
      requestToMutate: { kind: 'chat_completions', body },
      extraHeaders: {},
      userByok:
        gateway.type === 'custom'
          ? null
          : [
              {
                providerId: gateway.type === 'vercel' ? 'vercel-ai-gateway' : 'openrouter',
                decryptedAPIKey: 'test-key',
              },
            ],
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'test',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    expect(rejection).toBeUndefined();
    return body;
  };
  const preferences: OpenRouterProviderConfig = {
    data_collection: 'allow',
    zdr: true,
    only: ['mistral'],
    ignore: ['other'],
    sort: 'price',
  };
  expect((await prepare(id.toUpperCase(), preferences)).provider).toEqual({
    ...preferences,
    data_collection: 'deny',
  });
  expect((await prepare(id)).provider).toEqual({ data_collection: 'deny' });
  expect((await prepare(alias)).provider).toEqual({ data_collection: 'deny' });
  expect((await prepare(`${id}:free`)).provider).toBeUndefined();
  // Check the original restricted ID too: Vercel maps the upstream ID to a different namespace.
  expect(await withOpenRouterTrainingPolicy('vercel', id, preferences)).toEqual(preferences);
  const vercel = await prepare(id, undefined, createUserVercelAiGatewayProvider('test-key'));
  expect(vercel).not.toHaveProperty('providerOptions.gateway.disallowPromptTraining', true);
  expect(vercel.provider).toBeUndefined();
  const custom = buildDirectProvider(
    'custom',
    ['chat_completions'],
    {
      base_url: openRouter.apiUrl,
      internal_id: id,
      extra_body: { provider: { data_collection: 'allow' } },
    },
    { type: 'api_key', apiKey: 'test-key', apiKeyHeader: null }
  );
  expect(await prepare('custom/example', undefined, custom)).toMatchObject({
    model: id,
    provider: { data_collection: 'allow' },
  });

  // A single transient failure must not restrict unrelated requests.
  clock.mockReturnValue(Date.now() + 60_000);
  const unavailable = () => {
    throw new Error('unavailable');
  };
  const select = jest.spyOn(readDb, 'select').mockImplementationOnce(unavailable);
  expect((await prepare('other/model')).provider).toBeUndefined();

  // A stale snapshot cannot safely allow collection on paid models. Free variants never
  // qualify for a relaxed warning, so their caller's preferences still apply.
  clock.mockReturnValue(Date.now() + 60_000);
  select.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
  expect((await prepare('other/model')).provider).toEqual({ data_collection: 'deny' });
  expect((await prepare('other/model:free')).provider).toBeUndefined();
  expect((await prepare('openrouter/free')).provider).toBeUndefined();
  expect((await prepare('stealth/model-alpha')).provider).toBeUndefined();
  expect((await prepare('other/model:free', { data_collection: 'deny' })).provider).toEqual({
    data_collection: 'deny',
  });
});

test('verified mixed endpoints override a training provider default', async () => {
  expect(
    buildDataCollectionRequiredModelIds(await render({ trainingDefault: true }))
  ).not.toContain(id);
});

test('a training Vercel endpoint still requires disclosure, without relaxing OpenRouter routing', async () => {
  const snapshot = await render({ hasNoTraining: false });
  expect(snapshot.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  expect(buildDataCollectionRequiredModelIds(snapshot)).toContain(id);
});

test('Vercel can still require a retention warning when OpenRouter only allows ZDR', async () => {
  const snapshot = await render({ hasZdr: false });
  expect(mistralEndpoint(snapshot)?.data_policy).toEqual({ noTraining: true, zdr: false });
});

test('enforcement leads the catalog on addition and outlasts it on removal', async () => {
  const mixed = await render();
  const unknown = await render({ zdrRoutes: null });
  const first = structuredClone(mixed);
  stageTrainingRestrictions(first, null, 0);
  expect(mistralEndpoint(first)?.data_policy?.zdr).toBe(false);
  expect(buildDataCollectionRequiredModelIds(first)).toContain(id);
  expect(first.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  const next = structuredClone(mixed);
  stageTrainingRestrictions(next, first, 60_000);
  expect(mistralEndpoint(next)?.data_policy?.zdr).toBe(true);
  expect(buildDataCollectionRequiredModelIds(next)).not.toContain(id);
  const removed = structuredClone(unknown);
  stageTrainingRestrictions(removed, next, 120_000);
  expect(mistralEndpoint(removed)?.data_policy?.zdr).toBe(false);
  expect(buildDataCollectionRequiredModelIds(removed)).toContain(id);
  expect(removed.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  const stillCached = structuredClone(unknown);
  stageTrainingRestrictions(stillCached, removed, 420_000);
  expect(stillCached.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  stageTrainingRestrictions(unknown, stillCached, 780_000);
  expect(unknown.openRouterDenyDataCollection).toEqual([]);
});

test('first sync keeps independent non-training providers available to restricted teams', async () => {
  const first = await render();
  const mixed = first.providers.find(p => p.slug === 'mistral');
  if (!mixed) throw new Error('missing mixed provider');
  const independent = { ...structuredClone(mixed), slug: 'other', name: 'Other' };
  first.providers.push(independent);
  stageTrainingRestrictions(first, null, Date.now());
  expect(mixed.models.find(m => m.slug === id)?.endpoint?.data_policy?.noTraining).toBe(false);
  expect(independent.models.find(m => m.slug === id)?.endpoint?.data_policy?.noTraining).toBe(true);
  expect(buildDataCollectionRequiredModelIds(first)).not.toContain(id);
});

test('a non-training Vercel endpoint cannot substitute for missing OpenRouter evidence', async () => {
  const snapshot = await render({ zdrRoutes: null });
  expect(snapshot.openRouterDenyDataCollection).toEqual([]);
  expect(buildDataCollectionRequiredModelIds(snapshot)).toContain(id);
});

test('requires two distinct live routes on the same variant and provider', () => {
  for (const [modelId, tag] of [
    [id, 'other'],
    [id, 'mistral/contributor'],
    [id, 'mistral/missing'],
    [`${id}:free`, 'mistral/zdr'],
  ]) {
    const mismatch: ZdrRoutes = new Map([[modelId, new Map([[tag, 'zdr']])]]);
    expect(openRouterModelPolicy(id, [card], provider, inventory, mismatch).restricted).toBe(false);
  }
});

test.each(['first', 'last'])(
  'assumes an offering trains when cards for the same route disagree, training card %s',
  async position => {
    const training = { ...card, endpoint: { ...card.endpoint, provider_slug: 'mistral/zdr' } };
    const safe = {
      ...training,
      endpoint: { ...training.endpoint, data_policy: { noTraining: true, zdr: true } },
    };
    const snapshot = await renderProviders({
      providerModelData: [
        { provider, models: position === 'first' ? [training, safe] : [safe, training] },
      ],
      openRouterModels: { [id]: { ...inventory[id], endpoints: [{ tag: 'mistral/zdr' }] } },
      zdrRoutes: routes,
      openRouterCatalogModels: [],
      customLlms: [],
      vercelModelIdOverrides: new Map(),
      vercelModels: {},
    });
    expect(mistralEndpoint(snapshot)?.data_policy).toEqual({ noTraining: false, zdr: false });
  }
);

test('only known training tags are excluded from the remaining routes’ retention', () => {
  const safety: ZdrRoutes = new Map([[id, new Map([['mistral/zdr', 'safety']])]]);
  expect(openRouterModelPolicy(id, [card], provider, inventory, safety)).toEqual({
    restricted: true,
    retention: { zdr: true, safetyRetention: true },
  });
  const extra = {
    [id]: { ...inventory[id], endpoints: [...inventory[id].endpoints, { tag: 'mistral/other' }] },
  };
  expect(openRouterModelPolicy(id, [card], provider, extra, safety)).toEqual({
    restricted: true,
    retention: { zdr: false },
  });
});

test('an explicit non-training card can still retain prompts even when Contributor is listed last', () => {
  const safe = {
    ...card,
    endpoint: {
      ...card.endpoint,
      provider_slug: 'mistral/zdr',
      data_policy: { noTraining: true, zdr: false },
    },
  };
  expect(openRouterModelPolicy(id, [safe], provider, inventory, routes).restricted).toBe(false);
  expect(openRouterModelPolicy(id, [safe, card], provider, inventory, null).restricted).toBe(true);
  expect(openRouterModelPolicy(id, [safe, card], provider, inventory, routes)).toEqual({
    restricted: true,
    retention: { zdr: false },
  });
});

test('a provisional provider guarantees nothing and is ignored by requests that deny training or retention', async () => {
  const parsed = OpenRouterProvidersResponse.parse([
    {
      ...provider,
      dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
      isProvisional: true,
    },
  ]);
  const [provisional] = Array.isArray(parsed) ? parsed : parsed.data;
  const safeCard = {
    ...card,
    endpoint: {
      ...card.endpoint,
      provider_slug: 'mistral/zdr',
      data_policy: { noTraining: true, zdr: true },
    },
  };
  const snapshot = await renderProviders({
    providerModelData: [{ provider: provisional, models: [safeCard, card] }],
    openRouterModels: inventory,
    zdrRoutes: routes,
    openRouterCatalogModels: [],
    customLlms: [],
    vercelModelIdOverrides: new Map(),
    vercelModels: {
      'mistral/mistral-5-nano': {
        id: 'mistral/mistral-5-nano',
        name: 'Nano',
        endpoints: [{ provider_name: 'mistral', has_no_training: true, has_zdr: true }],
      },
    },
  });

  expect(snapshot.providers[0].dataPolicy).toMatchObject({ noTraining: false, zdr: false });
  expect(mistralEndpoint(snapshot)?.data_policy).toEqual({ noTraining: false, zdr: false });
  expect(snapshot.openRouterDenyDataCollection).toEqual([]);
  expect(snapshot.openRouterProvisionalProviders).toEqual(['mistral']);
  expect(buildDataCollectionRequiredModelIds(snapshot)).toContain(id);

  await db.insert(modelsByProvider).values({
    data: toStoredModelsByProvider({
      ...snapshot,
      openRouterDenyDataCollection: [{ id: 'mixed/model', mixedProviders: [], since: 0 }],
    }),
  });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
  const apply = (
    preferences?: OpenRouterProviderConfig,
    callerPreferences?: OpenRouterProviderConfig,
    model = 'other/model'
  ) => withOpenRouterTrainingPolicy('openrouter', model, preferences, callerPreferences);

  expect(await apply({ data_collection: 'deny', ignore: ['other', 'mistral'] })).toEqual({
    data_collection: 'deny',
    ignore: ['other', 'mistral'],
  });
  expect(await apply({ zdr: true })).toEqual({ zdr: true, ignore: ['mistral'] });
  expect(await apply(undefined, { data_collection: 'deny', ignore: ['other'] })).toEqual({
    ignore: ['other', 'mistral'],
  });
  expect(await apply({ data_collection: 'allow' })).toEqual({ data_collection: 'allow' });
  expect(await apply()).toBeUndefined();
  expect(await apply(undefined, undefined, 'mixed/model')).toEqual({ data_collection: 'deny' });
  expect(await withOpenRouterTrainingPolicy('vercel', id, { data_collection: 'deny' })).toEqual({
    data_collection: 'deny',
  });
  expect(await getModelsByProviderSnapshot()).not.toHaveProperty('openRouterProvisionalProviders');

  clock.mockReturnValue(Date.now() + 60_000);
  jest.spyOn(readDb, 'select').mockImplementation(() => {
    throw new Error('unavailable');
  });
  expect(await apply({ data_collection: 'deny' })).toEqual({
    data_collection: 'deny',
    ignore: ['mistral'],
  });
});

test.each([true, false])(
  'a model only Vercel serves through a provisional provider keeps the Vercel policy (guaranteed: %s)',
  async guaranteed => {
    const other = { ...provider, slug: 'other', name: 'Other', displayName: 'Other' };
    const snapshot = await renderProviders({
      providerModelData: [
        { provider: other, models: [card] },
        {
          provider: { ...provider, isProvisional: true },
          models: [{ ...card, slug: 'mistralai/listed', name: 'Listed' }],
        },
      ],
      openRouterModels: {},
      zdrRoutes: new Map(),
      openRouterCatalogModels: [],
      customLlms: [],
      vercelModelIdOverrides: new Map(),
      vercelModels: Object.fromEntries(
        ['mistral/mistral-5-nano', 'mistral/listed'].map(vercelId => [
          vercelId,
          {
            id: vercelId,
            name: vercelId,
            endpoints: [
              { provider_name: 'mistral', has_no_training: guaranteed, has_zdr: guaranteed },
            ],
          },
        ])
      ),
    });

    expect(mistralEndpoint(snapshot)?.data_policy).toEqual({
      noTraining: guaranteed,
      zdr: guaranteed,
    });
    const listed = snapshot.providers
      .find(p => p.slug === 'mistral')
      ?.models.find(m => m.slug === 'mistralai/listed');
    expect(listed?.endpoint?.data_policy).toEqual({ noTraining: false, zdr: false });
    const required = buildDataCollectionRequiredModelIds(snapshot);
    expect(required.has(id)).toBe(!guaranteed);
    expect(required).toContain('mistralai/listed');
  }
);
