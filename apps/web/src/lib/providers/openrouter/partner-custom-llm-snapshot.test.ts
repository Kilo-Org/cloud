// @jest-needs-db
import { expect, test } from '@jest/globals';
import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import type { CustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type {
  OpenRouterModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  partnerCustomLlmDefinition,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { renderProviders } from './sync-providers';

jest.mock('./inject-direct-byok-providers', () => ({
  injectDirectByokProviders: async (providers: unknown) => providers,
}));

const id = 'mistralai/mistral-5-nano';
const alias = '~mistralai/nano-latest';

function provider(slug: string): OpenRouterProvider {
  return {
    slug,
    name: slug,
    displayName: slug,
    dataPolicy: { noTraining: true, zdr: true, canPublish: false },
  };
}

const endpoint = {
  provider_display_name: 'Mistral',
  variant: 'standard',
  is_free: false,
  pricing: { prompt: '0.00001', completion: '0.00002' },
  data_policy: { noTraining: true, zdr: true },
};

const card: OpenRouterModel = {
  slug: id,
  name: 'Nano',
  author: 'mistralai',
  group: '',
  description: 'Catalog description',
  updated_at: null,
  context_length: 1000,
  input_modalities: ['text'],
  output_modalities: ['text'],
  endpoint,
};
const otherCard = { ...card, slug: 'other/model', name: 'Other' };

function partner(slug: string, overrides?: Partial<CustomLlmDefinition>, publicId = id): CustomLlm {
  return {
    public_id: publicId,
    encrypted_api_key: null,
    definition: partnerCustomLlmDefinition(slug, overrides),
  };
}

async function render(customLlms: CustomLlm[]) {
  const snapshot = await renderProviders({
    providerModelData: [
      { provider: provider('mistral'), models: [card] },
      { provider: provider('deepinfra'), models: [otherCard] },
      { provider: provider('idle'), models: [] },
      {
        provider: provider('free-only'),
        models: [{ ...card, endpoint: { ...endpoint, variant: 'free', is_free: true } }],
      },
      {
        provider: {
          ...provider('trains'),
          dataPolicy: { noTraining: false, zdr: false, canPublish: false },
        },
        models: [otherCard],
      },
    ],
    openRouterModels: {
      [id]: { id, name: 'Nano', endpoints: [{ tag: 'mistral' }] },
      [alias]: { id: alias, name: 'Latest', endpoints: [], alias_target: { slug: id } },
    },
    zdrRoutes: null,
    openRouterCatalogModels: [
      {
        id: alias,
        name: 'Nano Latest',
        created: 0,
        description: '',
        context_length: 1000,
        architecture: {
          input_modalities: ['text'],
          output_modalities: ['text'],
          tokenizer: 'Other',
        },
        top_provider: { is_moderated: false },
        pricing: { prompt: '0.00001', completion: '0.00002' },
      },
    ],
    vercelModels: {},
    vercelModelIdOverrides: new Map(),
    customLlms,
  });
  return new Map(snapshot.providers.map(entry => [entry.slug, entry]));
}

const slugsOf = (entry: { models: OpenRouterModel[] } | undefined) =>
  entry?.models.map(model => model.slug).sort();

test('lists the catalog model and its alias under an existing provider with the partner terms', async () => {
  const providers = await render([partner('deepinfra', { may_train_on_prompts: false })]);

  expect(slugsOf(providers.get('deepinfra'))).toEqual([id, 'other/model', alias].sort());
  expect(providers.get('deepinfra')?.models.find(model => model.slug === id)).toMatchObject({
    name: 'Nano',
    description: 'Catalog description',
    endpoint: {
      provider_display_name: 'DeepInfra',
      variant: 'standard',
      is_free: false,
      pricing: { prompt: '0.000001000000', completion: '0.000002000000' },
      data_policy: { noTraining: true, zdr: false },
    },
  });
});

test.each([
  ['https://openrouter.ai/api/v1', true],
  ['https://eu.openrouter.ai/api/v1', true],
  ['https://notopenrouter.ai/v1', undefined],
  ['https://upstream.example.com/v1', undefined],
])(
  'marks a partner and a public custom LLM at %s as requiring OpenRouter: %s',
  async (base_url, required) => {
    const providers = await render([
      partner('acme-ai', { base_url }),
      {
        public_id: 'acme/public',
        encrypted_api_key: null,
        definition: publicCustomLlmDefinition(['acme-ai'], { base_url }),
      },
    ]);
    const flags = providers
      .get('acme-ai')
      ?.models.map(model => [model.slug, model.endpoint?.openrouter_required]);
    expect(new Map(flags as [string, boolean | undefined][])).toEqual(
      new Map([
        [id, required],
        [alias, required],
        ['acme/public', required],
      ])
    );
  }
);

test('keeps the training policy of each model under a provider that trains by default', async () => {
  const providers = await render([partner('trains', { may_train_on_prompts: false })]);
  const noTraining = new Map(
    providers
      .get('trains')
      ?.models.map(model => [model.slug, model.endpoint?.data_policy?.noTraining])
  );
  expect(noTraining).toEqual(
    new Map([
      [id, true],
      [alias, true],
      ['other/model', true],
    ])
  );
});

test('synthesizes an unknown provider and keeps the policy of each of its models', async () => {
  const providers = await render([
    partner('acme-ai', { may_train_on_prompts: false }),
    {
      public_id: 'acme/public',
      encrypted_api_key: null,
      definition: publicCustomLlmDefinition(['acme-ai']),
    },
  ]);

  const acme = providers.get('acme-ai');
  expect(acme).toMatchObject({
    name: 'Acme Ai',
    dataPolicy: { noTraining: false, zdr: false, canPublish: false },
    headquarters: 'Unknown',
  });
  expect(slugsOf(acme)).toEqual([id, 'acme/public', alias].sort());
  const noTraining = (slug: string) =>
    acme?.models.find(model => model.slug === slug)?.endpoint?.data_policy?.noTraining;
  expect(noTraining(id)).toBe(true);
  expect(noTraining('acme/public')).toBe(false);
});

test('uses an existing provider that serves no other model', async () => {
  const providers = await render([partner('idle')]);
  expect(providers.get('idle')).toMatchObject({ name: 'idle' });
  expect(slugsOf(providers.get('idle'))).toEqual([id, alias].sort());
});

test('changes a model the provider already lists only to lift its OpenRouter requirement', async () => {
  const listed = (providers: Awaited<ReturnType<typeof render>>) =>
    providers.get('mistral')?.models.find(model => model.slug === id);
  const original = listed(await render([]));
  expect(original?.endpoint?.openrouter_required).toBe(true);

  const { openrouter_required: _, ...lifted } = original?.endpoint ?? {};
  expect(listed(await render([partner('mistral')]))).toEqual({ ...original, endpoint: lifted });
  expect(
    listed(await render([partner('mistral', { base_url: 'https://openrouter.ai/api/v1' })]))
  ).toEqual(original);
});

test('lists the alias under a provider that only lists the free variant of the model', async () => {
  const providers = await render([partner('free-only', { may_train_on_prompts: false })]);
  expect(slugsOf(providers.get('free-only'))).toEqual([id, alias].sort());
});

test('leaves out a partner of a model no provider lists', async () => {
  const providers = await render([partner('acme-ai', undefined, 'gone/model')]);
  expect(providers.has('acme-ai')).toBe(false);
});
