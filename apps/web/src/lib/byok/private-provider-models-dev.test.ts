import { describe, expect, test } from '@jest/globals';
import { ByokPrivateProviderDefinitionSchema } from '@kilocode/db/schema-types';
import { calculateTieredCost_mUsd } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
import { createByokPrivateProviderDirectProvider } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/direct-provider';
import { getByokPrivateModelRoute } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import {
  ByokPrivateProviderModelsDevProposalSchema,
  type ImportedByokPrivateModel,
} from '@/lib/byok/types';
import {
  applyModelsDevProposal,
  buildPrivateProviderDefinition,
  toPrivateProviderForm,
} from './private-provider-form';
import {
  listModelsDevProvidersForPrivateProvider,
  proposeByokPrivateProviderFromModelsDev,
} from './private-provider-models-dev';
import { applyModelsDevPlaceholders } from './private-provider-models-dev-placeholders';

const mantle = (path: string) => ({
  npm: '@ai-sdk/amazon-bedrock/mantle',
  api: `https://bedrock-mantle.\${AWS_REGION}.api.aws${path}`,
});

const text = { input: ['text', 'image'], output: ['text'] };

const CATALOG = {
  // Only its canonical ids matter: they say which Kilo catalog ids models.dev models map to.
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    npm: '@openrouter/ai-sdk-provider',
    api: 'https://openrouter.ai/api/v1/',
    models: {
      'anthropic/claude-sonnet-5': {
        id: 'anthropic/claude-sonnet-5',
        name: 'Claude Sonnet 5',
        canonical_model_id: 'anthropic/claude-sonnet-5',
        limit: { context: 1_000_000, output: 64_000 },
      },
      'openai/gpt-6': {
        id: 'openai/gpt-6',
        canonical_model_id: 'openai/gpt-6',
      },
    },
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    npm: '@ai-sdk/anthropic',
    models: {
      'claude-sonnet-5': {
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        reasoning: true,
        canonical_model_id: 'anthropic/claude-sonnet-5',
        limit: { context: 1_000_000, output: 64_000 },
        modalities: text,
      },
      'claude-old': {
        id: 'claude-old',
        name: 'Claude Old',
        status: 'deprecated',
      },
      'claude-no-tools': { id: 'claude-no-tools', tool_call: false },
    },
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    npm: '@ai-sdk/openai',
    models: {
      'gpt-6': {
        id: 'gpt-6',
        name: 'GPT-6',
        canonical_model_id: 'openai/gpt-6',
        limit: { context: 400_000, output: 128_000 },
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] }],
        modalities: text,
      },
      'gpt-6-mini': {
        id: 'gpt-6-mini',
        name: 'GPT-6 mini',
        limit: { context: 100_000 },
        // Without the reasoning flag, the options cannot be stored.
        reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
      },
      'gpt-6-nano': { id: 'gpt-6-nano', limit: { context: 0, output: 0 } },
      'gpt-6.mini': { id: 'GPT-6.mini', name: 'Collides' },
    },
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral',
    npm: '@ai-sdk/mistral',
    models: {
      'mistral-large': { id: 'mistral-large', name: 'Mistral Large' },
    },
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://api.deepseek.com/',
    models: { 'deepseek-v5': { id: 'deepseek-v5', reasoning: true } },
  },
  vercel: {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    npm: '@ai-sdk/gateway',
    models: {
      'anthropic/claude-sonnet-5': {
        id: 'anthropic/claude-sonnet-5',
        provider: { npm: '@ai-sdk/anthropic', api: 'https://ai-gateway.vercel.sh' },
      },
      'openai/gpt-6': {
        id: 'openai/gpt-6',
        provider: { npm: '@ai-sdk/openai', api: 'https://ai-gateway.vercel.sh/v1' },
      },
      'xai/grok-5': { id: 'xai/grok-5' },
      'google/native': {
        id: 'google/native',
        provider: { api: 'https://ai-gateway.vercel.sh/v4/ai' },
      },
    },
  },
  'amazon-bedrock': {
    id: 'amazon-bedrock',
    name: 'Amazon Bedrock',
    npm: '@ai-sdk/amazon-bedrock',
    models: {
      'zai.glm-5': { id: 'zai.glm-5', name: 'GLM-5', reasoning: true, provider: mantle('/v1') },
      'qwen.qwen3-32b-v1:0': { id: 'qwen.qwen3-32b-v1:0', name: 'Qwen3 32B' },
      'deepseek.v4': { id: 'deepseek.v4', name: 'DeepSeek V4' },
      'global.anthropic.claude-sonnet-5': {
        id: 'global.anthropic.claude-sonnet-5',
        name: 'Claude Sonnet 5 (Global)',
        canonical_model_id: 'anthropic/claude-sonnet-5',
      },
      'openai.gpt-6': { id: 'openai.gpt-6', name: 'GPT-6', provider: mantle('/openai/v1') },
      'amazon.nova-pro-v1:0': { id: 'amazon.nova-pro-v1:0' },
    },
  },
  'google-vertex': {
    id: 'google-vertex',
    name: 'Vertex',
    npm: '@ai-sdk/google-vertex',
    models: {
      'gemini-3-pro': { id: 'gemini-3-pro', name: 'Gemini 3 Pro', reasoning: true },
      'zai-org/glm-5-maas': {
        id: 'zai-org/glm-5-maas',
        name: 'GLM-5',
        provider: {
          npm: '@ai-sdk/openai-compatible',
          api: 'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/endpoints/openapi',
        },
      },
      'claude-sonnet-5': {
        id: 'claude-sonnet-5',
        provider: { npm: '@ai-sdk/google-vertex/anthropic' },
      },
      'claude-sonnet-4-5@20250929': {
        id: 'claude-sonnet-4-5@20250929',
        name: 'Claude Sonnet 4.5',
        provider: { npm: '@ai-sdk/google-vertex/anthropic' },
      },
      'claude-bad/id': {
        id: 'claude-bad/id',
        provider: { npm: '@ai-sdk/google-vertex/anthropic' },
      },
      'mistral-large': {
        id: 'mistral-large',
        provider: {
          npm: '@ai-sdk/mistral',
          api: 'https://${GOOGLE_VERTEX_LOCATION}-aiplatform.googleapis.com/v1/publishers/mistralai/models',
        },
      },
      'mistral-bad/id': {
        id: 'mistral-bad/id',
        provider: { npm: '@ai-sdk/mistral' },
      },
    },
  },
  'google-vertex-anthropic': {
    id: 'google-vertex-anthropic',
    name: 'Vertex Anthropic',
    npm: '@ai-sdk/google-vertex/anthropic',
    models: {
      'claude-sonnet-4-5@20250929': {
        id: 'claude-sonnet-4-5@20250929',
        name: 'Claude Sonnet 4.5',
        reasoning: true,
        limit: { context: 200_000, output: 64_000 },
      },
      'claude-opus-4-1@20250805': { id: 'claude-opus-4-1@20250805' },
      'claude-old@20240101': { id: 'claude-old@20240101', status: 'deprecated' },
      'Claude Bad': { id: 'Claude Bad' },
    },
  },
  gemini: {
    id: 'google',
    name: 'Google',
    npm: '@ai-sdk/google',
    models: { 'gemini-3-flash': { id: 'gemini-3-flash' } },
  },
  empty: { id: 'empty', name: 'Empty', npm: '@ai-sdk/openai', models: {} },
};

const servable =
  (...ids: string[]) =>
  async (id: string) =>
    ids.includes(id);
const noCatalogIds = { isServableCatalogModelId: servable() };
const allCatalogIds = {
  isServableCatalogModelId: servable('anthropic/claude-sonnet-5', 'openai/gpt-6'),
};

async function propose(providerId: string, options = noCatalogIds) {
  const proposal = await proposeByokPrivateProviderFromModelsDev(CATALOG, providerId, options);
  if (!proposal) throw new Error(`no proposal for ${providerId}`);
  return proposal;
}

function modelById(models: ImportedByokPrivateModel[], id: string) {
  const model = models.find(model => model.id === id);
  if (!model) throw new Error(`no model ${id} in ${models.map(model => model.id).join(', ')}`);
  return model;
}

/**
 * What saving the proposal as a private provider needs: placeholders, the Bedrock region and the
 * Google Cloud project filled in, the suggested credentials type, and the settings a proposal does
 * not state. The import-only `guessed` lists are dropped.
 */
function toValidDefinition(
  proposal: Awaited<ReturnType<typeof propose>>,
  values: Record<string, string> = {}
) {
  const definition = applyModelsDevPlaceholders(proposal, values);
  return ByokPrivateProviderDefinitionSchema.parse({
    ...definition,
    credentials_type: proposal.credentials_type,
    ...(definition.type === 'bedrock' && { region: 'eu-west-1' }),
    ...(definition.type === 'vertex' && { project: 'my-project', location: 'global' }),
    ...(definition.type === 'standard' && {
      send_prompt_cache_key: false,
      disable_url_suffix: false,
    }),
    models: definition.models.map(({ guessed: _guessed, ...model }) => model),
  });
}

describe('suggested credentials type', () => {
  test.each([
    ['amazon-bedrock', 'aws_bedrock'],
    ['google-vertex', 'service_account'],
    ['google-vertex-anthropic', 'service_account'],
    ['anthropic', 'x-api-key'],
    ['openai', 'api_key'],
    ['mistral', 'api_key'],
    ['openrouter', 'api_key'],
    ['vercel', 'api_key'],
  ])(
    'suggests the credentials of %s, which its type accepts',
    async (providerId, credentialsType) => {
      const proposal = await propose(providerId);
      expect(proposal.credentials_type).toBe(credentialsType);
      expect(toValidDefinition(proposal).credentials_type).toBe(credentialsType);
    }
  );
});

describe('listModelsDevProvidersForPrivateProvider', () => {
  test('lists providers with importable models by name, with their model counts', () => {
    expect(listModelsDevProvidersForPrivateProvider(CATALOG)).toEqual([
      { id: 'amazon-bedrock', name: 'Amazon Bedrock', model_count: 5 },
      { id: 'anthropic', name: 'Anthropic', model_count: 1 },
      { id: 'deepseek', name: 'DeepSeek', model_count: 1 },
      { id: 'mistral', name: 'Mistral', model_count: 1 },
      { id: 'openai', name: 'OpenAI', model_count: 4 },
      { id: 'openrouter', name: 'OpenRouter', model_count: 2 },
      { id: 'vercel', name: 'Vercel AI Gateway', model_count: 2 },
      { id: 'google-vertex', name: 'Vertex', model_count: 5 },
      { id: 'google-vertex-anthropic', name: 'Vertex Anthropic', model_count: 2 },
    ]);
  });

  test('skips malformed entries', () => {
    expect(listModelsDevProvidersForPrivateProvider({ broken: 'x', other: { models: 3 } })).toEqual(
      []
    );
  });
});

describe('proposeByokPrivateProviderFromModelsDev', () => {
  test.each([
    { id: 'gpt-5.4', size: 272_000, inclusive: false },
    { id: 'grok-4.7', size: 200_000, inclusive: true },
  ])('prices Azure $id around its context boundary', async ({ id, size, inclusive }) => {
    const providerId = 'azure-cognitive-services';
    const cost = {
      input: 1,
      output: 3,
      tiers: [{ tier: { type: 'context', size }, input: 2, output: 6 }],
      context_over_200k: { input: 2, output: 6 },
    };
    const catalog = {
      openrouter: { models: {} },
      [providerId]: { npm: '@ai-sdk/azure', models: { [id]: { id, cost } } },
    };
    const v2 = (cost: unknown) => ({ azure: { models: { [id]: { cost } } } });
    async function estimates(pricingCatalog: ReturnType<typeof v2> | null) {
      const proposal = await proposeByokPrivateProviderFromModelsDev(catalog, providerId, {
        ...noCatalogIds,
        pricingCatalog,
      });
      const pricing = proposal?.definition.models[0].pricing;
      if (!pricing) throw new Error('Expected imported rates');
      return [size - 1, size, size + 1].map(inputTokens =>
        calculateTieredCost_mUsd(pricing, id, {
          inputTokens,
          outputTokens: 0,
          cacheWriteTokens: 0,
          cacheHitTokens: 0,
          cost_mUsd: 0,
          is_byok: true,
        })
      );
    }

    const fallback = [size - 1, inclusive ? 2 * size : size, 2 * (size + 1)];
    expect(await estimates(null)).toEqual(fallback);
    expect(await estimates(v2({ text: { input: { price: 'bad' } } }))).toEqual(fallback);

    // A newer v2 entry can change both the prices and the comparison.
    const when = { context: inclusive ? { gt: size } : { gte: size } };
    const updated = v2({
      text: { input: { price: 3, overrides: [{ when, price: 4 }] }, output: { price: 5 } },
    });
    expect(await estimates(updated)).toEqual([
      3 * (size - 1),
      (inclusive ? 3 : 4) * size,
      4 * (size + 1),
    ]);
  });

  test.each([
    ['openai', 'gpt-6', 'gpt-6'],
    ['amazon-bedrock', 'qwen.qwen3-32b-v1:0', 'qwen.qwen3-32b'],
    ['google-vertex', 'gemma-4', 'google/gemma-4'],
    ['google-vertex-anthropic', 'claude-sonnet-4-5@20250929', 'claude-sonnet-4-5@20250929'],
  ])(
    'carries %s pricing through the proposal, saved form and gateway model',
    async (providerId, id, internalId) => {
      const catalog = {
        [providerId]: {
          api: 'https://api.example.com/v1',
          models: { [id]: { id, cost: { input: 2, output: 8, cache_read: 0.5, cache_write: 3 } } },
        },
      };
      const proposal = ByokPrivateProviderModelsDevProposalSchema.parse(
        await proposeByokPrivateProviderFromModelsDev(catalog, providerId, noCatalogIds)
      );
      const form = applyModelsDevProposal(
        { ...toPrivateProviderForm(null), region: 'us-east-1', project: 'my-project' },
        proposal.definition,
        proposal.definition.models
      );
      const saved = buildPrivateProviderDefinition(form, proposal.credentials_type);
      if (!saved.success) throw new Error(saved.errors.join(', '));

      expect(saved.data.models[0].internal_id).toBe(internalId);
      const provider = createByokPrivateProviderDirectProvider('private-a1b2c3d4e5', saved.data);
      const [model] = await provider.models();
      expect(model.pricing).toEqual([
        {
          start_context_length: 0,
          input: 2,
          output: 8,
          cache_read: 0.5,
          cache_write: 3,
        },
      ]);
    }
  );

  test('returns null for an unknown provider, a provider without importable models and Gemini', async () => {
    for (const id of ['unknown', 'empty', 'gemini', '__proto__', 'constructor']) {
      expect(await proposeByokPrivateProviderFromModelsDev(CATALOG, id, noCatalogIds)).toBeNull();
    }
  });

  test('proposes Messages with x-api-key credentials for the Anthropic SDK, at its default base URL', async () => {
    const proposal = await propose('anthropic');

    expect(proposal.placeholders).toEqual([]);
    expect(proposal.credentials_type).toBe('x-api-key');
    expect(proposal.definition).toEqual({
      type: 'standard',
      name: 'Anthropic',
      base_url: 'https://api.anthropic.com/v1',
      api_kinds: ['messages'],
      reasoning_format: 'reasoning-content',
      send_max_completion_tokens: false,
      models: [
        {
          id: 'claude-sonnet-5',
          internal_id: 'claude-sonnet-5',
          name: 'Claude Sonnet 5',
          flags: ['reasoning', 'vision'],
          context_length: 1_000_000,
          max_completion_tokens: 64_000,
        },
      ],
    });
    toValidDefinition(proposal);
  });

  test('proposes Responses and Chat Completions for OpenAI, with default limits for missing ones', async () => {
    const { definition } = await propose('openai');

    expect(definition).toMatchObject({
      type: 'standard',
      base_url: 'https://api.openai.com/v1',
      api_kinds: ['responses', 'chat_completions'],
      // OpenAI rejects OpenRouter's `reasoning` object on Chat Completions.
      reasoning_format: 'reasoning-content',
      // OpenAI's reasoning models reject `max_tokens`.
      send_max_completion_tokens: true,
    });
    expect(definition.models.map(({ id, internal_id }) => ({ id, internal_id }))).toEqual([
      { id: 'gpt-6', internal_id: 'gpt-6' },
      { id: 'gpt-6-mini', internal_id: 'gpt-6-mini' },
      { id: 'gpt-6-nano', internal_id: 'gpt-6-nano' },
      { id: 'gpt-6.mini', internal_id: 'GPT-6.mini' },
    ]);
    expect(modelById(definition.models, 'gpt-6-mini')).toMatchObject({
      context_length: 100_000,
      max_completion_tokens: 32_000,
    });
    // models.dev states some unknown limits as 0.
    expect(modelById(definition.models, 'gpt-6-nano')).toMatchObject({
      context_length: 200_000,
      max_completion_tokens: 32_000,
    });
  });

  test('marks the name and limits models.dev does not state as guessed', async () => {
    const { definition } = await propose('openai');
    const guessed = (id: string) => modelById(definition.models, id)?.guessed;

    expect(guessed('gpt-6')).toBeUndefined();
    expect(guessed('gpt-6-mini')).toEqual(['max_completion_tokens']);
    expect(guessed('gpt-6-nano')).toEqual(['name', 'context_length', 'max_completion_tokens']);
    expect(guessed('gpt-6.mini')).toEqual(['context_length', 'max_completion_tokens']);
  });

  test('keeps the reasoning options models.dev states for a reasoning model', async () => {
    const proposal = await propose('openai');

    expect(modelById(proposal.definition.models, 'gpt-6').reasoning_options).toEqual([
      { type: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] },
    ]);
    expect(modelById(proposal.definition.models, 'gpt-6-mini')).not.toHaveProperty(
      'reasoning_options'
    );
    expect(modelById(proposal.definition.models, 'gpt-6-nano')).not.toHaveProperty(
      'reasoning_options'
    );
    toValidDefinition(proposal);
  });

  test('strips a trailing slash from the models.dev API root and sets the reasoning format', async () => {
    expect((await propose('deepseek')).definition).toMatchObject({
      type: 'standard',
      base_url: 'https://api.deepseek.com',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-content',
      send_max_completion_tokens: false,
    });
    const openRouter = await propose('openrouter');
    expect(openRouter.definition).toMatchObject({
      type: 'standard',
      base_url: 'https://openrouter.ai/api/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-details',
    });
    toValidDefinition(openRouter);
  });

  test('proposes Mistral thinking for the Mistral SDK, which only reasoning models get', async () => {
    const catalog = {
      mistral: {
        ...CATALOG.mistral,
        models: {
          ...CATALOG.mistral.models,
          'magistral-medium': { id: 'magistral-medium', name: 'Magistral', reasoning: true },
        },
      },
    };
    const proposal = await proposeByokPrivateProviderFromModelsDev(
      catalog,
      'mistral',
      noCatalogIds
    );
    if (!proposal) throw new Error('no proposal');

    expect(proposal.credentials_type).toBe('api_key');
    expect(proposal.definition).toEqual({
      type: 'standard',
      name: 'Mistral',
      base_url: 'https://api.mistral.ai/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'mistral-thinking',
      send_max_completion_tokens: false,
      models: [
        expect.objectContaining({ id: 'mistral-large', internal_id: 'mistral-large' }),
        expect.objectContaining({ id: 'magistral-medium', flags: ['reasoning'] }),
      ],
    });
    const saved = toValidDefinition(proposal);
    expect(getByokPrivateModelRoute(saved, modelById(saved.models, 'mistral-large'))).toMatchObject(
      { responseTransforms: 'reasoning-content', dropsReasoning: true }
    );
    expect(
      getByokPrivateModelRoute(saved, modelById(saved.models, 'magistral-medium'))
    ).toMatchObject({ responseTransforms: 'mistral-thinking', dropsReasoning: false });
  });

  test('proposes the reasoning format of Groq', async () => {
    const catalog = {
      groq: {
        name: 'Groq',
        npm: '@ai-sdk/groq',
        models: { 'qwen-4': { id: 'qwen-4', reasoning: true } },
      },
    };
    const proposal = await proposeByokPrivateProviderFromModelsDev(catalog, 'groq', noCatalogIds);

    expect(proposal?.definition).toMatchObject({
      type: 'standard',
      base_url: 'https://api.groq.com/openai/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning',
      send_max_completion_tokens: false,
    });
  });

  test.each([
    ['azure', 'AZURE_RESOURCE_NAME'],
    ['azure-cognitive-services', 'AZURE_COGNITIVE_SERVICES_RESOURCE_NAME'],
  ])(
    'proposes an Azure provider for %s under its resource name, without models of another SDK',
    async (providerId, resourceName) => {
      const catalog = {
        [providerId]: {
          name: 'Azure',
          npm: '@ai-sdk/azure',
          env: [resourceName, 'AZURE_API_KEY'],
          models: {
            'gpt-6': { id: 'gpt-6', reasoning: true },
            'claude-sonnet-5': {
              id: 'claude-sonnet-5',
              provider: {
                npm: '@ai-sdk/anthropic',
                api: `https://\${${resourceName}}.services.ai.azure.com/anthropic/v1`,
              },
            },
          },
        },
      };
      const proposal = await proposeByokPrivateProviderFromModelsDev(
        catalog,
        providerId,
        noCatalogIds
      );
      if (!proposal) throw new Error('no proposal');

      expect(proposal.definition).toMatchObject({
        type: 'standard',
        base_url: `https://\${${resourceName}}.openai.azure.com/openai/v1`,
        api_kinds: ['responses', 'chat_completions'],
        reasoning_format: 'reasoning-content',
        // Azure's reasoning models reject `max_tokens`.
        send_max_completion_tokens: true,
      });
      expect(proposal.definition.models.map(model => model.id)).toEqual(['gpt-6']);
      expect(proposal.credentials_type).toBe('api_key');
      expect(proposal.placeholders).toEqual([{ name: resourceName }]);
      const definition = toValidDefinition(proposal, { [resourceName]: 'acme' });
      expect('base_url' in definition && definition.base_url).toBe(
        'https://acme.openai.azure.com/openai/v1'
      );
    }
  );

  test('proposes the Vercel AI Gateway without the models of another SDK', async () => {
    const proposal = await propose('vercel');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      type: 'standard',
      base_url: 'https://ai-gateway.vercel.sh/v1',
      api_kinds: ['chat_completions', 'responses'],
      reasoning_format: 'reasoning-details',
    });
    // The native gateway API root of a model without its own SDK is ignored: the model is served
    // on the provider's base URL.
    expect(definition.models.map(model => model.id)).toEqual(['xai/grok-5', 'google/native']);
    toValidDefinition(proposal);
  });

  test('proposes Amazon Bedrock with each model on its endpoint, leaving the region to the user', async () => {
    const proposal = await propose('amazon-bedrock');
    const { definition } = proposal;

    expect(definition).toMatchObject({ type: 'bedrock', name: 'Amazon Bedrock', region: '' });
    expect(proposal.placeholders).toEqual([]);
    expect(
      definition.models.map(({ id, internal_id, endpoint }) => ({ id, internal_id, endpoint }))
    ).toEqual([
      { id: 'zai.glm-5', internal_id: 'zai.glm-5', endpoint: 'mantle-chat' },
      { id: 'qwen.qwen3-32b', internal_id: 'qwen.qwen3-32b', endpoint: 'mantle-chat' },
      { id: 'deepseek.v4', internal_id: 'deepseek.v4', endpoint: 'mantle-chat' },
      {
        id: 'global.anthropic.claude-sonnet-5',
        internal_id: 'global.anthropic.claude-sonnet-5',
        endpoint: 'runtime-messages',
      },
      { id: 'openai.gpt-6', internal_id: 'openai.gpt-6', endpoint: 'mantle-responses' },
    ]);

    const saved = toValidDefinition(proposal);
    const claude = modelById(saved.models, 'global.anthropic.claude-sonnet-5');
    expect(getByokPrivateModelRoute(saved, claude)).toMatchObject({
      baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
      apiKinds: ['messages'],
    });
  });

  test('proposes Claude, Gemini, Mistral and open models in one Google Vertex AI provider', async () => {
    const proposal = await propose('google-vertex');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      type: 'vertex',
      name: 'Vertex',
      project: '',
      location: '',
    });
    expect(proposal.placeholders).toEqual([]);
    expect(
      definition.models.map(({ id, internal_id, endpoint }) => ({ id, internal_id, endpoint }))
    ).toEqual([
      // The gateway gives Gemini its publisher.
      {
        id: 'gemini-3-pro',
        internal_id: 'gemini-3-pro',
        endpoint: 'openapi-chat-and-generate-content',
      },
      { id: 'zai-org/glm-5-maas', internal_id: 'zai-org/glm-5-maas', endpoint: 'openapi-chat' },
      { id: 'claude-sonnet-5', internal_id: 'claude-sonnet-5', endpoint: 'raw-predict-messages' },
      {
        id: 'claude-sonnet-4-5-20250929',
        internal_id: 'claude-sonnet-4-5@20250929',
        endpoint: 'raw-predict-messages',
      },
      // Vertex AI does not serve Mistral in `global`; the form says so.
      { id: 'mistral-large', internal_id: 'mistral-large', endpoint: 'raw-predict-chat' },
    ]);

    const saved = toValidDefinition(proposal);
    expect(getByokPrivateModelRoute(saved, modelById(saved.models, 'gemini-3-pro'))).toMatchObject({
      baseUrl:
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi',
      upstreamModelId: 'google/gemini-3-pro',
      apiKinds: ['chat_completions', 'generate_content'],
    });
    expect(
      getByokPrivateModelRoute(saved, modelById(saved.models, 'claude-sonnet-5')).requestFormat
    ).toBe('vertex-anthropic');
  });

  test('gives open models without a publisher the one the OpenAI-compatible endpoint needs', async () => {
    const catalog = {
      'google-vertex': {
        name: 'Vertex',
        npm: '@ai-sdk/google-vertex',
        models: {
          'gemma-4': { id: 'gemma-4', provider: { npm: '@ai-sdk/openai-compatible' } },
          'xai/grok-5': { id: 'xai/grok-5', provider: { npm: '@ai-sdk/openai-compatible' } },
        },
      },
    };
    const proposal = await proposeByokPrivateProviderFromModelsDev(
      catalog,
      'google-vertex',
      noCatalogIds
    );

    expect(
      proposal?.definition.models.map(({ internal_id, endpoint }) => ({ internal_id, endpoint }))
    ).toEqual([
      { internal_id: 'google/gemma-4', endpoint: 'openapi-chat' },
      { internal_id: 'xai/grok-5', endpoint: 'openapi-responses' },
    ]);
  });

  test('proposes Claude on Vertex AI from the Claude-only models.dev provider', async () => {
    const proposal = await propose('google-vertex-anthropic');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      type: 'vertex',
      name: 'Vertex Anthropic',
      project: '',
      location: '',
    });
    expect(
      definition.models.map(({ id, internal_id, endpoint }) => ({ id, internal_id, endpoint }))
    ).toEqual([
      {
        id: 'claude-sonnet-4-5-20250929',
        internal_id: 'claude-sonnet-4-5@20250929',
        endpoint: 'raw-predict-messages',
      },
      {
        id: 'claude-opus-4-1-20250805',
        internal_id: 'claude-opus-4-1@20250805',
        endpoint: 'raw-predict-messages',
      },
    ]);
    toValidDefinition(proposal);
  });

  test('sets endpoints only for Bedrock and Vertex AI models', async () => {
    for (const providerId of [
      'anthropic',
      'openai',
      'openrouter',
      'deepseek',
      'mistral',
      'vercel',
    ]) {
      const json = JSON.stringify((await propose(providerId)).definition);
      expect(json).not.toContain('"endpoint"');
    }
  });

  test('prefers the Kilo catalog id of a model that private providers may serve', async () => {
    const { definition } = await propose('anthropic', allCatalogIds);

    expect(definition.models.map(model => [model.id, model.internal_id])).toEqual([
      ['anthropic/claude-sonnet-5', 'claude-sonnet-5'],
    ]);
  });

  test('keeps the upstream id of a mapped model that private providers may not serve', async () => {
    const { definition } = await propose('anthropic', {
      isServableCatalogModelId: servable('openai/gpt-6'),
    });

    expect(definition.models.map(model => model.id)).toEqual(['claude-sonnet-5']);
  });

  test('falls back to the upstream id when the catalog id is already taken or a model id collides', async () => {
    const catalog = {
      ...CATALOG,
      openai: {
        ...CATALOG.openai,
        models: {
          'gpt-6': { id: 'gpt-6', canonical_model_id: 'openai/gpt-6' },
          // Maps to the same catalog id, which the first model took.
          'gpt-6-snapshot': { id: 'gpt-6-snapshot', canonical_model_id: 'openai/gpt-6' },
          // Its upstream id would be the id of the first model's catalog id, and must not clash.
          'openai/gpt-6': { id: 'openai/gpt-6' },
          other: { id: 'other' },
        },
      },
    };
    const proposal = await proposeByokPrivateProviderFromModelsDev(catalog, 'openai', {
      isServableCatalogModelId: servable('openai/gpt-6'),
    });
    if (!proposal) throw new Error('no proposal');

    expect(proposal.definition.models.map(model => [model.id, model.internal_id])).toEqual([
      ['openai/gpt-6', 'gpt-6'],
      ['gpt-6-snapshot', 'gpt-6-snapshot'],
      ['openai/gpt-6-2', 'openai/gpt-6'],
      ['other', 'other'],
    ]);
    toValidDefinition(proposal);
  });

  test('uses a Kilo catalog id for Bedrock models by their models.dev id', async () => {
    const { definition } = await propose('amazon-bedrock', allCatalogIds);

    expect(
      definition.models.find(model => model.internal_id === 'global.anthropic.claude-sonnet-5')?.id
    ).toBe('anthropic/claude-sonnet-5');
  });
});

describe('applyModelsDevPlaceholders', () => {
  const proposal = {
    definition: { type: 'standard', base_url: 'https://${HOST}/v1/${REGION}/${UNSET}', models: [] },
  };

  test('substitutes placeholders in the base URL', () => {
    expect(
      applyModelsDevPlaceholders(proposal, { HOST: ' api.example.com ', REGION: 'eu', UNSET: '' })
    ).toEqual({ type: 'standard', base_url: 'https://api.example.com/v1/eu/${UNSET}', models: [] });
    expect(proposal.definition.base_url).toBe('https://${HOST}/v1/${REGION}/${UNSET}');
  });

  test('ignores values for names that are not placeholders, and types without a base URL', () => {
    expect(
      applyModelsDevPlaceholders(
        { definition: { base_url: 'https://example.com/v1', models: [] } },
        { toString: 'x', HOST: 'y' }
      ).base_url
    ).toBe('https://example.com/v1');
    const bedrock = { type: 'bedrock', region: '${HOST}', models: [] };
    expect(applyModelsDevPlaceholders({ definition: bedrock }, { HOST: 'x' })).toBe(bedrock);
  });
});
