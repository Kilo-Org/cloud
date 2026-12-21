import { describe, expect, it } from '@jest/globals';
import {
  ByokPrivateProviderConnectionSchema,
  type ByokPrivateModel,
  type ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import {
  getByokPrivateModelBaseUrls,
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
function standard(overrides: Partial<DefinitionOf<'standard'>> = {}) {
  return {
    type: 'standard',
    credentials_type: 'api_key',
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['responses', 'chat_completions'],
    disable_url_suffix: false,
    reasoning_format: 'reasoning-content',
    send_prompt_cache_key: true,
    send_max_completion_tokens: false,
    models: [{ id: 'm', internal_id: 'upstream/m', ...SIZE }],
    ...overrides,
  } satisfies DefinitionOf<'standard'>;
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
  describe('standard providers', () => {
    it('routes a provider to its base URL with its settings', () => {
      expect(routeOf(standard())).toMatchObject({
        baseUrl: 'https://llm.acme.example/v1',
        requestFormat: 'standard',
        apiKinds: ['responses', 'chat_completions'],
        upstreamModelId: 'upstream/m',
        responseTransforms: 'reasoning-content',
        sendPromptCacheKey: true,
        renameMaxTokens: false,
        dropsReasoning: false,
      });
    });

    it.each([true, false])(
      'renames max_tokens exactly when send_max_completion_tokens is %s, whatever the model id',
      send_max_completion_tokens => {
        const definition = standard({
          send_max_completion_tokens,
          models: [
            { id: 'a', internal_id: 'gpt-5.4-nano', ...SIZE },
            { id: 'b', internal_id: 'mistral-small-latest', ...SIZE },
            { id: 'c', internal_id: 'claude-x', ...SIZE },
          ],
        });

        for (const index of [0, 1, 2]) {
          expect(routeOf(definition, index).renameMaxTokens).toBe(send_max_completion_tokens);
        }
      }
    );

    it.each([true, false])('passes send_prompt_cache_key %s on', send_prompt_cache_key => {
      expect(routeOf(standard({ send_prompt_cache_key })).sendPromptCacheKey).toBe(
        send_prompt_cache_key
      );
    });

    it('serves Messages and Chat Completions from one provider', () => {
      expect(routeOf(standard({ api_kinds: ['messages', 'chat_completions'] }))).toMatchObject({
        requestFormat: 'standard',
        apiKinds: ['messages', 'chat_completions'],
      });
    });

    it('sends Gemini generateContent to the base URL with the upstream model id', () => {
      const definition = standard({
        api_kinds: ['generate_content', 'chat_completions'],
        models: [
          { id: 'a', internal_id: 'gemini-2.5-flash', ...SIZE },
          {
            id: 'b',
            internal_id: 'publishers/google/models/gemini-2.5-pro',
            ...SIZE,
          },
        ],
      });

      expect(routeOf(definition, 0)).toMatchObject({
        baseUrl: 'https://llm.acme.example/v1',
        requestFormat: 'standard',
        apiKinds: ['generate_content', 'chat_completions'],
        generateContent: {
          baseUrl: 'https://llm.acme.example/v1',
          model: 'gemini-2.5-flash',
        },
      });
      expect(routeOf(definition, 1).generateContent).toEqual({
        baseUrl: 'https://llm.acme.example/v1',
        model: 'publishers/google/models/gemini-2.5-pro',
      });
      expect(getByokPrivateModelBaseUrls(definition)).toEqual(['https://llm.acme.example/v1']);
    });

    it.each([
      [['chat_completions']],
      [['chat_completions', 'responses']],
      [['messages', 'chat_completions']],
    ] as const)('does not serve generateContent over %j', api_kinds => {
      const route = routeOf(standard({ api_kinds: [...api_kinds] }));

      expect(route.apiKinds).not.toContain('generate_content');
      expect(route.generateContent).toBeNull();
    });

    it('sends a provider that turns the API path off to its full request URL', () => {
      expect(
        routeOf(standard({ disable_url_suffix: true, api_kinds: ['responses'] }))
      ).toMatchObject({ requestFormat: 'full-url', baseUrl: 'https://llm.acme.example/v1' });
    });

    it.each([
      ['reasoning-details', null],
      ['reasoning-content', 'reasoning-content'],
      ['reasoning', 'reasoning'],
      ['gemini-thought', 'gemini-thought'],
    ] as const)('maps the reasoning format %s to the transform %s', (format, transform) => {
      const route = routeOf(standard({ reasoning_format: format }));

      expect(route.responseTransforms).toBe(transform);
      expect(route.dropsReasoning).toBe(false);
    });

    describe('mistral-thinking', () => {
      const definition = standard({
        reasoning_format: 'mistral-thinking',
        models: [
          { id: 'plain', internal_id: 'mistral-small-latest', ...SIZE },
          { id: 'thinking', internal_id: 'magistral-medium', flags: ['reasoning'], ...SIZE },
          { id: 'vision', internal_id: 'pixtral', flags: ['vision'], ...SIZE },
        ],
      });

      it('applies to models with the reasoning flag', () => {
        expect(routeOf(definition, 1)).toMatchObject({
          responseTransforms: 'mistral-thinking',
          dropsReasoning: false,
        });
      });

      it('gives the other models reasoning-content and drops the reasoning they are asked for', () => {
        expect(routeOf(definition, 0)).toMatchObject({
          responseTransforms: 'reasoning-content',
          dropsReasoning: true,
        });
        expect(routeOf(definition, 2)).toMatchObject({
          responseTransforms: 'reasoning-content',
          dropsReasoning: true,
        });
      });

      it('is independent of the other settings', () => {
        const route = routeOf({ ...definition, send_max_completion_tokens: true }, 0);

        expect(route).toMatchObject({ renameMaxTokens: true, dropsReasoning: true });
      });

      it('uses the effective reasoning format to decide whether to drop reasoning', () => {
        const model = { id: 'plain', internal_id: 'mistral-small-latest', ...SIZE };
        expect(
          routeOf(standard({ models: [{ ...model, reasoning_format: 'mistral-thinking' }] }))
        ).toMatchObject({ responseTransforms: 'reasoning-content', dropsReasoning: true });
        expect(
          routeOf({ ...definition, models: [{ ...model, reasoning_format: 'reasoning-details' }] })
        ).toMatchObject({ responseTransforms: null, dropsReasoning: false });
      });
    });
  });

  describe('Amazon Bedrock', () => {
    it.each([
      {
        endpoint: 'runtime-messages',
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
        endpoint: 'mantle-responses',
        id: 'openai.gpt-5.5',
        baseUrl: 'https://bedrock-mantle.eu-west-1.api.aws/openai/v1',
        api: 'responses',
        responseTransforms: null,
      },
      {
        endpoint: 'runtime-chat',
        id: 'global.zai.glm-5.3',
        baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
        api: 'chat_completions',
        responseTransforms: 'reasoning',
      },
      {
        endpoint: 'runtime-chat',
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
          endpoint: 'runtime-messages',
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
        endpoint: 'openapi-chat-and-generate-content',
        internalId: 'gemini-3.5-flash',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        apiKinds: ['chat_completions', 'generate_content'],
        upstreamModelId: 'google/gemini-3.5-flash',
        responseTransforms: 'gemini-thought',
      },
      {
        endpoint: 'openapi-chat-and-generate-content',
        internalId: 'google/gemini-3.5-flash',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        apiKinds: ['chat_completions', 'generate_content'],
        upstreamModelId: 'google/gemini-3.5-flash',
        responseTransforms: 'gemini-thought',
      },
      {
        endpoint: 'openapi-chat',
        internalId: 'zai-org/glm-5.2-maas',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        apiKinds: ['chat_completions'],
        upstreamModelId: 'zai-org/glm-5.2-maas',
        responseTransforms: 'reasoning-content',
      },
      {
        endpoint: 'openapi-responses',
        internalId: 'xai/grok-4',
        baseUrl: OPENAPI,
        requestFormat: 'standard',
        apiKinds: ['responses'],
        upstreamModelId: 'xai/grok-4',
        responseTransforms: null,
      },
      {
        endpoint: 'raw-predict-messages',
        internalId: 'claude-sonnet-5-5@default',
        baseUrl: LOCATION,
        requestFormat: 'vertex-anthropic',
        apiKinds: ['messages'],
        upstreamModelId: 'claude-sonnet-5-5@default',
        responseTransforms: null,
      },
      {
        endpoint: 'raw-predict-chat',
        internalId: 'mistral-medium-3',
        baseUrl: LOCATION,
        requestFormat: 'vertex-mistral',
        apiKinds: ['chat_completions'],
        upstreamModelId: 'mistral-medium-3',
        responseTransforms: null,
      },
    ] as const)(
      'serves $internalId on $endpoint',
      ({
        endpoint,
        internalId,
        baseUrl,
        requestFormat,
        apiKinds,
        upstreamModelId,
        responseTransforms,
      }) => {
        const definition = vertex([{ id: 'm', internal_id: internalId, endpoint, ...SIZE }]);

        expect(routeOf(definition)).toMatchObject({
          baseUrl,
          requestFormat,
          apiKinds,
          upstreamModelId,
          responseTransforms,
          sendPromptCacheKey: false,
          renameMaxTokens: false,
        });
      }
    );

    it.each([
      ['gemini-3.5-flash', 'publishers/google/models/gemini-3.5-flash'],
      ['google/gemini-3.5-flash', 'publishers/google/models/gemini-3.5-flash'],
    ])('sends Gemini %s to generateContent at the location root', (internalId, model) => {
      const definition = vertex([
        {
          id: 'm',
          internal_id: internalId,
          endpoint: 'openapi-chat-and-generate-content',
          ...SIZE,
        },
      ]);

      expect(routeOf(definition)).toMatchObject({
        apiKinds: ['chat_completions', 'generate_content'],
        generateContent: { baseUrl: LOCATION, model },
      });
      expect(getByokPrivateModelBaseUrls(definition)).toEqual([OPENAPI, LOCATION]);
    });

    it.each([
      ['raw-predict-messages', 'claude-sonnet-5-5@default'],
      ['raw-predict-chat', 'mistral-medium-3'],
      ['openapi-chat', 'zai-org/glm-5.2-maas'],
      ['openapi-responses', 'xai/grok-4'],
    ] as const)('does not serve %s models over generateContent', (endpoint, internalId) => {
      const definition = vertex([{ id: 'm', internal_id: internalId, endpoint, ...SIZE }]);

      expect(routeOf(definition).apiKinds).not.toContain('generate_content');
      expect(routeOf(definition).generateContent).toBeNull();
    });

    it('serves Claude and Gemini from one provider on different URLs', () => {
      const definition = vertex([
        {
          id: 'claude',
          internal_id: 'claude-sonnet-5-5@default',
          endpoint: 'raw-predict-messages',
          ...SIZE,
        },
        {
          id: 'gemini',
          internal_id: 'gemini-3.5-flash',
          endpoint: 'openapi-chat-and-generate-content',
          ...SIZE,
        },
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
      const definition = standard({
        extra_headers: { 'openai-project': 'provider' },
        extra_body: { temperature: 0.2 },
        remove_from_body: ['stream_options'],
        reasoning_effort_map: { xhigh: 'high' },
        models: [model()],
      });

      expect(routeOf(definition)).toMatchObject({
        extraHeaders: { 'openai-project': 'provider' },
        extraBody: { temperature: 0.2 },
        removeFromBody: ['stream_options'],
        reasoningEffortMap: { xhigh: 'high' },
      });
    });

    it("replaces the provider's options with the model's", () => {
      const definition = standard({
        extra_headers: { 'openai-project': 'provider' },
        extra_body: { temperature: 0.2 },
        remove_from_body: ['stream_options'],
        reasoning_effort_map: { xhigh: 'high' },
        models: [
          model({
            extra_headers: { 'openai-project': 'model' },
            extra_body: { top_p: 0.5 },
            remove_from_body: ['usage'],
            reasoning_effort_map: { xhigh: 'medium' },
          }),
        ],
      });

      expect(routeOf(definition)).toMatchObject({
        extraHeaders: { 'openai-project': 'model' },
        extraBody: { top_p: 0.5 },
        removeFromBody: ['usage'],
        reasoningEffortMap: { xhigh: 'medium' },
      });
    });

    it('applies the options of every protocol type', () => {
      const extra_body = { temperature: 0.2 };

      expect(routeOf(standard({ extra_body })).extraBody).toEqual(extra_body);
      expect(
        routeOf({
          ...bedrock([{ id: 'm', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE }]),
          extra_body,
        }).extraBody
      ).toEqual(extra_body);
      expect(
        routeOf(
          vertex(
            [{ id: 'm', internal_id: 'claude-x', endpoint: 'raw-predict-messages', ...SIZE }],
            { extra_body }
          )
        ).extraBody
      ).toEqual(extra_body);
    });
  });
});

describe('getByokPrivateProviderBaseUrls', () => {
  it('lists the one base URL of a provider on the standard request format', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        standard({
          models: [
            { id: 'a', internal_id: 'a', ...SIZE },
            { id: 'b', internal_id: 'b', ...SIZE },
          ],
        })
      )
    ).toEqual(['https://llm.acme.example/v1']);
  });

  it('lists every Bedrock endpoint of the region, whichever the models use', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        bedrock([{ id: 'c', internal_id: 'x', endpoint: 'runtime-messages', ...SIZE }])
      )
    ).toEqual([
      'https://bedrock-mantle.eu-west-1.api.aws/v1',
      'https://bedrock-mantle.eu-west-1.api.aws/openai/v1',
      'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
      'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
    ]);
  });

  it('lists the Vertex AI location root and its OpenAI-compatible endpoint', () => {
    expect(
      getByokPrivateProviderBaseUrls(
        vertex([{ id: 'a', internal_id: 'claude-x', endpoint: 'raw-predict-messages', ...SIZE }])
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
    [standard(), 'https://llm.acme.example/v1/models'],
    [
      standard({ base_url: 'https://llm.acme.example/v1?x=1' }),
      'https://llm.acme.example/v1/models?x=1',
    ],
    [
      standard({
        base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
        api_kinds: ['chat_completions', 'responses'],
        send_max_completion_tokens: true,
      }),
      'https://acme.openai.azure.com/openai/v1/models?api-version=preview',
    ],
    [
      standard({
        base_url: 'https://llm.acme.example/anthropic',
        api_kinds: ['messages'],
        credentials_type: 'x-api-key',
      }),
      'https://llm.acme.example/anthropic/models',
    ],
    [
      bedrock([{ id: 'a', internal_id: 'zai.glm-5', endpoint: 'mantle-chat', ...SIZE }]),
      'https://bedrock-mantle.eu-west-1.api.aws/v1/models',
    ],
  ])('lists the models of %j at %s', (definition, url) => {
    expect(getByokPrivateProviderModelsUrl(connection(definition))).toBe(url);
  });

  it.each([
    [
      'a Vertex AI provider',
      vertex([
        {
          id: 'a',
          internal_id: 'gemini-3',
          endpoint: 'openapi-chat-and-generate-content',
          ...SIZE,
        },
      ]),
    ],
    [
      'a standard provider with a full request URL',
      standard({ disable_url_suffix: true, api_kinds: ['responses'] }),
    ],
  ])('has no models URL for %s', (_name, definition) => {
    expect(getByokPrivateProviderModelsUrl(connection(definition))).toBeNull();
  });
});
