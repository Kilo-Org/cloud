import { describe, expect, test } from '@jest/globals';
import { ByokPrivateProviderDefinitionSchema } from '@kilocode/db/schema-types';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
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

/** What saving the proposal as a private provider needs: placeholders filled in. */
function toValidDefinition(
  proposal: Awaited<ReturnType<typeof propose>>,
  values: Record<string, string> = {
    AWS_REGION: 'eu-west-1',
    GOOGLE_VERTEX_PROJECT: 'my-project',
    GOOGLE_VERTEX_LOCATION: 'global',
    GOOGLE_VERTEX_ENDPOINT: 'aiplatform.googleapis.com',
    GOOGLE_VERTEX_MISTRAL_LOCATION: 'us-central1',
  }
) {
  return ByokPrivateProviderDefinitionSchema.parse(applyModelsDevPlaceholders(proposal, values));
}

describe('suggested credentials type', () => {
  test.each([
    ['amazon-bedrock', 'aws_bedrock'],
    ['google-vertex', 'service_account'],
    ['google-vertex-anthropic', 'service_account'],
    ['anthropic', 'x-api-key'],
    ['openai', 'api_key'],
    ['openrouter', 'api_key'],
    ['vercel', 'api_key'],
  ])('suggests the credentials of %s', async (providerId, credentialsType) => {
    expect((await propose(providerId)).credentials_type).toBe(credentialsType);
  });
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
      { id: 'vercel', name: 'Vercel AI Gateway', model_count: 4 },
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
  test('returns null for an unknown provider, a provider without importable models and Gemini', async () => {
    for (const id of ['unknown', 'empty', 'gemini', '__proto__', 'constructor']) {
      expect(await proposeByokPrivateProviderFromModelsDev(CATALOG, id, noCatalogIds)).toBeNull();
    }
  });

  test('proposes Messages for Anthropic with its default base URL', async () => {
    const proposal = await propose('anthropic');

    expect(proposal.placeholders).toEqual([]);
    expect(proposal.definition).toEqual({
      name: 'Anthropic',
      base_url: 'https://api.anthropic.com/v1',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning-details',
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
      base_url: 'https://api.openai.com/v1',
      api_kinds: ['responses', 'chat_completions'],
      client_provider: 'openai',
      // OpenAI rejects OpenRouter's `reasoning` object on Chat Completions.
      reasoning_format: 'reasoning-content',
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
      base_url: 'https://api.deepseek.com',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
      reasoning_format: 'reasoning-content',
    });
    expect((await propose('openrouter')).definition).toMatchObject({
      base_url: 'https://openrouter.ai/api/v1',
      reasoning_format: 'reasoning-details',
    });
  });

  test('proposes Chat Completions at the default base URL for the Mistral SDK', async () => {
    expect((await propose('mistral')).definition).toMatchObject({
      base_url: 'https://api.mistral.ai/v1',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
      reasoning_format: 'reasoning-content',
    });
  });

  test("gives Mistral's reasoning models its thinking format, which its other models reject", async () => {
    const catalog = {
      mistral: {
        name: 'Mistral',
        npm: '@ai-sdk/mistral',
        models: {
          'mistral-small-latest': { id: 'mistral-small-latest', reasoning: true },
          'codestral-latest': { id: 'codestral-latest' },
        },
      },
    };
    const proposal = await proposeByokPrivateProviderFromModelsDev(
      catalog,
      'mistral',
      noCatalogIds
    );
    if (!proposal) throw new Error('no proposal');
    const { definition } = proposal;

    expect(definition.reasoning_format).toBe('reasoning-content');
    expect(modelById(definition.models, 'mistral-small-latest').reasoning_format).toBe(
      'mistral-thinking'
    );
    expect(modelById(definition.models, 'codestral-latest')).not.toHaveProperty('reasoning_format');
    toValidDefinition(proposal);
  });

  test.each([
    ['azure', 'AZURE_RESOURCE_NAME'],
    ['azure-cognitive-services', 'AZURE_COGNITIVE_SERVICES_RESOURCE_NAME'],
  ])(
    'proposes the default Azure base URL for %s, under the resource name its models use',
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
        base_url: `https://\${${resourceName}}.openai.azure.com/openai/v1`,
        api_kinds: ['responses', 'chat_completions'],
        client_provider: 'openai',
        reasoning_format: 'reasoning-content',
      });
      expect(proposal.placeholders).toEqual([{ name: resourceName }]);
      expect(toValidDefinition(proposal, { [resourceName]: 'acme' }).base_url).toBe(
        'https://acme.openai.azure.com/openai/v1'
      );
    }
  );

  test('gives Vercel models of another SDK their own settings and ignores native gateway API roots', async () => {
    const { definition } = await propose('vercel');

    expect(definition).toMatchObject({
      base_url: 'https://ai-gateway.vercel.sh/v1',
      api_kinds: ['chat_completions', 'responses'],
      client_provider: 'openrouter',
      reasoning_format: 'reasoning-details',
    });
    expect(definition.models).toEqual([
      expect.objectContaining({
        id: 'anthropic/claude-sonnet-5',
        base_url: 'https://ai-gateway.vercel.sh',
        api_kinds: ['messages'],
        client_provider: 'anthropic',
      }),
      expect.objectContaining({ id: 'openai/gpt-6', client_provider: 'openai' }),
      expect.objectContaining({ id: 'xai/grok-5' }),
      // The native gateway API root is ignored: the model is served on the provider's base URL.
      expect.objectContaining({ id: 'google/native' }),
    ]);
    expect(definition.models[1]).not.toHaveProperty('base_url');
    expect(definition.models[1]).not.toHaveProperty('api_kinds');
    expect(definition.models[2]).not.toHaveProperty('client_provider');
    expect(definition.models[2]).not.toHaveProperty('base_url');
    expect(definition.models[3]).not.toHaveProperty('base_url');
    expect(definition.models[3]).not.toHaveProperty('api_kinds');
    toValidDefinition(await propose('vercel'));
  });

  test('proposes Amazon Bedrock endpoints per model, on the most common one', async () => {
    const proposal = await propose('amazon-bedrock');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      name: 'Amazon Bedrock',
      base_url: 'https://bedrock-mantle.${AWS_REGION}.api.aws/v1',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
      reasoning_format: 'reasoning',
    });
    expect(proposal.placeholders).toEqual([{ name: 'AWS_REGION', default_value: 'us-east-1' }]);
    expect(definition.models.map(({ id, internal_id }) => ({ id, internal_id }))).toEqual([
      { id: 'zai.glm-5', internal_id: 'zai.glm-5' },
      { id: 'qwen.qwen3-32b', internal_id: 'qwen.qwen3-32b' },
      { id: 'deepseek.v4', internal_id: 'deepseek.v4' },
      { id: 'global.anthropic.claude-sonnet-5', internal_id: 'global.anthropic.claude-sonnet-5' },
      { id: 'openai.gpt-6', internal_id: 'openai.gpt-6' },
    ]);

    const claude = modelById(definition.models, 'global.anthropic.claude-sonnet-5');
    expect(claude).toMatchObject({
      base_url: 'https://bedrock-runtime.${AWS_REGION}.amazonaws.com/anthropic/v1',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
    expect(modelById(definition.models, 'openai.gpt-6')).toMatchObject({
      base_url: 'https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1',
      api_kinds: ['responses'],
      client_provider: 'openai',
    });
    // Without Chat Completions, the reasoning format does nothing.
    for (const id of ['global.anthropic.claude-sonnet-5', 'openai.gpt-6']) {
      expect(modelById(definition.models, id)).not.toHaveProperty('reasoning_format');
    }
    const glm = modelById(definition.models, 'zai.glm-5');
    expect(glm).not.toHaveProperty('base_url');
    expect(glm).not.toHaveProperty('api_kinds');
    expect(glm).not.toHaveProperty('client_provider');
    expect(glm).not.toHaveProperty('reasoning_format');

    const substituted = toValidDefinition(proposal);
    expect(substituted.base_url).toBe('https://bedrock-mantle.eu-west-1.api.aws/v1');
    expect(modelById(substituted.models, 'global.anthropic.claude-sonnet-5').base_url).toBe(
      'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1'
    );
  });

  test('proposes Google Vertex AI on its OpenAI-compatible endpoint, with Claude and Mistral overrides', async () => {
    const proposal = await propose('google-vertex');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      name: 'Vertex',
      base_url:
        'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/endpoints/openapi',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
    });
    expect(definition).not.toHaveProperty('request_format');
    expect(definition.models.map(({ id, internal_id }) => ({ id, internal_id }))).toEqual([
      { id: 'google/gemini-3-pro', internal_id: 'google/gemini-3-pro' },
      { id: 'zai-org/glm-5-maas', internal_id: 'zai-org/glm-5-maas' },
      { id: 'claude-sonnet-5', internal_id: 'claude-sonnet-5' },
      { id: 'claude-sonnet-4-5-20250929', internal_id: 'claude-sonnet-4-5@20250929' },
      { id: 'mistral-large', internal_id: 'mistral-large' },
    ]);
    // Claude models outnumber each OpenAI-compatible route, but the provider keeps a standard
    // route: Gemini is the first of equally common ones; the other model overrides it.
    expect(definition.reasoning_format).toBe('gemini-thought');
    expect(modelById(definition.models, 'google/gemini-3-pro')).not.toHaveProperty(
      'reasoning_format'
    );
    expect(modelById(definition.models, 'zai-org/glm-5-maas').reasoning_format).toBe(
      'reasoning-content'
    );
    for (const id of ['google/gemini-3-pro', 'zai-org/glm-5-maas']) {
      expect(modelById(definition.models, id)).not.toHaveProperty('request_format');
    }

    const vertexRoot =
      'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}';
    for (const id of ['claude-sonnet-5', 'claude-sonnet-4-5-20250929']) {
      expect(modelById(definition.models, id)).toMatchObject({
        base_url: vertexRoot,
        request_format: 'vertex-anthropic',
        api_kinds: ['messages'],
        client_provider: 'anthropic',
      });
      expect(modelById(definition.models, id)).not.toHaveProperty('reasoning_format');
    }
    const mistral = modelById(definition.models, 'mistral-large');
    expect(mistral).toMatchObject({
      base_url:
        'https://${GOOGLE_VERTEX_MISTRAL_LOCATION}-aiplatform.googleapis.com/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_MISTRAL_LOCATION}',
      request_format: 'vertex-mistral',
    });
    expect(mistral).not.toHaveProperty('reasoning_format');
    expect(mistral).not.toHaveProperty('api_kinds');
    expect(mistral).not.toHaveProperty('client_provider');

    expect(proposal.placeholders).toEqual([
      { name: 'GOOGLE_VERTEX_ENDPOINT', default_value: 'aiplatform.googleapis.com' },
      { name: 'GOOGLE_VERTEX_PROJECT' },
      { name: 'GOOGLE_VERTEX_LOCATION', default_value: 'global' },
      { name: 'GOOGLE_VERTEX_MISTRAL_LOCATION', default_value: 'us-central1' },
    ]);

    const substituted = toValidDefinition(proposal);
    expect(substituted.base_url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi'
    );
    expect(modelById(substituted.models, 'claude-sonnet-5').base_url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global'
    );
    expect(modelById(substituted.models, 'mistral-large').base_url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1'
    );
  });

  test('proposes Claude on Vertex AI from the Claude-only models.dev provider', async () => {
    const proposal = await propose('google-vertex-anthropic');
    const { definition } = proposal;

    expect(definition).toMatchObject({
      name: 'Vertex Anthropic',
      base_url:
        'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}',
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning-details',
    });
    expect(definition.models.map(({ id, internal_id }) => ({ id, internal_id }))).toEqual([
      { id: 'claude-sonnet-4-5-20250929', internal_id: 'claude-sonnet-4-5@20250929' },
      { id: 'claude-opus-4-1-20250805', internal_id: 'claude-opus-4-1@20250805' },
    ]);
    for (const model of definition.models) {
      for (const key of ['base_url', 'request_format', 'api_kinds', 'client_provider']) {
        expect(model).not.toHaveProperty(key);
      }
    }
    expect(proposal.placeholders.map(({ name }) => name)).toEqual([
      'GOOGLE_VERTEX_ENDPOINT',
      'GOOGLE_VERTEX_PROJECT',
      'GOOGLE_VERTEX_LOCATION',
    ]);
    expect(toValidDefinition(proposal).request_format).toBe('vertex-anthropic');
  });

  test('proposes a request format only for Vertex Claude and Mistral models', async () => {
    for (const providerId of [
      'anthropic',
      'openai',
      'openrouter',
      'deepseek',
      'mistral',
      'vercel',
      'amazon-bedrock',
    ]) {
      expect(JSON.stringify((await propose(providerId)).definition)).not.toContain(
        'request_format'
      );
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

    expect(proposal?.definition.models.map(model => [model.id, model.internal_id])).toEqual([
      ['openai/gpt-6', 'gpt-6'],
      ['gpt-6-snapshot', 'gpt-6-snapshot'],
      ['openai/gpt-6-2', 'openai/gpt-6'],
      ['other', 'other'],
    ]);
    expect(ByokPrivateProviderDefinitionSchema.safeParse(proposal?.definition).success).toBe(true);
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
    definition: {
      base_url: 'https://${HOST}/v1/${REGION}',
      models: [{ id: 'a' }, { id: 'b', base_url: 'https://${REGION}.example.com/${UNSET}' }],
    },
  };

  test('substitutes placeholders in the provider and model base URLs', () => {
    expect(
      applyModelsDevPlaceholders(proposal, { HOST: ' api.example.com ', REGION: 'eu', UNSET: '' })
    ).toEqual({
      base_url: 'https://api.example.com/v1/eu',
      models: [{ id: 'a' }, { id: 'b', base_url: 'https://eu.example.com/${UNSET}' }],
    });
    expect(proposal.definition.base_url).toBe('https://${HOST}/v1/${REGION}');
  });

  test('ignores values for names that are not placeholders', () => {
    expect(
      applyModelsDevPlaceholders(
        { definition: { base_url: 'https://example.com/v1', models: [] } },
        { toString: 'x', HOST: 'y' }
      ).base_url
    ).toBe('https://example.com/v1');
  });
});
