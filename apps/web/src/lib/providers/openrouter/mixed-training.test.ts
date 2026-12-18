import { afterEach, expect, test } from '@jest/globals';
import { modelsByProvider } from '@kilocode/db/schema';
import { OpenRouterSearchResponse } from '@kilocode/db/schema-types';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { buildDataCollectionRequiredModelIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { createUserOpenRouterProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { createUserVercelAiGatewayProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { fetchUpstream } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { renderProviders, stageTrainingRestrictions } from './sync-providers';
import { mixedTrainingModels, type ZdrRoutes } from './endpoint-retention';

jest.mock('./inject-direct-byok-providers', () => ({
  injectDirectByokProviders: async (providers: unknown) => providers,
}));
jest.mock('next/server', () => ({
  ...jest.requireActual<object>('next/server'),
  after: jest.fn(),
}));

afterEach(() => {
  jest.restoreAllMocks();
});

const id = 'mistralai/mistral-5-nano';
const alias = '~mistralai/nano-latest';
const provider = {
  slug: 'mistral',
  name: 'Mistral',
  displayName: 'Mistral',
  dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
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
    data_policy: { training: true, retainsPrompts: true },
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

function render(hasNoTraining: boolean, zdrRoutes: ZdrRoutes | null = routes) {
  const { models } = OpenRouterSearchResponse.parse({ data: { models: [card] } }).data;
  return renderProviders({
    providerModelData: [{ provider, models }],
    openRouterModels: inventory,
    zdrRoutes,
    openRouterCatalogModels: [],
    customLlms: [],
    vercelModelIdOverrides: new Map(),
    vercelModels: {
      'mistral/mistral-5-nano': {
        id: 'mistral/mistral-5-nano',
        name: 'Nano',
        endpoints: [{ provider_name: 'mistral', has_no_training: hasNoTraining, has_zdr: true }],
      },
    },
  });
}

test('the same snapshot lifts the training warning and restricts the exact OpenRouter wire model', async () => {
  const snapshot = await render(true);
  expect(snapshot.openRouterDenyDataCollection?.map(rule => rule.id)).toEqual([id, alias]);
  expect(buildDataCollectionRequiredModelIds(snapshot)).not.toContain(id);
  const listing = snapshot.providers
    .find(p => p.slug === 'mistral')
    ?.models.find(m => m.slug === id);
  expect(listing?.endpoint).toMatchObject({
    provider_display_name: 'Mistral',
    data_policy: { training: false, retainsPrompts: true },
  });
  await db.insert(modelsByProvider).values({ data: snapshot });
  expect(await getModelsByProviderSnapshot()).not.toHaveProperty('openRouterDenyDataCollection');

  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => Response.json({}));
  const openRouter = createUserOpenRouterProvider('test-key');
  const send = async (body: object, gateway: typeof openRouter = openRouter) => {
    const result = await fetchUpstream({
      provider: gateway,
      body,
      method: 'POST',
      path: '/chat/completions',
      durationBudgetMs: 5000,
    });
    expect(result.type).toBe('success');
    const sent = fetch.mock.calls.at(-1)?.[1]?.body;
    return typeof sent === 'string' ? JSON.parse(sent) : sent;
  };
  const preferences = {
    data_collection: 'allow',
    zdr: true,
    only: ['mistral'],
    ignore: ['other'],
    sort: 'price',
  };
  const body = { model: id.toUpperCase(), provider: preferences };
  expect(await send(body)).toEqual({
    ...body,
    provider: { ...preferences, data_collection: 'deny' },
  });
  expect(await send({ model: id })).toEqual({ model: id, provider: { data_collection: 'deny' } });
  expect(await send({ model: alias })).toEqual({
    model: alias,
    provider: { data_collection: 'deny' },
  });
  expect(await send(body, createUserVercelAiGatewayProvider('test-key'))).toEqual(body);
  expect(await send({ model: `${id}:free` })).toEqual({ model: `${id}:free` });
  const form = new FormData();
  form.set('model', id);
  form.set('provider', JSON.stringify(preferences));
  const sent = await send(form);
  expect(JSON.parse(sent.get('provider'))).toEqual({ ...preferences, data_collection: 'deny' });

  // If the last successful snapshot did not restrict a model, a failed refresh cannot
  // safely assume that the catalog still permits training on it.
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  jest.spyOn(readDb, 'select').mockImplementationOnce(() => {
    throw new Error('unavailable');
  });
  expect(await send({ model: 'other/model' })).toEqual({
    model: 'other/model',
    provider: { data_collection: 'deny' },
  });
});

test('a training Vercel endpoint still requires disclosure, without relaxing OpenRouter routing', async () => {
  const snapshot = await render(false);
  expect(snapshot.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  expect(buildDataCollectionRequiredModelIds(snapshot)).toContain(id);
});

test('enforcement leads the catalog on addition and outlasts it on removal', async () => {
  const mixed = await render(true);
  const unknown = await render(true, null);
  const first = structuredClone(mixed);
  stageTrainingRestrictions(first, null, 0);
  expect(buildDataCollectionRequiredModelIds(first)).toContain(id);
  expect(first.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  const next = structuredClone(mixed);
  stageTrainingRestrictions(next, first, 60_000);
  expect(buildDataCollectionRequiredModelIds(next)).not.toContain(id);
  const removed = structuredClone(unknown);
  stageTrainingRestrictions(removed, next, 120_000);
  expect(buildDataCollectionRequiredModelIds(removed)).toContain(id);
  expect(removed.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  const stillCached = structuredClone(unknown);
  stageTrainingRestrictions(stillCached, removed, 420_000);
  expect(stillCached.openRouterDenyDataCollection?.map(rule => rule.id)).toContain(id);
  stageTrainingRestrictions(unknown, stillCached, 780_000);
  expect(unknown.openRouterDenyDataCollection).toEqual([]);
});

test('a non-training Vercel endpoint cannot substitute for missing OpenRouter evidence', async () => {
  const snapshot = await render(true, null);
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
    expect(mixedTrainingModels(provider, [card], inventory, mismatch)).toEqual(new Set());
  }
  const safe = {
    ...card,
    endpoint: {
      ...card.endpoint,
      provider_slug: 'mistral/zdr',
      data_policy: { training: false, retainsPrompts: true },
    },
  };
  expect(mixedTrainingModels(provider, [safe], inventory, routes)).toEqual(new Set());
  expect(mixedTrainingModels(provider, [safe, card], inventory, null)).toEqual(new Set([id]));
});
