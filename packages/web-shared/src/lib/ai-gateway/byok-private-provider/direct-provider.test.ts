import { describe, expect, it } from '@jest/globals';
import type {
  ByokPrivateProviderCredentials,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { getChatApiPath } from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  upstreamRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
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
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import {
  createByokPrivateProviderDirectProvider,
  InvalidByokPrivateProviderCredentialsError,
  resolveByokPrivateProviderUpstreamAuth,
} from './direct-provider';

jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account', () => ({
  getGoogleServiceAccountAccessToken: jest.fn(async () => 'vertex-access-token'),
}));

const PROVIDER_ID = 'private-a1b2c3d4e5';
const API_KEY: ByokPrivateProviderCredentials = { type: 'api_key', api_key: 'key' };
const AWS_KEYS: ByokPrivateProviderCredentials = {
  type: 'aws_bedrock',
  access_key_id: 'AKIA',
  secret_access_key: 'secret',
};
const SERVICE_ACCOUNT: ByokPrivateProviderCredentials = {
  type: 'service_account',
  project_id: 'acme-project',
  private_key_id: 'key-id',
  private_key: 'private-key',
  client_email: 'gateway@acme-project.iam.gserviceaccount.com',
  client_id: 'client-id',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
  auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
  client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/gateway',
};

type DefinitionOf<T extends ByokPrivateProviderDefinition['type']> = Extract<
  ByokPrivateProviderDefinition,
  { type: T }
>;

const MODEL_SIZE = { context_length: 1000, max_completion_tokens: 100 };

/** A standard provider that serves Chat Completions and Messages, with the plain settings. */
function definition(overrides: Partial<DefinitionOf<'standard'>> = {}): DefinitionOf<'standard'> {
  return {
    type: 'standard',
    credentials_type: 'api_key',
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions', 'messages'],
    reasoning_format: 'reasoning-content',
    send_prompt_cache_key: false,
    disable_url_suffix: false,
    send_max_completion_tokens: false,
    models: [{ id: 'acme/coder', internal_id: 'Acme Coder/v2', ...MODEL_SIZE }],
    ...overrides,
  };
}

function chatDefinition(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return definition({ api_kinds: ['chat_completions'], ...overrides });
}

function azureDefinition(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return chatDefinition({
    base_url: 'https://acme.openai.azure.com/openai/v1',
    send_max_completion_tokens: true,
    ...overrides,
  });
}

function anthropicDefinition(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return definition({
    credentials_type: 'x-api-key',
    base_url: 'https://llm.acme.example/anthropic',
    api_kinds: ['messages'],
    reasoning_format: 'reasoning-details',
    ...overrides,
  });
}

function mistralDefinition(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return chatDefinition({
    base_url: 'https://api.mistral.ai/v1',
    reasoning_format: 'mistral-thinking',
    models: [{ id: 'acme/coder', internal_id: 'mistral-small-latest', ...MODEL_SIZE }],
    ...overrides,
  });
}

function bedrockDefinition(
  overrides: Partial<DefinitionOf<'bedrock'>> = {}
): DefinitionOf<'bedrock'> {
  return {
    type: 'bedrock',
    credentials_type: 'aws_bedrock',
    name: 'Acme',
    region: 'eu-west-1',
    models: [
      {
        id: 'claude',
        internal_id: 'global.anthropic.claude-sonnet-4-6',
        endpoint: 'runtime-messages',
        ...MODEL_SIZE,
      },
      { id: 'glm', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...MODEL_SIZE },
      { id: 'gpt', internal_id: 'openai.gpt-5.5', endpoint: 'mantle-responses', ...MODEL_SIZE },
    ],
    ...overrides,
  };
}

const VERTEX_BASE_URL =
  'https://us-central1-aiplatform.googleapis.com/v1/projects/acme-project/locations/us-central1';

function vertexDefinition(overrides: Partial<DefinitionOf<'vertex'>> = {}): DefinitionOf<'vertex'> {
  return {
    type: 'vertex',
    credentials_type: 'service_account',
    name: 'Acme',
    project: 'acme-project',
    location: 'us-central1',
    models: [
      {
        id: 'claude-sonnet',
        internal_id: 'claude-sonnet-5-5@default',
        endpoint: 'raw-predict-messages',
        ...MODEL_SIZE,
      },
      {
        id: 'mistral-medium',
        internal_id: 'mistral-medium-3',
        endpoint: 'raw-predict-chat',
        ...MODEL_SIZE,
      },
      {
        id: 'gemini',
        internal_id: 'gemini-2.5-flash',
        endpoint: 'openapi-chat-and-generate-content',
        ...MODEL_SIZE,
      },
      { id: 'glm', internal_id: 'zai-org/glm-5.2-maas', endpoint: 'openapi-chat', ...MODEL_SIZE },
      { id: 'grok', internal_id: 'xai/grok-4', endpoint: 'openapi-responses', ...MODEL_SIZE },
    ],
    ...overrides,
  };
}

async function modelOf(privateProvider: ByokPrivateProviderDefinition, id?: string) {
  const models = await createByokPrivateProviderDirectProvider(
    PROVIDER_ID,
    privateProvider
  ).models();
  const model = id ? models.find(candidate => candidate.id === id) : models[0];
  if (!model) throw new Error(`expected model ${id ?? 'at all'}`);
  return model;
}

async function resolve(
  privateProvider: ByokPrivateProviderDefinition,
  credentials: ByokPrivateProviderCredentials,
  options: { id?: string; stream?: boolean } = {}
) {
  const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
  return provider.resolveUpstream({
    credential: JSON.stringify(credentials),
    model: await modelOf(privateProvider, options.id),
    stream: options.stream ?? false,
  });
}

async function transform(
  privateProvider: ByokPrivateProviderDefinition,
  request: GatewayRequest,
  id = 'acme/coder'
) {
  const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
  const gatewayProvider = { type: 'direct-byok' } as Provider;
  applyTrackingIds(request, gatewayProvider, 'user-1', 'task-1');
  const extraHeaders: Record<string, string> = {};
  provider.transformRequest({
    provider: { ...gatewayProvider, apiKey: 'synthetic-private-provider-key' },
    model: `${PROVIDER_ID}/${id}`,
    request,
    originalHeaders: EmptyFraudDetectionHeaders,
    extraHeaders,
    userByok: null,
    kilo_user_id: 'user-1',
    organization_id: 'org-1',
    session_id: null,
    directByokModel: await modelOf(privateProvider, id),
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
    const model = await modelOf(privateProvider);

    expect(getDirectByokUpstreamModelId(provider, model)).toBe('Acme Coder/v2');
    expect(getDirectByokModelChatApis(provider, model)).toEqual(['chat_completions', 'messages']);
    expect(provider.getModelChatApi?.(model)).toBe('chat_completions');
    await expect(resolve(privateProvider, API_KEY)).resolves.toEqual({
      apiUrl: 'https://llm.acme.example/v1',
      apiUrlOverrides: {},
      disableUrlSuffix: false,
      apiKey: 'key',
      apiKeyHeader: null,
      supportedChatApis: ['chat_completions', 'messages'],
      responseTransforms: 'reasoning-content',
    });
  });

  it('uses the first provider API as the client API', async () => {
    const privateProvider = chatDefinition({
      api_kinds: ['responses', 'chat_completions'],
      reasoning_format: 'reasoning-details',
    });
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);

    expect(provider.getModelChatApi?.(await modelOf(privateProvider))).toBe('responses');
    await expect(resolve(privateProvider, API_KEY)).resolves.toMatchObject({
      supportedChatApis: ['responses', 'chat_completions'],
      responseTransforms: null,
    });
  });

  it('routes and lists each model using its own ordered APIs and reasoning format', async () => {
    const privateProvider = definition({
      api_kinds: ['responses', 'chat_completions', 'messages', 'generate_content'],
      models: [
        {
          id: 'override',
          internal_id: 'upstream/override',
          ...MODEL_SIZE,
          api_kinds: ['generate_content', 'messages'],
          reasoning_format: 'reasoning',
        },
        { id: 'inherit', internal_id: 'upstream/inherit', ...MODEL_SIZE },
      ],
    });
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);

    const model = await modelOf(privateProvider, 'override');
    expect(provider.getModelChatApi?.(model)).toBe('generate_content');
    expect(getDirectByokModelChatApis(provider, model)).toEqual(['generate_content', 'messages']);
    await expect(resolve(privateProvider, API_KEY, { id: 'override' })).resolves.toMatchObject({
      supportedChatApis: ['generate_content', 'messages'],
      responseTransforms: 'reasoning',
    });
    await expect(resolve(privateProvider, API_KEY, { id: 'inherit' })).resolves.toMatchObject({
      supportedChatApis: privateProvider.api_kinds,
      responseTransforms: 'reasoning-content',
    });

    await expect(
      getDirectByokModels([{ providerId: PROVIDER_ID, serveCatalogModels: false, privateProvider }])
    ).resolves.toMatchObject([
      { id: `${PROVIDER_ID}/override`, opencode: { ai_sdk_provider: 'google' } },
      { id: `${PROVIDER_ID}/inherit`, opencode: { ai_sdk_provider: 'openai' } },
    ]);
  });

  it('serves every model of a Messages-only standard provider over Messages', async () => {
    const privateProvider = anthropicDefinition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await modelOf(privateProvider);

    expect(provider.getModelChatApi?.(model)).toBe('messages');
    expect(getDirectByokModelChatApis(provider, model)).toEqual(['messages']);
    await expect(resolve(privateProvider, { type: 'x-api-key', api_key: 'key' })).resolves.toEqual({
      apiUrl: 'https://llm.acme.example/anthropic',
      apiUrlOverrides: {},
      disableUrlSuffix: false,
      apiKey: 'key',
      apiKeyHeader: 'x-api-key',
      supportedChatApis: ['messages'],
      responseTransforms: null,
    });
  });

  it('applies the mistral-thinking format to reasoning models only', async () => {
    const privateProvider = mistralDefinition({
      models: [
        { id: 'small', internal_id: 'mistral-small-latest', ...MODEL_SIZE },
        { id: 'magistral', internal_id: 'magistral-medium', flags: ['reasoning'], ...MODEL_SIZE },
      ],
    });

    await expect(resolve(privateProvider, API_KEY, { id: 'small' })).resolves.toMatchObject({
      apiUrl: 'https://api.mistral.ai/v1',
      supportedChatApis: ['chat_completions'],
      responseTransforms: 'reasoning-content',
    });
    await expect(resolve(privateProvider, API_KEY, { id: 'magistral' })).resolves.toMatchObject({
      responseTransforms: 'mistral-thinking',
    });
  });

  it('drops the reasoning a client asks a model without the reasoning flag for under mistral-thinking', async () => {
    // Mistral then answers with thinking chunks that only the thinking format maps.
    const privateProvider = mistralDefinition({
      models: [{ id: 'small', internal_id: 'mistral-small-latest', ...MODEL_SIZE }],
    });
    const request = chatRequest();
    Object.assign(request.body, { reasoning: { effort: 'high' }, reasoning_effort: 'high' });

    const { body } = await transform(privateProvider, request, 'small');

    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['a reasoning model under mistral-thinking', 'mistral-thinking', ['reasoning']],
    ['a model without the reasoning flag under reasoning-content', 'reasoning-content', []],
  ] as const)(
    'keeps the reasoning a client asks %s for',
    async (_name, reasoning_format, flags) => {
      const privateProvider = chatDefinition({
        reasoning_format,
        models: [{ id: 'm', internal_id: 'upstream/m', flags: [...flags], ...MODEL_SIZE }],
      });
      const request = chatRequest();
      Object.assign(request.body, { reasoning: { effort: 'high' } });

      const { body } = await transform(privateProvider, request, 'm');

      expect(body.reasoning).toBeDefined();
    }
  );

  it('maps the effort mistral-thinking defaults to through the reasoning effort map', async () => {
    const privateProvider = mistralDefinition({
      reasoning_effort_map: { high: 'medium' },
      models: [
        { id: 'magistral', internal_id: 'magistral-medium', flags: ['reasoning'], ...MODEL_SIZE },
      ],
    });

    const { body } = await transform(privateProvider, chatRequest(), 'magistral');

    expect(body.reasoning_effort).toBe('medium');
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

  describe('credentials', () => {
    it.each([
      ['x-api-key', anthropicDefinition(), { type: 'x-api-key', api_key: 'key' }, 'x-api-key'],
      ['api_key', anthropicDefinition({ credentials_type: 'api_key' }), API_KEY, null],
    ] as const)('authenticates with %s', async (_type, privateProvider, credentials, header) => {
      await expect(resolve(privateProvider, credentials)).resolves.toMatchObject({
        apiKey: 'key',
        apiKeyHeader: header,
      });
    });

    it('signs AWS access keys for the region of the Bedrock provider', async () => {
      const upstream = await resolve(bedrockDefinition(), AWS_KEYS);

      expect(upstream).toMatchObject({
        apiKey: '',
        awsBedrock: { access_key_id: 'AKIA', secret_access_key: 'secret', region: 'eu-west-1' },
      });
    });

    it('ignores a region stored with AWS access keys', async () => {
      const upstream = await resolve(bedrockDefinition(), {
        ...AWS_KEYS,
        region: 'us-east-1',
      } as ByokPrivateProviderCredentials);

      expect(upstream).toMatchObject({ awsBedrock: { region: 'eu-west-1' } });
    });

    it('sends a Bedrock API key as a bearer token', async () => {
      await expect(
        resolve(bedrockDefinition({ credentials_type: 'api_key' }), API_KEY)
      ).resolves.toMatchObject({ apiKey: 'key', apiKeyHeader: null });
    });

    it('authenticates a Vertex AI provider with an access token of the service account', async () => {
      await expect(resolve(vertexDefinition(), SERVICE_ACCOUNT)).resolves.toMatchObject({
        apiKey: 'vertex-access-token',
        apiKeyHeader: null,
      });
      expect(getGoogleServiceAccountAccessToken).toHaveBeenCalledWith(SERVICE_ACCOUNT);
    });

    it('refuses AWS access keys for a connection that is not Amazon Bedrock', async () => {
      await expect(
        resolveByokPrivateProviderUpstreamAuth(AWS_KEYS, { type: 'standard' })
      ).rejects.toThrow('AWS access keys need an Amazon Bedrock region');
      await expect(
        resolveByokPrivateProviderUpstreamAuth(AWS_KEYS, { type: 'bedrock' })
      ).rejects.toThrow('AWS access keys need an Amazon Bedrock region');
    });

    it('refuses credentials that do not parse', async () => {
      const privateProvider = definition();
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = await modelOf(privateProvider);

      await expect(
        provider.resolveUpstream({ credential: 'not json', model, stream: false })
      ).rejects.toBeInstanceOf(InvalidByokPrivateProviderCredentialsError);
    });

    it.each([
      ['an x-api-key for an api_key definition', definition(), { type: 'x-api-key', api_key: 'k' }],
      ['an api_key for an x-api-key definition', anthropicDefinition(), API_KEY],
      ['AWS access keys for a standard definition', definition(), AWS_KEYS],
      ['an API key for a Bedrock definition of AWS keys', bedrockDefinition(), API_KEY],
      ['an API key for a Vertex AI definition', vertexDefinition(), API_KEY],
      ['a service account for an api_key definition', definition(), SERVICE_ACCOUNT],
    ] as const)(
      'refuses %s as invalid credentials',
      async (_name, privateProvider, credentials) => {
        await expect(resolve(privateProvider, credentials)).rejects.toBeInstanceOf(
          InvalidByokPrivateProviderCredentialsError
        );
      }
    );
  });

  it('removes the tracking ids Kilo adds', async () => {
    const { body } = await transform(definition(), chatRequest());

    expect(body).not.toHaveProperty('user');
    expect(body).not.toHaveProperty('safety_identifier');
  });

  it('sends the prompt cache key only where the private provider turns it on', async () => {
    const send = (privateProvider: ByokPrivateProviderDefinition) =>
      transform(privateProvider, chatRequest());

    expect((await send(definition())).body).not.toHaveProperty('prompt_cache_key');
    expect((await send(definition({ send_prompt_cache_key: true }))).body.prompt_cache_key).toEqual(
      expect.any(String)
    );
    expect(
      (await send(chatDefinition({ send_prompt_cache_key: true }))).body.prompt_cache_key
    ).toEqual(expect.any(String));
    for (const privateProvider of [mistralDefinition(), anthropicDefinition()]) {
      expect((await send(privateProvider)).body).not.toHaveProperty('prompt_cache_key');
    }
  });

  it('never sends a prompt cache key over Messages, where it means nothing', async () => {
    const request = messagesRequest();
    Object.assign(request.body, { prompt_cache_key: 'client-key' });

    const { body } = await transform(definition({ send_prompt_cache_key: true }), request);

    expect(body).not.toHaveProperty('prompt_cache_key');
  });

  it.each([true, false])('applies model-level request switches set to %s', async enabled => {
    const privateProvider = chatDefinition({
      send_prompt_cache_key: !enabled,
      send_max_completion_tokens: !enabled,
      models: [
        {
          id: 'acme/coder',
          internal_id: 'upstream/coder',
          ...MODEL_SIZE,
          send_prompt_cache_key: enabled,
          send_max_completion_tokens: enabled,
        },
      ],
    });
    const request = chatRequest();
    Object.assign(request.body, { max_tokens: 256 });

    const { body } = await transform(privateProvider, request);

    if (enabled) {
      expect(body).toMatchObject({
        prompt_cache_key: expect.any(String),
        max_completion_tokens: 256,
      });
      expect(body).not.toHaveProperty('max_tokens');
    } else {
      expect(body).toMatchObject({ max_tokens: 256 });
      expect(body).not.toHaveProperty('prompt_cache_key');
      expect(body).not.toHaveProperty('max_completion_tokens');
    }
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

  describe('Amazon Bedrock', () => {
    it.each([
      ['claude', 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1', 'messages', null],
      ['glm', 'https://bedrock-mantle.eu-west-1.api.aws/v1', 'chat_completions', 'reasoning'],
      ['gpt', 'https://bedrock-mantle.eu-west-1.api.aws/openai/v1', 'responses', null],
    ] as const)(
      'serves %s from its endpoint of the provider region',
      async (id, apiUrl, api, transforms) => {
        const privateProvider = bedrockDefinition();
        const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
        const model = await modelOf(privateProvider, id);

        expect(provider.getModelChatApi?.(model)).toBe(api);
        await expect(resolve(privateProvider, AWS_KEYS, { id })).resolves.toMatchObject({
          apiUrl,
          apiUrlOverrides: {},
          disableUrlSuffix: false,
          supportedChatApis: [api],
          responseTransforms: transforms,
        });
      }
    );

    it('sends the Bedrock upstream id, and applies request options to every endpoint', async () => {
      const privateProvider = bedrockDefinition({ extra_body: { temperature: 0.3 } });
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);

      expect(getDirectByokUpstreamModelId(provider, await modelOf(privateProvider, 'claude'))).toBe(
        'global.anthropic.claude-sonnet-4-6'
      );
      const { body } = await transform(privateProvider, chatRequest(), 'glm');
      expect(body.temperature).toBe(0.3);
    });
  });

  describe('Vertex AI', () => {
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
        `${VERTEX_BASE_URL}/publishers/mistralai/models/mistral-medium-3:rawPredict`,
      ],
      [
        'mistral-medium',
        true,
        `${VERTEX_BASE_URL}/publishers/mistralai/models/mistral-medium-3:streamRawPredict`,
      ],
    ])('sends %s (stream: %s) to its rawPredict URL', async (id, stream, apiUrl) => {
      await expect(
        resolve(vertexDefinition(), SERVICE_ACCOUNT, { id, stream })
      ).resolves.toMatchObject({
        apiUrl,
        apiUrlOverrides: {},
        disableUrlSuffix: true,
      });
    });

    it('serves Claude on rawPredict and Gemini on the OpenAI-compatible endpoint of one provider', async () => {
      const privateProvider = vertexDefinition();
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const claude = await modelOf(privateProvider, 'claude-sonnet');
      const gemini = await modelOf(privateProvider, 'gemini');

      expect(provider.getModelChatApi?.(claude)).toBe('messages');
      expect(provider.getModelChatApi?.(gemini)).toBe('chat_completions');
      expect(getDirectByokUpstreamModelId(provider, claude)).toBe('claude-sonnet-5-5@default');
      expect(getDirectByokUpstreamModelId(provider, gemini)).toBe('google/gemini-2.5-flash');
      await expect(
        resolve(privateProvider, SERVICE_ACCOUNT, { id: 'gemini', stream: true })
      ).resolves.toMatchObject({
        apiUrl: `${VERTEX_BASE_URL}/endpoints/openapi`,
        apiUrlOverrides: { generate_content: VERTEX_BASE_URL },
        disableUrlSuffix: false,
        apiKey: 'vertex-access-token',
        supportedChatApis: ['chat_completions', 'generate_content'],
        responseTransforms: 'gemini-thought',
      });
      await expect(
        resolve(privateProvider, SERVICE_ACCOUNT, { id: 'claude-sonnet' })
      ).resolves.toMatchObject({
        apiUrlOverrides: {},
        supportedChatApis: ['messages'],
        responseTransforms: null,
      });
    });

    it('serves Gemini over generateContent while clients keep Chat Completions', async () => {
      const privateProvider = vertexDefinition({ location: 'global' });
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const gemini = await modelOf(privateProvider, 'gemini');

      expect(getDirectByokModelChatApis(provider, gemini)).toEqual([
        'chat_completions',
        'generate_content',
      ]);
      expect(provider.getModelChatApi?.(gemini)).toBe('chat_completions');

      const request: GatewayRequest = {
        kind: 'generate_content',
        body: { model: `${PROVIDER_ID}/gemini`, contents: [], stream: false },
      };
      await transform(privateProvider, request, 'gemini');
      expect(request.body.model).toBe('publishers/google/models/gemini-2.5-flash');

      const upstream = await resolve(privateProvider, SERVICE_ACCOUNT, { id: 'gemini' });
      const url = `${upstream.apiUrlOverrides.generate_content}${getChatApiPath(request)}`;
      expect(url).toBe(
        'https://aiplatform.googleapis.com/v1/projects/acme-project/locations/global/publishers/google/models/gemini-2.5-flash:generateContent'
      );
    });

    it('leaves the model of Chat Completions requests to Gemini unchanged', async () => {
      const request = chatRequest();
      Object.assign(request.body, { model: 'google/gemini-2.5-flash' });

      const { body } = await transform(vertexDefinition(), request, 'gemini');

      expect(body.model).toBe('google/gemini-2.5-flash');
    });

    it.each([
      ['glm', 'chat_completions', 'reasoning-content', 'zai-org/glm-5.2-maas'],
      ['grok', 'responses', null, 'xai/grok-4'],
    ] as const)(
      'serves %s from the OpenAI-compatible endpoint over %s',
      async (id, api, transforms, upstreamId) => {
        const privateProvider = vertexDefinition();
        const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);

        expect(getDirectByokUpstreamModelId(provider, await modelOf(privateProvider, id))).toBe(
          upstreamId
        );
        await expect(resolve(privateProvider, SERVICE_ACCOUNT, { id })).resolves.toMatchObject({
          apiUrl: `${VERTEX_BASE_URL}/endpoints/openapi`,
          supportedChatApis: [api],
          responseTransforms: transforms,
        });
      }
    );

    it('uses the host of the global location', async () => {
      const privateProvider = vertexDefinition({ location: 'global' });

      await expect(
        resolve(privateProvider, SERVICE_ACCOUNT, { id: 'claude-sonnet' })
      ).resolves.toMatchObject({
        apiUrl:
          'https://aiplatform.googleapis.com/v1/projects/acme-project/locations/global/publishers/anthropic/models/claude-sonnet-5-5@default:rawPredict',
      });
    });

    it('applies request options to Vertex AI models', async () => {
      const base = vertexDefinition();
      const privateProvider = vertexDefinition({
        models: [
          {
            ...base.models[0],
            extra_headers: { 'x-goog-user-project': 'billing-project' },
            extra_body: { temperature: 0.3 },
          },
        ],
      });
      const request = messagesRequest();
      const { body, extraHeaders } = await transform(privateProvider, request, 'claude-sonnet');

      expect(body).toMatchObject({ temperature: 0.3, anthropic_version: 'vertex-2023-10-16' });
      expect(body).not.toHaveProperty('model');
      expect(extraHeaders['x-goog-user-project']).toBe('billing-project');
    });

    it('never sends the prompt cache key', async () => {
      const { body } = await transform(vertexDefinition(), chatRequest(), 'mistral-medium');

      expect(body).not.toHaveProperty('prompt_cache_key');
    });

    it.each(['../../other', '..', '.hidden', 'claude?x', 'claude#x'])(
      'refuses the upstream id %j, which could change the path',
      async internal_id => {
        const base = vertexDefinition();
        const privateProvider = vertexDefinition({
          models: [{ ...base.models[0], internal_id }],
        });

        await expect(resolve(privateProvider, SERVICE_ACCOUNT)).rejects.toThrow(
          'Invalid Vertex AI model id'
        );
      }
    );

    async function transformVertex(id: string, request: GatewayRequest) {
      const privateProvider = vertexDefinition();
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = await modelOf(privateProvider, id);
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

    it('keeps the Gemini model id with its publisher in the request body', async () => {
      const { body } = await transformVertex('gemini', chatRequest());

      expect(body.model).toBe('google/gemini-2.5-flash');
    });
  });

  it('offers reasoning options for reasoning models, falling back to the upstream id', async () => {
    const base = definition();
    const model = await modelOf(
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
    const declared = await modelOf(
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
  it('inserts the API path before the query of a base URL', async () => {
    const upstream = await resolve(
      azureDefinition({ base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview' }),
      API_KEY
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

  it('uses the base URL as the full request URL of a standard provider that turns the API path off', async () => {
    const base_url =
      'https://acme.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-04-01';
    const upstream = await resolve(
      definition({ base_url, api_kinds: ['chat_completions'], disable_url_suffix: true }),
      API_KEY
    );

    expect(upstream).toMatchObject({
      apiUrl: base_url,
      apiUrlOverrides: {},
      disableUrlSuffix: true,
    });
  });

  describe('Gemini generateContent of a standard provider', () => {
    const BASE_URL = 'https://llm.acme.example/v1beta';
    const geminiDefinition = (overrides: Partial<DefinitionOf<'standard'>> = {}) =>
      definition({
        base_url: BASE_URL,
        api_kinds: ['chat_completions', 'generate_content'],
        send_prompt_cache_key: true,
        ...overrides,
      });
    const generateContentRequest = (): GatewayRequest => ({
      kind: 'generate_content',
      body: { model: `${PROVIDER_ID}/acme/coder`, contents: [], stream: false },
    });

    it('serves generateContent as a secondary API', async () => {
      const privateProvider = geminiDefinition();
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = await modelOf(privateProvider);

      expect(getDirectByokModelChatApis(provider, model)).toEqual([
        'chat_completions',
        'generate_content',
      ]);
      expect(provider.getModelChatApi?.(model)).toBe('chat_completions');
      await expect(resolve(privateProvider, API_KEY)).resolves.toMatchObject({
        apiUrl: BASE_URL,
        apiUrlOverrides: { generate_content: BASE_URL },
        disableUrlSuffix: false,
        supportedChatApis: ['chat_completions', 'generate_content'],
      });
    });

    it.each([
      ['gemini-2.5-flash', `${BASE_URL}/models/gemini-2.5-flash:generateContent`],
      [
        'publishers/google/models/gemini-2.5-flash',
        `${BASE_URL}/publishers/google/models/gemini-2.5-flash:generateContent`,
      ],
    ])('sends the model %s to its generateContent URL', async (internal_id, expectedUrl) => {
      const privateProvider = geminiDefinition({
        models: [{ id: 'acme/coder', internal_id, ...MODEL_SIZE }],
      });
      const request = generateContentRequest();

      await transform(privateProvider, request);
      expect(request.body.model).toBe(internal_id);

      const upstream = await resolve(privateProvider, API_KEY);
      expect(`${upstream.apiUrlOverrides.generate_content}${getChatApiPath(request)}`).toBe(
        expectedUrl
      );
    });

    it('never sends a prompt cache key over generateContent', async () => {
      const request = generateContentRequest();
      Object.assign(request.body, { prompt_cache_key: 'client-key' });

      const { body } = await transform(geminiDefinition({ send_prompt_cache_key: true }), request);

      expect(body).not.toHaveProperty('prompt_cache_key');
    });

    it('keeps sending the prompt cache key over Chat Completions', async () => {
      const { body } = await transform(
        geminiDefinition({ send_prompt_cache_key: true }),
        chatRequest()
      );

      expect(body.prompt_cache_key).toEqual(expect.any(String));
    });

    it('leaves the model of Chat Completions requests unchanged', async () => {
      const request = chatRequest();
      Object.assign(request.body, { model: 'google/gemini-2.5-flash' });

      const { body } = await transform(geminiDefinition(), request);

      expect(body.model).toBe('google/gemini-2.5-flash');
    });

    it.each([
      [false, 'models/fixed:streamGenerateContent', 'models/fixed:generateContent'],
      [true, 'models/fixed:generateContent', 'models/fixed:streamGenerateContent?alt=sse'],
      [true, 'custom-endpoint', 'custom-endpoint?alt=sse'],
    ] as const)('uses the Gemini method for stream=%s at %s', async (stream, path, expected) => {
      const base_url = `${BASE_URL}/${path}`;
      const privateProvider = geminiDefinition({
        base_url,
        api_kinds: ['generate_content'],
        disable_url_suffix: true,
      });
      const directByok = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const model = await modelOf(privateProvider);
      const upstream = await resolve(privateProvider, API_KEY, { stream });
      const provider = createDirectByokGatewayProvider(directByok, model, upstream);
      const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));

      try {
        const result = await upstreamRequest({
          request: { kind: 'generate_content', body: { model: model.id, stream, contents } },
          search: '?fields=untrusted',
          method: 'POST',
          extraHeaders: {},
          provider,
          reasoningEffort: null,
          durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        });

        expect(result.type).toBe('success');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith(
          `${BASE_URL}/${expected}`,
          expect.objectContaining({ body: JSON.stringify({ contents }) })
        );
      } finally {
        fetch.mockRestore();
      }
    });
  });

  it('does not use the base URL of another type as a full request URL', async () => {
    const upstream = await resolve(
      chatDefinition({ base_url: 'https://llm.acme.example/v1' }),
      API_KEY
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
          'OpenAI-Project': 'proj-1',
        },
      }),
      messagesRequest()
    );

    expect(extraHeaders).toEqual({
      'openai-organization': 'org-1',
      'anthropic-version': '2024-01-01',
      'openai-project': 'proj-1',
    });
  });

  it.each(['anthropic-beta', 'x-anthropic-beta'])(
    'adds configured %s flags to the ones the gateway set',
    async header => {
      const privateProvider = definition({ extra_headers: { [header]: 'context-1m' } });
      const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
      const extraHeaders: Record<string, string> = { [header]: 'gateway-flag' };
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
        directByokModel: await modelOf(privateProvider),
      });

      expect(extraHeaders).toEqual({ [header]: 'gateway-flag,context-1m' });
    }
  );

  it('sends custom metadata but skips reserved headers even from an unvalidated definition', async () => {
    const { extraHeaders } = await transform(
      definition({
        extra_headers: {
          Authorization: 'Bearer stolen',
          'x-api-key': 'stolen',
          'x-title': 'Acme',
          Host: 'other.example.com',
          'Content-Length': '123',
          'X-Deployment': 'blue',
          'HTTP-Referer': 'https://example.com',
          'openai-project': 'ok',
        },
      }),
      chatRequest()
    );

    expect(extraHeaders).toEqual({ 'openai-project': 'ok', 'x-deployment': 'blue' });
  });

  it("uses a model's headers instead of the private provider's", async () => {
    const { extraHeaders } = await transform(
      definition({
        extra_headers: { 'openai-organization': 'provider', 'openai-project': 'p' },
        models: [{ ...base.models[0], extra_headers: { 'openai-organization': 'model' } }],
      }),
      chatRequest()
    );

    expect(extraHeaders).toEqual({ 'openai-organization': 'model' });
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

describe('Claude models of a private provider', () => {
  // The organization names the model freely; only the upstream id says it is Claude Sonnet 5.5.
  const claudeDefinition = () =>
    anthropicDefinition({
      models: [{ id: 'prod-sonnet', internal_id: 'claude-sonnet-5-5', ...MODEL_SIZE }],
    });

  async function gatewayProvider(servesCatalogId: boolean) {
    const privateProvider = claudeDefinition();
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await modelOf(privateProvider);
    const upstream = await resolve(privateProvider, { type: 'x-api-key', api_key: 'key' });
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

describe('max_tokens of Chat Completions requests to a private provider', () => {
  const MODEL_ID = 'prod-chat';

  type Case = {
    privateProvider: ByokPrivateProviderDefinition;
    credentials: ByokPrivateProviderCredentials;
  };

  function withInternalId(
    internalId: string
  ): Record<'standard' | 'renaming' | 'bedrock' | 'vertex', Case> {
    const model = { id: MODEL_ID, internal_id: internalId, ...MODEL_SIZE };
    return {
      standard: { privateProvider: definition({ models: [model] }), credentials: API_KEY },
      renaming: {
        privateProvider: definition({ send_max_completion_tokens: true, models: [model] }),
        credentials: API_KEY,
      },
      bedrock: {
        privateProvider: bedrockDefinition({ models: [{ ...model, endpoint: 'mantle-chat' }] }),
        credentials: AWS_KEYS,
      },
      vertex: {
        privateProvider: vertexDefinition({ models: [{ ...model, endpoint: 'openapi-chat' }] }),
        credentials: SERVICE_ACCOUNT,
      },
    };
  }

  async function chatBody({ privateProvider, credentials }: Case, body: Record<string, unknown>) {
    const provider = createByokPrivateProviderDirectProvider(PROVIDER_ID, privateProvider);
    const model = await modelOf(privateProvider);
    const upstream = await resolve(privateProvider, credentials);
    const gatewayProvider = createDirectByokGatewayProvider(provider, model, upstream);
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: `${PROVIDER_ID}/${MODEL_ID}`, messages: [], ...body },
    };
    await gatewayProvider.transformRequest({
      provider: gatewayProvider,
      model: `${PROVIDER_ID}/${MODEL_ID}`,
      request,
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders: {},
      userByok: null,
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      session_id: null,
    });
    return request.body;
  }

  // OpenAI and Azure reject `max_tokens` for reasoning models: "Use 'max_completion_tokens' instead".
  // The provider's send_max_completion_tokens decides this, whatever the model is called.
  it('sends max_tokens as max_completion_tokens when the provider says so, whatever the model id', async () => {
    for (const internalId of ['gpt-5.4-nano', 'openai/gpt-oss-120b', 'Acme Coder/v2']) {
      const body = await chatBody(withInternalId(internalId).renaming, { max_tokens: 256 });

      expect(body).toMatchObject({ max_completion_tokens: 256 });
      expect(body).not.toHaveProperty('max_tokens');
    }
  });

  it('keeps a max_completion_tokens the client set', async () => {
    const body = await chatBody(withInternalId('gpt-5.4-nano').renaming, {
      max_tokens: 256,
      max_completion_tokens: 64,
    });

    expect(body).toMatchObject({ max_completion_tokens: 64 });
    expect(body).not.toHaveProperty('max_tokens');
  });

  // Open-weight servers and Mistral's API take max_tokens, even for models named like OpenAI's.
  it.each(['standard', 'bedrock', 'vertex'] as const)(
    'keeps max_tokens of a %s provider that does not rename it, even for an OpenAI model id',
    async type => {
      for (const internalId of ['gpt-5.4-nano', 'openai/gpt-6.2-sol', 'Acme Coder/v2']) {
        const body = await chatBody(withInternalId(internalId)[type], { max_tokens: 256 });

        expect(body).toMatchObject({ max_tokens: 256 });
        expect(body).not.toHaveProperty('max_completion_tokens');
      }
    }
  );

  it('leaves the max_tokens of Messages requests alone', async () => {
    const { body } = await transform(
      chatDefinition({ send_max_completion_tokens: true }),
      messagesRequest()
    );

    expect(body).toMatchObject({ max_tokens: 16 });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

describe('private provider model lists', () => {
  it('lists the models of private providers outside catalog mode like direct BYOK models', async () => {
    const base = anthropicDefinition();
    const bespoke = anthropicDefinition({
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
