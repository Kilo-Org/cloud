import { describe, expect, it } from '@jest/globals';
import type {
  ByokPrivateProviderCredentials,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { applyTrackingIds } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import {
  createDirectByokGatewayProvider,
  getDirectByokKeyLabel,
  getDirectByokModels,
  getDirectByokModelChatApis,
  getDirectByokPolicyTarget,
  getBespokeByokPrivateProviders,
  getDirectByokUpstreamModelId,
  servesModelInCatalogMode,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { isByokPrivateModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import {
  createByokPrivateProviderDirectProvider,
  InvalidByokPrivateProviderCredentialsError,
} from './direct-provider';

const PROVIDER_ID = 'private-a1b2c3d4e5';
const API_KEY: ByokPrivateProviderCredentials = { type: 'api_key', api_key: 'key' };

function definition(
  overrides: Partial<ByokPrivateProviderDefinition> = {}
): ByokPrivateProviderDefinition {
  return {
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions', 'messages'],
    client_provider: 'openrouter',
    reasoning_format: 'reasoning-content',
    models: [
      {
        id: 'acme/coder',
        internal_id: 'Acme Coder/v2',
        context_length: 1000,
        max_completion_tokens: 100,
      },
    ],
    ...overrides,
  };
}

async function firstModel(privateProvider: ByokPrivateProviderDefinition) {
  const [model] = await createByokPrivateProviderDirectProvider(
    PROVIDER_ID,
    privateProvider
  ).models();
  if (!model) throw new Error('expected a model');
  return model;
}

async function transform(privateProvider: ByokPrivateProviderDefinition, request: GatewayRequest) {
  const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
  const gatewayProvider = { type: 'direct-byok' } as Provider;
  applyTrackingIds(request, gatewayProvider, 'user-1', 'task-1');
  const extraHeaders: Record<string, string> = {};
  const directByokModel = await firstModel(privateProvider);
  provider.transformRequest({
    provider: { ...gatewayProvider, apiKey: 'synthetic-private-provider-key' },
    model: `${PROVIDER_ID}/acme/coder`,
    request,
    originalHeaders: EmptyFraudDetectionHeaders,
    extraHeaders,
    userByok: null,
    kilo_user_id: 'user-1',
    organization_id: 'org-1',
    session_id: null,
    directByokModel,
  });
  return { body: request.body as Record<string, unknown>, extraHeaders };
}

function chatRequest(): GatewayRequest {
  return {
    kind: 'chat_completions',
    body: { model: `${PROVIDER_ID}/acme/coder`, messages: [{ role: 'user', content: 'hi' }] },
  };
}

function messagesRequest(): GatewayRequest {
  return {
    kind: 'messages',
    body: {
      model: `${PROVIDER_ID}/acme/coder`,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 16,
      metadata: { user_id: 'client' },
    },
  };
}

describe('createByokPrivateProviderDirectProvider', () => {
  it('is an organization private provider that serves catalog ids in catalog mode', async () => {
    const privateProvider = definition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);

    expect(createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider)).toBe(provider);
    expect(getDirectByokKeyLabel(provider)).toBe('Acme private provider');
    expect(getDirectByokPolicyTarget(provider)).toEqual({ kind: 'private-provider' });
    expect(supportsCatalogMode(provider)).toBe(true);
    expect(await provider.models()).toEqual([
      expect.objectContaining({
        id: 'acme/coder',
        name: 'acme/coder',
        catalog_model_id: 'acme/coder',
        reasoning_options: undefined,
      }),
    ]);
  });

  it('serves a model under its upstream id over the APIs it lists', async () => {
    const privateProvider = definition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await firstModel(privateProvider);

    expect(getDirectByokUpstreamModelId(provider, model)).toBe('Acme Coder/v2');
    expect(getDirectByokModelChatApis(provider, model)).toEqual(['chat_completions', 'messages']);
    expect(provider.getModelChatApi?.(model)).toBe('chat_completions');
    await expect(
      provider.resolveUpstream({ credential: JSON.stringify(API_KEY), model, stream: false })
    ).resolves.toEqual({
      apiUrl: 'https://llm.acme.example/v1',
      apiUrlOverrides: {},
      disableUrlSuffix: false,
      apiKey: 'key',
      apiKeyHeader: null,
      supportedChatApis: ['chat_completions', 'messages'],
      responseTransforms: 'reasoning-content',
    });
  });

  it('uses the model overrides of the private provider defaults', async () => {
    const base = definition();
    const privateProvider = definition({
      models: [
        {
          ...base.models[0],
          base_url: 'https://other.acme.example/openai/v1',
          api_kinds: ['responses'],
          client_provider: 'openai',
          reasoning_format: 'reasoning-details',
        },
      ],
    });
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await firstModel(privateProvider);

    expect(provider.getModelChatApi?.(model)).toBe('responses');
    const upstream = await provider.resolveUpstream({
      credential: JSON.stringify(API_KEY),
      model,
      stream: false,
    });
    expect(upstream).toMatchObject({
      apiUrl: 'https://other.acme.example/openai/v1',
      supportedChatApis: ['responses'],
      responseTransforms: null,
    });
  });

  it("states each model's own catalog mode, if it sets one", () => {
    const base = definition();
    const provider = createByokPrivateProviderDirectProvider(
      PROVIDER_ID,
      definition({
        models: [
          { ...base.models[0], id: 'a', serve_catalog_models: true },
          { ...base.models[0], id: 'b', serve_catalog_models: false },
          { ...base.models[0], id: 'c' },
        ],
      })
    );

    expect(provider.catalogModeOverride?.({ id: 'a' })).toBe(true);
    expect(provider.catalogModeOverride?.({ id: 'b' })).toBe(false);
    expect(provider.catalogModeOverride?.({ id: 'c' })).toBeUndefined();
  });

  it('authenticates with an x-api-key header or AWS SigV4', async () => {
    const privateProvider = definition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await firstModel(privateProvider);
    const resolve = (credentials: ByokPrivateProviderCredentials) =>
      provider.resolveUpstream({ credential: JSON.stringify(credentials), model, stream: false });

    await expect(resolve({ type: 'x-api-key', api_key: 'key' })).resolves.toMatchObject({
      apiKey: 'key',
      apiKeyHeader: 'x-api-key',
    });
    const bedrock = {
      type: 'aws_bedrock' as const,
      region: 'us-east-1',
      access_key_id: 'AKIA',
      secret_access_key: 'secret',
    };
    await expect(resolve(bedrock)).resolves.toMatchObject({ apiKey: '', awsBedrock: bedrock });
  });

  it('refuses credentials that do not parse', async () => {
    const privateProvider = definition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await firstModel(privateProvider);

    await expect(
      provider.resolveUpstream({ credential: 'not json', model, stream: false })
    ).rejects.toBeInstanceOf(InvalidByokPrivateProviderCredentialsError);
  });

  it('removes the tracking ids Kilo adds', async () => {
    const { body } = await transform(definition(), chatRequest());

    expect(body).not.toHaveProperty('user');
    expect(body).not.toHaveProperty('safety_identifier');
  });

  it('sends the prompt cache key only where the private provider or model turns it on', async () => {
    const base = definition();
    const withModel = (send_prompt_cache_key: boolean | undefined) =>
      definition({
        send_prompt_cache_key: true,
        models: [{ ...base.models[0], send_prompt_cache_key }],
      });

    expect((await transform(base, chatRequest())).body).not.toHaveProperty('prompt_cache_key');
    expect((await transform(withModel(undefined), chatRequest())).body.prompt_cache_key).toEqual(
      expect.any(String)
    );
    expect((await transform(withModel(false), chatRequest())).body).not.toHaveProperty(
      'prompt_cache_key'
    );
  });

  it('drops metadata.user_id and the metadata it leaves empty', async () => {
    const { body } = await transform(definition(), messagesRequest());
    expect(body).not.toHaveProperty('metadata');

    const request = messagesRequest();
    if (request.kind !== 'messages') throw new Error('expected a Messages request');
    // Upstreams may accept more metadata than the Anthropic type declares.
    request.body.metadata = { user_id: 'client', trace: 'kept' } as typeof request.body.metadata;
    const { body: withOtherMetadata } = await transform(definition(), request);
    expect(withOtherMetadata.metadata).toEqual({ trace: 'kept' });
  });

  it('sends anthropic-version on Messages requests only', async () => {
    const { extraHeaders } = await transform(definition(), messagesRequest());
    expect(extraHeaders['anthropic-version']).toBe('2023-06-01');
    const { extraHeaders: chatHeaders } = await transform(definition(), chatRequest());
    expect(chatHeaders).not.toHaveProperty('anthropic-version');
  });

  describe('Vertex AI request formats', () => {
    const VERTEX_BASE_URL =
      'https://aiplatform.googleapis.com/v1/projects/acme-project/locations/global';
    const MISTRAL_BASE_URL =
      'https://us-central1-aiplatform.googleapis.com/v1/projects/acme-project/locations/us-central1';

    function vertexDefinition(): ByokPrivateProviderDefinition {
      return definition({
        base_url: `${VERTEX_BASE_URL}/endpoints/openapi`,
        api_kinds: ['chat_completions'],
        models: [
          {
            id: 'claude-sonnet',
            internal_id: 'claude-sonnet-5-5@default',
            context_length: 1000,
            max_completion_tokens: 100,
            base_url: VERTEX_BASE_URL,
            request_format: 'vertex-anthropic',
            api_kinds: ['messages'],
            client_provider: 'anthropic',
          },
          {
            id: 'mistral-medium',
            internal_id: 'mistral-medium-3',
            context_length: 1000,
            max_completion_tokens: 100,
            base_url: MISTRAL_BASE_URL,
            request_format: 'vertex-mistral',
          },
          {
            id: 'gemini',
            internal_id: 'google/gemini-2.5-flash',
            context_length: 1000,
            max_completion_tokens: 100,
          },
        ],
      });
    }

    async function vertexModel(id: string) {
      const privateProvider = vertexDefinition();
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = (await provider.models()).find(candidate => candidate.id === id);
      if (!model) throw new Error(`expected model ${id}`);
      return { provider, model };
    }

    it.each([
      [
        'claude-sonnet',
        false,
        `${VERTEX_BASE_URL}/publishers/anthropic/models/claude-sonnet-5-5@default:rawPredict`,
      ],
      [
        'claude-sonnet',
        true,
        `${VERTEX_BASE_URL}/publishers/anthropic/models/claude-sonnet-5-5@default:streamRawPredict`,
      ],
      [
        'mistral-medium',
        false,
        `${MISTRAL_BASE_URL}/publishers/mistralai/models/mistral-medium-3:rawPredict`,
      ],
      [
        'mistral-medium',
        true,
        `${MISTRAL_BASE_URL}/publishers/mistralai/models/mistral-medium-3:streamRawPredict`,
      ],
    ])('sends %s (stream: %s) to its rawPredict URL', async (id, stream, apiUrl) => {
      const { provider, model } = await vertexModel(id);

      await expect(
        provider.resolveUpstream({ credential: JSON.stringify(API_KEY), model, stream })
      ).resolves.toMatchObject({ apiUrl, disableUrlSuffix: true });
    });

    it('ignores the reasoning format and prompt cache key a Vertex AI model inherits', async () => {
      const privateProvider = {
        ...vertexDefinition(),
        reasoning_format: 'gemini-thought' as const,
        send_prompt_cache_key: true,
      };
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const models = await provider.models();
      const resolve = (id: string) => {
        const model = models.find(candidate => candidate.id === id);
        if (!model) throw new Error(`expected model ${id}`);
        return provider.resolveUpstream({
          credential: JSON.stringify(API_KEY),
          model,
          stream: false,
        });
      };

      await expect(resolve('claude-sonnet')).resolves.toMatchObject({ responseTransforms: null });
      await expect(resolve('mistral-medium')).resolves.toMatchObject({ responseTransforms: null });
      await expect(resolve('gemini')).resolves.toMatchObject({
        responseTransforms: 'gemini-thought',
      });

      const request = chatRequest();
      applyTrackingIds(request, { type: 'direct-byok' } as Provider, 'user-1', 'task-1');
      const mistral = models.find(model => model.id === 'mistral-medium');
      if (!mistral) throw new Error('expected model mistral-medium');
      provider.transformRequest({
        provider: { type: 'direct-byok', apiKey: 'synthetic-private-provider-key' } as Provider & {
          apiKey: string;
        },
        model: `${PROVIDER_ID}/mistral-medium`,
        request,
        originalHeaders: EmptyFraudDetectionHeaders,
        extraHeaders: {},
        userByok: null,
        kilo_user_id: 'user-1',
        organization_id: 'org-1',
        session_id: null,
        directByokModel: mistral,
      });
      expect(request.body).not.toHaveProperty('prompt_cache_key');
    });

    it('keeps the standard URL for models without a Vertex AI request format', async () => {
      const { provider, model } = await vertexModel('gemini');

      await expect(
        provider.resolveUpstream({ credential: JSON.stringify(API_KEY), model, stream: true })
      ).resolves.toMatchObject({
        apiUrl: `${VERTEX_BASE_URL}/endpoints/openapi`,
        disableUrlSuffix: false,
      });
    });

    it('applies a provider-level request format to models without their own', async () => {
      const privateProvider = definition({
        base_url: MISTRAL_BASE_URL,
        request_format: 'vertex-mistral',
        api_kinds: ['chat_completions'],
        models: [
          {
            id: 'codestral',
            internal_id: 'codestral-2',
            context_length: 1000,
            max_completion_tokens: 100,
          },
        ],
      });
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = await firstModel(privateProvider);

      await expect(
        provider.resolveUpstream({ credential: JSON.stringify(API_KEY), model, stream: false })
      ).resolves.toMatchObject({
        apiUrl: `${MISTRAL_BASE_URL}/publishers/mistralai/models/codestral-2:rawPredict`,
        disableUrlSuffix: true,
      });
    });

    it.each(['../../other', '..', '.hidden', 'claude?x', 'claude#x'])(
      'refuses the upstream id %j, which could change the path',
      async internal_id => {
        const privateProvider = {
          ...vertexDefinition(),
          models: [{ ...vertexDefinition().models[0], internal_id }],
        };
        const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
        const model = await firstModel(privateProvider);

        await expect(
          provider.resolveUpstream({ credential: JSON.stringify(API_KEY), model, stream: false })
        ).rejects.toThrow('Invalid Vertex AI model id');
      }
    );

    async function transformVertex(id: string, request: GatewayRequest) {
      const { provider, model } = await vertexModel(id);
      const gatewayProvider = { type: 'direct-byok' } as Provider;
      applyTrackingIds(request, gatewayProvider, 'user-1', 'task-1');
      const extraHeaders: Record<string, string> = {};
      // The gateway sets the upstream id before the provider transform.
      request.body.model = getDirectByokUpstreamModelId(provider, model);
      provider.transformRequest({
        provider: { ...gatewayProvider, apiKey: 'synthetic-private-provider-key' },
        // The gateway provider passes the upstream id as the model family id.
        model: getDirectByokUpstreamModelId(provider, model),
        request,
        originalHeaders: EmptyFraudDetectionHeaders,
        extraHeaders,
        userByok: null,
        kilo_user_id: 'user-1',
        organization_id: 'org-1',
        session_id: null,
        directByokModel: model,
      });
      return { body: request.body as Record<string, unknown>, extraHeaders };
    }

    it('sends Claude Messages without a model, with the Vertex AI Anthropic version', async () => {
      const { body, extraHeaders } = await transformVertex('claude-sonnet', messagesRequest());

      expect(body).not.toHaveProperty('model');
      expect(body).not.toHaveProperty('metadata');
      expect(body.anthropic_version).toBe('vertex-2023-10-16');
      expect(extraHeaders).not.toHaveProperty('anthropic-version');
      // Claude 5.5 binds thinking blocks to their prefix, which the upstream id names.
      expect(extraHeaders['anthropic-beta']).toContain('thinking-binding-controls');
    });

    it('reduces Mistral Chat Completions to the fields Mistral accepts', async () => {
      const request = chatRequest();
      if (request.kind !== 'chat_completions') throw new Error('expected Chat Completions');
      Object.assign(request.body, { max_completion_tokens: 32, seed: 7, reasoning: {} });
      const { body } = await transformVertex('mistral-medium', request);

      expect(body).toEqual({
        model: 'mistral-medium-3',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 32,
        random_seed: 7,
      });
    });
  });

  it('offers reasoning options for reasoning models, falling back to the upstream id', async () => {
    const base = definition();
    const model = await firstModel(
      definition({
        models: [{ ...base.models[0], internal_id: 'claude-sonnet-4-6', flags: ['reasoning'] }],
      })
    );

    expect(model.reasoning_options?.length).toBeGreaterThan(0);
  });
});

describe('Claude models of a private provider', () => {
  // The organization names the model freely; only the upstream id says it is Claude Sonnet 5.5.
  const claudeDefinition = (): ByokPrivateProviderDefinition =>
    definition({
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      models: [
        {
          id: 'prod-sonnet',
          internal_id: 'claude-sonnet-5-5',
          context_length: 1000,
          max_completion_tokens: 100,
        },
      ],
    });

  async function gatewayProvider(servesCatalogId: boolean) {
    const privateProvider = claudeDefinition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await firstModel(privateProvider);
    const upstream = await provider.resolveUpstream({
      credential: JSON.stringify(API_KEY),
      model,
      stream: false,
    });
    return createDirectByokGatewayProvider(provider, model, upstream, { servesCatalogId });
  }

  it('names the upstream id as the model family under a private id, and the catalog id otherwise', async () => {
    expect((await gatewayProvider(false)).modelFamilyId).toBe('claude-sonnet-5-5');
    expect(await gatewayProvider(true)).not.toHaveProperty('modelFamilyId');
  });

  it('drops thinking blocks that no longer match on standard Messages upstreams', async () => {
    const provider = await gatewayProvider(false);
    const request = messagesRequest();
    const extraHeaders: Record<string, string> = {};

    await provider.transformRequest({
      provider,
      model: `${PROVIDER_ID}/prod-sonnet`,
      request,
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders,
      userByok: null,
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      session_id: null,
    });

    expect(request.body.model).toBe('claude-sonnet-5-5');
    expect(extraHeaders['anthropic-version']).toBe('2023-06-01');
    expect(extraHeaders['anthropic-beta']).toContain('thinking-binding-controls');
  });

  it('leaves non-Claude Messages upstreams without the thinking binding', async () => {
    const { extraHeaders } = await transform(definition(), messagesRequest());

    expect(extraHeaders).not.toHaveProperty('anthropic-beta');
  });
});

describe('private provider model lists', () => {
  it('lists the models of private providers outside catalog mode like direct BYOK models', async () => {
    const base = definition();
    const bespoke = definition({
      client_provider: 'anthropic',
      models: [
        { ...base.models[0], id: 'anthropic/claude-sonnet-4.6', name: 'Sonnet', flags: ['vision'] },
      ],
    });

    const models = await getDirectByokModels([
      { providerId: PROVIDER_ID, serveCatalogModels: false, privateProvider: bespoke },
      { providerId: 'private-bbbbbbbbbb', serveCatalogModels: true, privateProvider: definition() },
    ]);

    expect(models).toEqual([
      expect.objectContaining({
        id: `${PROVIDER_ID}/anthropic/claude-sonnet-4.6`,
        name: 'Acme: Sonnet',
        architecture: expect.objectContaining({ input_modalities: ['text', 'image'] }),
        hasUserByokAvailable: true,
        isFree: false,
        opencode: expect.objectContaining({ ai_sdk_provider: 'anthropic' }),
      }),
    ]);
  });
});

describe('per-model catalog mode', () => {
  const base = definition();
  const mixed = definition({
    models: [
      { ...base.models[0], id: 'openai/gpt-5-nano', serve_catalog_models: true },
      { ...base.models[0], id: 'acme/coder', internal_id: 'coder' },
      { ...base.models[0], id: 'acme/fast', internal_id: 'fast', serve_catalog_models: false },
    ],
  });

  it('lists only the models served under their bespoke ids', async () => {
    const listed = async (serveCatalogModels: boolean) =>
      (
        await getDirectByokModels([
          { providerId: PROVIDER_ID, serveCatalogModels, privateProvider: mixed },
        ])
      ).map(model => model.id);

    await expect(listed(false)).resolves.toEqual([
      `${PROVIDER_ID}/acme/coder`,
      `${PROVIDER_ID}/acme/fast`,
    ]);
    await expect(listed(true)).resolves.toEqual([`${PROVIDER_ID}/acme/fast`]);
  });

  it('decides each model by its own setting, else the key', () => {
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, mixed);
    const decide = (serveCatalogModels: boolean, id: string) =>
      servesModelInCatalogMode({ serveCatalogModels }, provider, { id });

    expect(decide(false, 'openai/gpt-5-nano')).toBe(true);
    expect(decide(false, 'acme/coder')).toBe(false);
    expect(decide(true, 'acme/coder')).toBe(true);
    expect(decide(true, 'acme/fast')).toBe(false);
  });

  it('keeps the bespoke private providers to the models they serve under bespoke ids', async () => {
    const [provider] = getBespokeByokPrivateProviders([
      { providerId: PROVIDER_ID, serveCatalogModels: false, privateProvider: mixed },
      { providerId: 'synthetic', serveCatalogModels: false },
    ]);

    expect(provider?.id).toBe(PROVIDER_ID);
    expect((await provider?.models())?.map(model => model.id)).toEqual(['acme/coder', 'acme/fast']);
  });
});

describe('isByokPrivateModelId', () => {
  it('matches a model id under a private provider id only', () => {
    expect(isByokPrivateModelId(`${PROVIDER_ID}/acme/coder`)).toBe(true);
    expect(isByokPrivateModelId(PROVIDER_ID)).toBe(false);
    expect(isByokPrivateModelId(`${PROVIDER_ID}x`)).toBe(false);
    expect(isByokPrivateModelId('private-provider-short/acme/coder')).toBe(false);
  });
});
