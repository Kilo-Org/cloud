import { describe, expect, it } from '@jest/globals';
import {
  ByokPrivateProviderConnectionSchema,
  type ByokPrivateModel,
  type ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import {
  getByokPrivateModelRoute,
  getByokPrivateProviderBaseUrls,
  getByokPrivateProviderModelsUrl,
  getVertexLocationBaseUrl,
  getVertexOpenApiBaseUrl,
} from './route';

type DefinitionOf<T extends ByokPrivateProviderDefinition['type']> = Extract<
  ByokPrivateProviderDefinition,
  { type: T }
>;

const SIZE = { context_length: 1000, max_completion_tokens: 100 };
const standardFields: Pick<
  DefinitionOf<'openai-compatible'>,
  'base_url' | 'api_kinds' | 'client_api' | 'reasoning_format' | 'send_prompt_cache_key'
> = {
  base_url: 'https://llm.acme.example/v1',
  api_kinds: ['chat_completions', 'responses'],
  client_api: 'responses',
  reasoning_format: 'reasoning-content',
  send_prompt_cache_key: true,
};

function openAi(overrides: Partial<DefinitionOf<'openai-compatible'>> = {}) {
  return {
    type: 'openai-compatible',
    credentials_type: 'api_key',
    name: 'Acme',
    ...standardFields,
    models: [{ id: 'm', internal_id: 'upstream/m', ...SIZE }],
    ...overrides,
  } satisfies DefinitionOf<'openai-compatible'>;
}

function azure(overrides: Partial<DefinitionOf<'azure'>> = {}) {
  return {
    ...openAi(),
    type: 'azure',
    credentials_type: 'api_key',
    base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
    reasoning_format: 'reasoning-details',
    ...overrides,
  } satisfies DefinitionOf<'azure'>;
}

function custom(overrides: Partial<DefinitionOf<'custom'>> = {}) {
  return {
    ...openAi(),
    type: 'custom',
    disable_url_suffix: false,
    ...overrides,
  } satisfies DefinitionOf<'custom'>;
}

function anthropic(overrides: Partial<DefinitionOf<'anthropic-compatible'>> = {}) {
  return {
    type: 'anthropic-compatible',
    credentials_type: 'x-api-key',
    name: 'Acme',
    base_url: 'https://llm.acme.example/anthropic',
    models: [{ id: 'm', internal_id: 'claude-x', ...SIZE }],
    ...overrides,
  } satisfies DefinitionOf<'anthropic-compatible'>;
}

function mistral(overrides: Partial<DefinitionOf<'mistral'>> = {}) {
  return {
    type: 'mistral',
    credentials_type: 'api_key',
    name: 'Acme',
    base_url: 'https://api.mistral.ai/v1',
    models: [{ id: 'm', internal_id: 'mistral-small-latest', ...SIZE }],
    ...overrides,
  } satisfies DefinitionOf<'mistral'>;
}

function bedrock(models: DefinitionOf<'bedrock'>['models']): DefinitionOf<'bedrock'> {
  return {
    type: 'bedrock',
    credentials_type: 'aws_bedrock',
    name: 'Acme',
    region: 'eu-west-1',
    models,
  };
}

function vertex(
  models: DefinitionOf<'vertex'>['models'],
  overrides: Partial<DefinitionOf<'vertex'>> = {}
): DefinitionOf<'vertex'> {
  return {
    type: 'vertex',
    credentials_type: 'service_account',
    name: 'Acme',
    project: 'my-project',
    location: 'us-central1',
    models,
    ...overrides,
  };
}

function routeOf(definition: ByokPrivateProviderDefinition, index = 0) {
  const model = definition.models[index];
  if (!model) throw new Error('expected a model');
  return getByokPrivateModelRoute(definition, model);
}

describe('getByokPrivateModelRoute', () => {
  describe('providers on the standard request format', () => {
    it('routes an OpenAI-compatible provider to its base URL with its settings', () => {
      expect(routeOf(openAi())).toMatchObject({
        baseUrl: 'https://llm.acme.example/v1',
        requestFormat: 'standard',
        apiKinds: ['chat_completions', 'responses'],
        clientApiKind: 'responses',
        upstreamModelId: 'upstream/m',
        responseTransforms: 'reasoning-content',
        sendPromptCacheKey: true,
        renameMaxTokens: true,
      });
    });

    it('routes an Azure provider like an OpenAI-compatible one', () => {
      expect(routeOf(azure())).toMatchObject({
        baseUrl: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
        requestFormat: 'standard',
        apiKinds: ['chat_completions', 'responses'],
        clientApiKind: 'responses',
        upstreamModelId: 'upstream/m',
        responseTransforms: null,
        renameMaxTokens: true,
      });
    });

    it('routes a custom provider with every setting, and without renaming max_tokens', () => {
      expect(routeOf(custom())).toMatchObject({
        baseUrl: 'https://llm.acme.example/v1',
        requestFormat: 'standard',
        apiKinds: ['chat_completions', 'responses'],
        clientApiKind: 'responses',
        responseTransforms: 'reasoning-content',
        sendPromptCacheKey: true,
        renameMaxTokens: false,
      });
    });

    it('sends a custom provider that turns the API path off to its full request URL', () => {
      expect(routeOf(custom({ disable_url_suffix: true, api_kinds: ['responses'] }))).toMatchObject(
        { requestFormat: 'full-url', baseUrl: 'https://llm.acme.example/v1' }
      );
    });

    it.each([
      ['reasoning-details', null],
      ['reasoning-content', 'reasoning-content'],
      ['reasoning', 'reasoning'],
      ['gemini-thought', 'gemini-thought'],
    ] as const)('maps the reasoning format %s to the transform %s', (format, transform) => {
      expect(routeOf(openAi({ reasoning_format: format })).responseTransforms).toBe(transform);
    });

    it('routes an Anthropic-compatible provider over Messages without a prompt cache key', () => {
      expect(routeOf(anthropic())).toEqual(
        expect.objectContaining({
          baseUrl: 'https://llm.acme.example/anthropic',
          requestFormat: 'standard',
          apiKinds: ['messages'],
          clientApiKind: 'messages',
          upstreamModelId: 'claude-x',
          responseTransforms: null,
          sendPromptCacheKey: false,
          renameMaxTokens: false,
        })
      );
    });

    it('routes a Mistral provider over Chat Completions', () => {
      expect(routeOf(mistral())).toMatchObject({
        baseUrl: 'https://api.mistral.ai/v1',
        requestFormat: 'standard',
        apiKinds: ['chat_completions'],
        clientApiKind: 'chat_completions',
        upstreamModelId: 'mistral-small-latest',
        sendPromptCacheKey: false,
        renameMaxTokens: false,
      });
    });

    it('turns Mistral thinking on for reasoning models only', () => {
      const definition = mistral({
        models: [
          { id: 'plain', internal_id: 'mistral-small-latest', ...SIZE },
          { id: 'thinking', internal_id: 'magistral-medium', flags: ['reasoning'], ...SIZE },
          { id: 'vision', internal_id: 'pixtral', flags: ['vision'], ...SIZE },
        ],
      });

      expect(routeOf(definition, 0).responseTransforms).toBe('reasoning-content');
      expect(routeOf(definition, 1).responseTransforms).toBe('mistral-thinking');
      expect(routeOf(definition, 2).responseTransforms).toBe('reasoning-content');
    });
  });

  describe('Amazon Bedrock', () => {
    it.each([
      {
        endpoint: 'runtime-anthropic',
        id: 'global.anthropic.claude-sonnet-4-6',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
        api: 'messages',
        responseTransforms: null,
      },
      {
        endpoint: 'mantle-chat',
        id: 'zai.glm-5',
        baseUrl: 'https://bedrock-mantle.eu-west-1.api.aws/v1',
        api: 'chat_completions',
        responseTransforms: 'reasoning',
      },
      {
        endpoint: 'mantle-openai',
        id: 'openai.gpt-5.5',
        baseUrl: 'https://bedrock-mantle.eu-west-1.api.aws/openai/v1',
        api: 'responses',
        responseTransforms: null,
      },
      {
        endpoint: 'runtime-openai',
        id: 'global.zai.glm-5.3',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
        api: 'chat_completions',
        responseTransforms: 'reasoning',
      },
      {
        endpoint: 'runtime-openai',
        id: 'global.moonshotai.kimi-k3',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
        api: 'chat_completions',
        responseTransforms: 'reasoning-content',
      },
      {
        endpoint: 'runtime-responses',
        id: 'global.xai.grok-4.7',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
        api: 'responses',
        responseTransforms: null,
      },
    ] as const)('serves $id on $endpoint', ({ endpoint, id, baseUrl, api, responseTransforms }) => {
      const definition = bedrock([{ id: 'm', internal_id: id, endpoint, ...SIZE }]);

      expect(routeOf(definition)).toMatchObject({
        baseUrl,
        requestFormat: 'standard',
        apiKinds: [api],
        clientApiKind: api,
        upstreamModelId: id,
        responseTransforms,
        sendPromptCacheKey: false,
        renameMaxTokens: false,
      });
    });

    it('serves models of different endpoints from one provider', () => {
      const definition = bedrock([
        { id: 'a', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE },
        {
          id: 'b',
          internal_id: 'global.anthropic.claude-sonnet-4-6',
          endpoint: 'runtime-anthropic',
          ...SIZE,
        },
      ]);

      expect(routeOf(definition, 0).baseUrl).toBe('https://bedrock-mantle.eu-west-1.api.aws/v1');
      expect(routeOf(definition, 1).baseUrl).toBe(
        'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1'
      );
    });
  });

  describe('Vertex AI', () => {
    const OPENAPI =
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi';
    const LOCATION =
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1';

    it.each([
      {
        family: 'gemini',
        internalId: 'gemini-3.5-flash',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        api: 'chat_completions',
        upstreamModelId: 'google/gemini-3.5-flash',
        responseTransforms: 'gemini-thought',
      },
      {
        family: 'gemini',
        internalId: 'google/gemini-3.5-flash',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        api: 'chat_completions',
        upstreamModelId: 'google/gemini-3.5-flash',
        responseTransforms: 'gemini-thought',
      },
      {
        family: 'other',
        internalId: 'zai-org/glm-5.2-maas',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        api: 'chat_completions',
        upstreamModelId: 'zai-org/glm-5.2-maas',
        responseTransforms: 'reasoning-content',
      },
      {
        family: 'other-responses',
        internalId: 'xai/grok-4',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        api: 'responses',
        upstreamModelId: 'xai/grok-4',
        responseTransforms: null,
      },
      {
        family: 'claude',
        internalId: 'claude-sonnet-5-5@default',
        baseUrl: LOCATION,
        requestFormat: 'vertex-anthropic',
        api: 'messages',
        upstreamModelId: 'claude-sonnet-5-5@default',
        responseTransforms: null,
      },
      {
        family: 'mistral',
        internalId: 'mistral-medium-3',
        baseUrl: LOCATION,
        requestFormat: 'vertex-mistral',
        api: 'chat_completions',
        upstreamModelId: 'mistral-medium-3',
        responseTransforms: null,
      },
    ] as const)(
      'serves a $family model $internalId',
      ({
        family,
        internalId,
        baseUrl,
        requestFormat,
        api,
        upstreamModelId,
        responseTransforms,
      }) => {
        const definition = vertex([{ id: 'm', internal_id: internalId, family, ...SIZE }]);

        expect(routeOf(definition)).toMatchObject({
          baseUrl,
          requestFormat,
          apiKinds: [api],
          clientApiKind: api,
          upstreamModelId,
          responseTransforms,
          sendPromptCacheKey: false,
          renameMaxTokens: false,
        });
      }
    );

    it('serves Claude and Gemini from one provider on different URLs', () => {
      const definition = vertex([
        { id: 'claude', internal_id: 'claude-sonnet-5-5@default', family: 'claude', ...SIZE },
        { id: 'gemini', internal_id: 'gemini-3.5-flash', family: 'gemini', ...SIZE },
      ]);

      expect(routeOf(definition, 0).baseUrl).toBe(LOCATION);
      expect(routeOf(definition, 1).baseUrl).toBe(OPENAPI);
    });

    it('builds the URLs of a location and of the global location', () => {
      expect(getVertexLocationBaseUrl('my-project', 'us-central1')).toBe(LOCATION);
      expect(getVertexOpenApiBaseUrl('my-project', 'us-central1')).toBe(OPENAPI);
      expect(getVertexLocationBaseUrl('my-project', 'global')).toBe(
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global'
      );
      expect(getVertexOpenApiBaseUrl('my-project', 'global')).toBe(
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi'
      );
    });
  });

  describe('request options', () => {
    const model = (overrides: Partial<ByokPrivateModel> = {}): ByokPrivateModel => ({
      id: 'm',
      internal_id: 'upstream/m',
      ...SIZE,
      ...overrides,
    });

    it("takes the provider's options for a model without its own", () => {
      const definition = custom({
        extra_headers: { 'x-title': 'provider' },
        extra_body: { temperature: 0.2 },
        remove_from_body: ['stream_options'],
        reasoning_effort_map: { xhigh: 'high' },
        models: [model()],
      });

      expect(routeOf(definition)).toMatchObject({
        extraHeaders: { 'x-title': 'provider' },
        extraBody: { temperature: 0.2 },
        removeFromBody: ['stream_options'],
        reasoningEffortMap: { xhigh: 'high' },
      });
    });

    it("replaces the provider's options with the model's", () => {
      const definition = custom({
        extra_headers: { 'x-title': 'provider' },
        extra_body: { temperature: 0.2 },
        remove_from_body: ['stream_options'],
        reasoning_effort_map: { xhigh: 'high' },
        models: [
          model({
            extra_headers: { 'x-title': 'model' },
            extra_body: { top_p: 0.5 },
            remove_from_body: ['usage'],
            reasoning_effort_map: { xhigh: 'medium' },
          }),
        ],
      });

      expect(routeOf(definition)).toMatchObject({
        extraHeaders: { 'x-title': 'model' },
        extraBody: { top_p: 0.5 },
        removeFromBody: ['usage'],
        reasoningEffortMap: { xhigh: 'medium' },
      });
    });

    it('applies the options of every provider type', () => {
      const extra_body = { temperature: 0.2 };

      expect(routeOf(anthropic({ extra_body })).extraBody).toEqual(extra_body);
      expect(routeOf(mistral({ extra_body })).extraBody).toEqual(extra_body);
      expect(
        routeOf({
          ...bedrock([{ id: 'm', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE }]),
          extra_body,
        }).extraBody
      ).toEqual(extra_body);
      expect(
        routeOf(
          vertex([{ id: 'm', internal_id: 'claude-x', family: 'claude', ...SIZE }], { extra_body })
        ).extraBody
      ).toEqual(extra_body);
    });
  });
});

describe('getByokPrivateProviderBaseUrls', () => {
  it('lists the one base URL of a provider on the standard request format', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        openAi({
          models: [
            { id: 'a', internal_id: 'a', ...SIZE },
            { id: 'b', internal_id: 'b', ...SIZE },
          ],
        })
      )
    ).toEqual(['https://llm.acme.example/v1']);
  });

  it('lists the hosts of every endpoint a Bedrock provider uses, once each', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        bedrock([
          { id: 'a', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE },
          { id: 'b', internal_id: 'zai.glm-4', endpoint: 'mantle-chat', ...SIZE },
          { id: 'c', internal_id: 'x', endpoint: 'runtime-anthropic', ...SIZE },
        ])
      )
    ).toEqual([
      'https://bedrock-mantle.eu-west-1.api.aws/v1',
      'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
    ]);
  });

  it('lists the URLs of the families a Vertex AI provider uses', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        vertex([
          { id: 'a', internal_id: 'claude-x', family: 'claude', ...SIZE },
          { id: 'b', internal_id: 'gemini-3', family: 'gemini', ...SIZE },
          { id: 'c', internal_id: 'other', family: 'other', ...SIZE },
        ])
      )
    ).toEqual([
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1',
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi',
    ]);
  });
});

describe('getByokPrivateProviderModelsUrl', () => {
  const connection = (definition: ByokPrivateProviderDefinition) =>
    ByokPrivateProviderConnectionSchema.parse(definition);

  it.each([
    [openAi(), 'https://llm.acme.example/v1/models'],
    [anthropic(), 'https://llm.acme.example/anthropic/models'],
    [mistral(), 'https://api.mistral.ai/v1/models'],
    [custom(), 'https://llm.acme.example/v1/models'],
    [
      custom({ base_url: 'https://llm.acme.example/v1?x=1' }),
      'https://llm.acme.example/v1/models?x=1',
    ],
    [
      bedrock([{ id: 'a', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE }]),
      'https://bedrock-mantle.eu-west-1.api.aws/v1/models',
    ],
  ])('lists the models of %j at %s', (definition, url) => {
    expect(getByokPrivateProviderModelsUrl(connection(definition))).toBe(url);
  });

  it.each([
    ['an Azure provider', azure()],
    [
      'a Vertex AI provider',
      vertex([{ id: 'a', internal_id: 'gemini-3', family: 'gemini', ...SIZE }]),
    ],
    [
      'a custom provider with a full request URL',
      custom({ disable_url_suffix: true, api_kinds: ['responses'] }),
    ],
  ])('has no models URL for %s', (_name, definition) => {
    expect(getByokPrivateProviderModelsUrl(connection(definition))).toBeNull();
  });
});
