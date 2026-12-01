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

  it('offers reasoning options for reasoning models, falling back to the upstream id', async () => {
    const base = definition();
    const model = await firstModel(
      definition({
        models: [{ ...base.models[0], internal_id: 'claude-sonnet-4-6', flags: ['reasoning'] }],
      })
    );

    expect(model.reasoning_options?.length).toBeGreaterThan(0);
  });

  it("uses a model's declared reasoning options instead of the guess", async () => {
    const base = definition();
    const reasoning_options = [
      { type: 'effort' as const, values: ['low' as const, 'high' as const] },
    ];
    const declared = await firstModel(
      definition({
        models: [
          {
            ...base.models[0],
            internal_id: 'claude-sonnet-4-6',
            flags: ['reasoning'],
            reasoning_options,
          },
        ],
      })
    );
    expect(declared.reasoning_options).toEqual(reasoning_options);
  });
});

describe('private provider request URLs', () => {
  async function upstreamOf(privateProvider: ByokPrivateProviderDefinition) {
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    return provider.resolveUpstream({
      credential: JSON.stringify(API_KEY),
      model: await firstModel(privateProvider),
      stream: false,
    });
  }

  it('inserts the API path before the query of a base URL', async () => {
    const upstream = await upstreamOf(
      definition({ base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview' })
    );

    expect(upstream).toMatchObject({
      apiUrl: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
      apiUrlOverrides: {
        chat_completions:
          'https://acme.openai.azure.com/openai/v1/chat/completions?api-version=preview',
        messages: 'https://acme.openai.azure.com/openai/v1/messages?api-version=preview',
        responses: 'https://acme.openai.azure.com/openai/v1/responses?api-version=preview',
      },
      // The overrides are complete URLs; the gateway merges the client's query into them.
      disableUrlSuffix: true,
    });
  });

  it('uses the base URL as the full request URL when the API path is turned off', async () => {
    const base_url =
      'https://acme.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-04-01';
    const upstream = await upstreamOf(
      definition({ base_url, api_kinds: ['chat_completions'], disable_url_suffix: true })
    );

    expect(upstream).toMatchObject({
      apiUrl: base_url,
      apiUrlOverrides: {},
      disableUrlSuffix: true,
    });
  });

  it('lets a model turn the full request URL off', async () => {
    const base = definition();
    const upstream = await upstreamOf(
      definition({
        disable_url_suffix: true,
        api_kinds: ['chat_completions'],
        models: [{ ...base.models[0], disable_url_suffix: false }],
      })
    );

    expect(upstream).toMatchObject({ apiUrlOverrides: {}, disableUrlSuffix: false });
  });
});

describe('private provider request options', () => {
  const base = definition();

  it('sets the configured headers in lowercase, replacing gateway headers of the same name', async () => {
    const { extraHeaders } = await transform(
      definition({
        extra_headers: {
          'OpenAI-Organization': 'org-1',
          'Anthropic-Version': '2024-01-01',
          'X-Title': 'Acme',
        },
      }),
      messagesRequest()
    );

    expect(extraHeaders).toEqual({
      'openai-organization': 'org-1',
      'anthropic-version': '2024-01-01',
      'x-title': 'Acme',
    });
  });

  it('adds configured anthropic-beta flags to the ones the gateway set', async () => {
    const privateProvider = definition({ extra_headers: { 'anthropic-beta': 'context-1m' } });
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const extraHeaders: Record<string, string> = { 'anthropic-beta': 'gateway-flag' };
    provider.transformRequest({
      provider: { type: 'direct-byok', apiKey: 'k' } as Provider & { apiKey: string },
      model: `${PROVIDER_ID}/acme/coder`,
      request: chatRequest(),
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders,
      userByok: null,
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      session_id: null,
      directByokModel: await firstModel(privateProvider),
    });

    expect(extraHeaders['anthropic-beta']).toBe('gateway-flag,context-1m');
    // Only the configured header name is sent.
    expect(extraHeaders).not.toHaveProperty('x-anthropic-beta');
  });

  it('never sets a header outside the allow-list, even from an unvalidated definition', async () => {
    const { extraHeaders } = await transform(
      definition({
        extra_headers: { Authorization: 'Bearer stolen', 'x-api-key': 'stolen', 'x-title': 'ok' },
      }),
      chatRequest()
    );

    expect(extraHeaders).toEqual({ 'x-title': 'ok' });
  });

  it("uses a model's headers instead of the private provider's", async () => {
    const { extraHeaders } = await transform(
      definition({
        extra_headers: { 'x-title': 'provider', 'openai-project': 'p' },
        models: [{ ...base.models[0], extra_headers: { 'x-title': 'model' } }],
      }),
      chatRequest()
    );

    expect(extraHeaders).toEqual({ 'x-title': 'model' });
  });

  it('removes paths, then merges extra body fields', async () => {
    const request = chatRequest();
    if (request.kind !== 'chat_completions') throw new Error('expected Chat Completions');
    request.body.tools = [
      { type: 'function', function: { name: 'a', strict: true, parameters: {} } },
      { type: 'function', function: { name: 'b', strict: false, parameters: {} } },
    ];
    request.body.temperature = 1;
    const { body } = await transform(
      definition({
        remove_from_body: ['tools.*.function.strict', 'temperature'],
        extra_body: { temperature: 0.2, provider: { order: ['acme'] } },
      }),
      request
    );

    expect(body.tools).toEqual([
      { type: 'function', function: { name: 'a', parameters: {} } },
      { type: 'function', function: { name: 'b', parameters: {} } },
    ]);
    expect(body.temperature).toBe(0.2);
    expect(body.provider).toEqual({ order: ['acme'] });
  });

  it('removes the tracking ids after merging, so extra body fields cannot add them back', async () => {
    const { body } = await transform(
      definition({
        // Bypasses the schema, which rejects these fields.
        extra_body: {
          user: 'x',
          safety_identifier: 'x',
          session_id: 'x',
          prompt_cache_key: 'x',
          metadata: { user_id: 'x', team: 'core' },
        },
      }),
      chatRequest()
    );

    expect(body).not.toHaveProperty('user');
    expect(body).not.toHaveProperty('safety_identifier');
    expect(body).not.toHaveProperty('session_id');
    expect(body).not.toHaveProperty('prompt_cache_key');
    expect(body.metadata).toEqual({ team: 'core' });
  });

  it('merges a copy, so later transforms never change the definition', async () => {
    const privateProvider = definition({ extra_body: { provider: { order: ['acme'] } } });
    const { body } = await transform(privateProvider, chatRequest());
    (body.provider as { order: string[] }).order.push('mutated');

    expect(privateProvider.extra_body).toEqual({ provider: { order: ['acme'] } });
  });

  it("uses a model's body options instead of the private provider's", async () => {
    const { body } = await transform(
      definition({
        extra_body: { temperature: 0.2 },
        models: [{ ...base.models[0], extra_body: { top_p: 0.5 } }],
      }),
      chatRequest()
    );

    expect(body).not.toHaveProperty('temperature');
    expect(body.top_p).toBe(0.5);
  });

  it('maps reasoning efforts for each API', async () => {
    const map = definition({ reasoning_effort_map: { xhigh: 'high' } });
    const chat = chatRequest();
    if (chat.kind !== 'chat_completions') throw new Error('expected Chat Completions');
    chat.body.reasoning = { effort: 'xhigh' };
    expect((await transform(map, chat)).body.reasoning).toEqual({ effort: 'high' });

    const messages = messagesRequest();
    (messages.body as Record<string, unknown>).output_config = { effort: 'xhigh' };
    expect((await transform(map, messages)).body.output_config).toEqual({ effort: 'high' });

    const modelMap = definition({
      reasoning_effort_map: { xhigh: 'high' },
      models: [{ ...base.models[0], reasoning_effort_map: { xhigh: 'medium' } }],
    });
    const chat2 = chatRequest();
    if (chat2.kind !== 'chat_completions') throw new Error('expected Chat Completions');
    chat2.body.reasoning = { effort: 'xhigh' };
    expect((await transform(modelMap, chat2)).body.reasoning).toEqual({ effort: 'medium' });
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
