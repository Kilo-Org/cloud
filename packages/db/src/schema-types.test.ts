import { describe, expect, it } from '@jest/globals';
import {
  ByokPrivateProviderDefinitionSchema,
  CodeReviewCouncilConfigSchema,
  CustomLlmApiConfigSchema,
  CustomLlmDefinitionSchema,
  EnkryptInputGuardrailSettingsSchema,
  ModelsSchema,
  VercelModelsSchema,
  OpenRouterPricing,
  OpenRouterProvider,
  ReasoningDetailsTransformSchema,
  OrganizationBrowserAllowedOriginSchema,
  OrganizationSettingsSchema,
  normalizeOrganizationBrowserOrigin,
} from './schema-types';
import type { GatewayModel } from './schema-types';

describe('CodeReviewCouncilConfigSchema', () => {
  const specialist = (id: string) => ({
    id,
    role: 'security' as const,
    name: 'Security',
    enabled: true,
    required: false,
    lens: 'security concerns',
  });

  it('accepts a council with unique specialist ids', () => {
    const result = CodeReviewCouncilConfigSchema.safeParse({
      specialists: [specialist('security'), specialist('performance')],
    });
    expect(result.success).toBe(true);
  });

  it('rejects duplicate specialist ids (a specialist must not vote twice)', () => {
    const result = CodeReviewCouncilConfigSchema.safeParse({
      specialists: [specialist('security'), specialist('security')],
    });
    expect(result.success).toBe(false);
  });
});

describe('OpenRouterProvider', () => {
  it('keeps terms and privacy links from the OpenRouter provider catalog', () => {
    const parsed = OpenRouterProvider.parse({
      name: 'Anthropic',
      displayName: 'Anthropic',
      slug: 'anthropic',
      headquarters: 'US',
      dataPolicy: {
        training: false,
        retainsPrompts: true,
        canPublish: false,
        termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
        privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
      },
    });

    expect(parsed.dataPolicy.termsOfServiceURL).toBe(
      'https://www.anthropic.com/legal/commercial-terms'
    );
    expect(parsed.dataPolicy.privacyPolicyURL).toBe('https://www.anthropic.com/legal/privacy');
    expect(parsed.headquarters).toBe('US');
  });
});

describe('EnkryptInputGuardrailSettingsSchema', () => {
  it.each([false, true])('strips legacy scan_tool_results: %s', scan_tool_results => {
    const settings = {
      enabled: true,
      detectors: { injection_attack: { enabled: true, action: 'block' } },
      group_id: '00000000-0000-4000-8000-000000000003',
    };

    const parsed = EnkryptInputGuardrailSettingsSchema.parse({ ...settings, scan_tool_results });

    expect(parsed).toEqual(settings);
    expect(parsed).not.toHaveProperty('scan_tool_results');
  });
});

describe('OrganizationSettingsSchema org_auto_model', () => {
  it('accepts bounded route maps and a fallback model', () => {
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes: {
          code: 'anthropic/claude-sonnet-4.5',
          plan: 'kilo-auto/frontier',
        },
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects Organization Auto self-targets', () => {
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes: { code: 'kilo-auto/org' },
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects route maps with more than 100 routes', () => {
    const routes = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`mode-${index}`, 'kilo-auto/balanced'])
    );
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes,
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(false);
  });
});

describe('VercelModelsSchema', () => {
  it('drops malformed description fields without rejecting the model', () => {
    const result = VercelModelsSchema.parse({
      data: [
        {
          id: 'vendor/model',
          name: 'Model',
          type: 'language',
          context_window: '128k',
          modalities: { input: ['text'] },
          pricing: { input: 1 },
          deprecated_at: 'soon',
          reasoning_options: [{ type: 'effort', values: ['low'] }, { values: ['high'] }],
        },
      ],
    });

    expect(result.data[0]).toEqual({ id: 'vendor/model', name: 'Model', type: 'language' });
  });
});

describe('ModelsSchema', () => {
  it('preserves only supported reasoning metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'openai/gpt-5.2',
          name: 'OpenAI: GPT-5.2',
          reasoning: {
            mandatory: false,
            supported_efforts: ['high', 'medium', 'low', 'none'],
            default_enabled: true,
            default_effort: 'medium',
          },
        },
      ],
    });

    expect(result.data[0].reasoning).toEqual({
      mandatory: false,
      supported_efforts: ['high', 'medium', 'low', 'none'],
    });
  });

  it('allows reasoning metadata without supported efforts', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'google/gemini-2.5-pro',
          name: 'Google: Gemini 2.5 Pro',
          reasoning: { mandatory: true },
        },
      ],
    });

    expect(result.data[0].reasoning).toEqual({ mandatory: true });
  });

  it('drops invalid reasoning metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'example/future-effort',
          name: 'Future Effort',
          reasoning: {
            mandatory: false,
            supported_efforts: ['future'],
          },
        },
      ],
    });

    expect(result.data[0].reasoning).toBeUndefined();
  });

  it('preserves an OpenRouter alias target slug', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: '~deepseek/deepseek-pro-latest',
          name: 'DeepSeek: DeepSeek V4 Pro 0813',
          alias_target: {
            name: 'DeepSeek: DeepSeek V4 Pro 0813',
            slug: 'deepseek/deepseek-v4-pro-0813',
          },
        },
      ],
    });

    expect(result.data[0].alias_target).toEqual({
      slug: 'deepseek/deepseek-v4-pro-0813',
    });
  });

  it('drops malformed optional alias metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'vendor/model',
          name: 'Vendor Model',
          alias_target: { slug: '' },
        },
      ],
    });

    expect(result.data[0].alias_target).toBeUndefined();
  });

  it('preserves only OpenRouter output modalities from the architecture', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'typesafe/jev-1.13',
          name: 'TypeSafe: Jev 1.13',
          architecture: {
            modality: 'text->decisions',
            input_modalities: ['text'],
            output_modalities: ['decisions'],
            tokenizer: 'Other',
          },
        },
        { id: 'vendor/model', name: 'Vendor Model', architecture: { output_modalities: 'text' } },
      ],
    });

    expect(result.data.map(model => model.architecture)).toEqual([
      { output_modalities: ['decisions'] },
      undefined,
    ]);
  });

  it('preserves Vercel model types and drops unknown ones', () => {
    const types = [
      'language',
      'embedding',
      'image',
      'video',
      'speech',
      'transcription',
      'reranking',
      'realtime',
      'evaluation',
    ];
    const result = ModelsSchema.parse({
      data: [...types, 'hologram'].map(type => ({ id: `vendor/${type}`, name: type, type })),
    });

    expect(result.data.map(model => model.type)).toEqual([...types, undefined]);
  });

  it('includes model reasoning metadata', () => {
    const reasoning = {
      mandatory: false,
      supported_efforts: ['high', 'medium', 'low', 'none'],
    } satisfies GatewayModel['reasoning'];

    const result = ModelsSchema.parse({
      data: [{ id: 'openai/gpt-5.2', name: 'OpenAI: GPT-5.2', reasoning }],
    });

    expect(result.data[0].reasoning).toEqual(reasoning);
  });
});

describe('OpenRouterPricing', () => {
  it('preserves discounts used to calculate display pricing', () => {
    const pricing = OpenRouterPricing.parse({
      prompt: '0.000000435',
      completion: '0.00000087',
      discount: 0.5,
    });

    expect(pricing.discount).toBe(0.5);
  });
});

describe('ByokPrivateProviderDefinitionSchema', () => {
  const definition = (overrides: Record<string, unknown> = {}) => ({
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions'],
    client_provider: 'openrouter',
    reasoning_format: 'reasoning-details',
    models: [
      { id: 'coder', internal_id: 'coder-v2', context_length: 1000, max_completion_tokens: 10 },
    ],
    ...overrides,
  });

  it.each(['https://llm.acme.example/v1', 'http://localhost:8080/v1'])(
    'accepts the base URL %s',
    base_url => {
      expect(ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url })).success).toBe(
        true
      );
    }
  );

  it('rejects a URL template in the base URL', () => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse(
      definition({ base_url: 'https://llm.acme.example/models/{model}/v1' })
    );

    expect(result.error?.issues[0]).toMatchObject({
      path: ['base_url'],
      message: 'must not contain { or }',
    });
  });

  it.each([
    'https://user:pass@llm.acme.example/v1',
    'https://user@llm.acme.example/v1',
    'https://:pass@llm.acme.example/v1',
  ])('rejects the base URL with credentials %s', base_url => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url }));

    expect(result.error?.issues[0]).toMatchObject({
      path: ['base_url'],
      message: 'must not contain a username or password',
    });
  });

  it.each(['', '   ', 'not a url', 'https://', 'ftp://llm.acme.example/v1', '/v1'])(
    'reports the malformed base URL %j as a field issue instead of throwing',
    base_url => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url }));

      expect(result.success).toBe(false);
      expect(result.error?.issues.length).toBeGreaterThan(0);
      expect(result.error?.issues.every(issue => issue.path[0] === 'base_url')).toBe(true);
    }
  );

  const withModel = (overrides: Record<string, unknown>) =>
    definition({
      models: [
        {
          id: 'coder',
          internal_id: 'coder-v2',
          context_length: 1000,
          max_completion_tokens: 10,
          ...overrides,
        },
      ],
    });

  it('accepts per-model base URL and catalog mode overrides', () => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse(
      withModel({ base_url: 'https://other.acme.example/v2', serve_catalog_models: true })
    );

    expect(result.data?.models[0]).toMatchObject({
      base_url: 'https://other.acme.example/v2',
      serve_catalog_models: true,
    });
  });

  it.each([
    ['https://user:pass@other.acme.example/v1', 'must not contain a username or password'],
    ['https://other.acme.example/models/{model}', 'must not contain { or }'],
    ['https://other.acme.example/v1/', 'must not end with a slash'],
    ['https://other.acme.example/v1#x', 'must not have a fragment'],
    ['https://other.acme.example/v1/?x=1', 'must not end with a slash'],
    ['https://other.acme.example/v1?', 'must not end with ?'],
  ])('validates a model base URL like the provider base URL (%s)', (base_url, message) => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse(withModel({ base_url }));

    expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0, 'base_url'], message });
  });

  describe('request formats', () => {
    const vertexClaude = {
      internal_id: 'claude-sonnet-4-5@20250929',
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    };

    it('keeps existing definitions without a request format unchanged', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition());

      expect(result.data).not.toHaveProperty('request_format');
      expect(result.data?.models[0]).not.toHaveProperty('request_format');
    });

    it('accepts per-model Vertex AI request formats', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({
          models: [
            { id: 'claude', context_length: 1000, max_completion_tokens: 10, ...vertexClaude },
            {
              id: 'mistral',
              internal_id: 'mistral-medium-3',
              context_length: 1000,
              max_completion_tokens: 10,
              request_format: 'vertex-mistral',
            },
          ],
        })
      );

      expect(result.success).toBe(true);
      expect(result.data?.models.map(model => model.request_format)).toEqual([
        'vertex-anthropic',
        'vertex-mistral',
      ]);
    });

    it('accepts a provider-level request format that a model overrides with standard', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({
          request_format: 'vertex-mistral',
          models: [
            {
              id: 'mistral',
              internal_id: 'mistral-small-2503',
              context_length: 1000,
              max_completion_tokens: 10,
            },
            {
              id: 'coder',
              internal_id: 'Acme/Coder V2',
              context_length: 1000,
              max_completion_tokens: 10,
              request_format: 'standard',
              api_kinds: ['chat_completions', 'responses'],
            },
          ],
        })
      );

      expect(result.success).toBe(true);
    });

    it.each([
      [{ ...vertexClaude, api_kinds: ['messages', 'chat_completions'] }, 'messages'],
      [
        { ...vertexClaude, request_format: 'vertex-mistral', api_kinds: ['messages'] },
        'chat_completions',
      ],
    ])('requires the one API of the request format (%j)', (model, apiKind) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(withModel(model));

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({
          path: ['models', 0],
          message: expect.stringContaining(`supports ${apiKind} only`),
        })
      );
    });

    it('reports a provider-level request format mismatch on the supported APIs', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ request_format: 'vertex-anthropic' })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({
          path: ['api_kinds'],
          message: 'The vertex-anthropic request format supports messages only',
        })
      );
    });

    it.each([
      'claude/../../other',
      'claude?alt=x',
      'claude#x',
      '..',
      '.hidden',
      'Claude-Sonnet',
      'claude sonnet',
      'claude:rawPredict',
      'claude%2f',
    ])('rejects the Vertex AI upstream model id %j', internal_id => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ ...vertexClaude, internal_id })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['models', 0, 'internal_id'] })
      );
    });

    it.each([
      ['reasoning_format', 'reasoning-content'],
      ['send_prompt_cache_key', true],
    ])('rejects a %s override on a Vertex AI model, which would do nothing', (field, value) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ ...vertexClaude, [field]: value })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({
          path: ['models', 0, field],
          message: 'The vertex-anthropic request format does not use this setting',
        })
      );
    });

    it('accepts the provider settings a Vertex AI model inherits without using them', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ send_prompt_cache_key: true, models: [withModel(vertexClaude).models[0]] })
      );

      expect(result.success).toBe(true);
    });

    it('rejects a full request URL on a Vertex AI model or provider', () => {
      const model = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ ...vertexClaude, disable_url_suffix: true })
      );
      const provider = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({
          request_format: 'vertex-mistral',
          disable_url_suffix: false,
          models: [
            {
              id: 'm',
              internal_id: 'mistral-medium-3',
              context_length: 1,
              max_completion_tokens: 1,
            },
          ],
        })
      );

      expect(model.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['models', 0, 'disable_url_suffix'] })
      );
      expect(provider.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['disable_url_suffix'] })
      );
    });

    it('does not restrict upstream model ids of the standard format', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ internal_id: 'Acme/Coder V2?x', request_format: 'standard' })
      );

      expect(result.success).toBe(true);
    });
  });

  it.each([
    'https://acme.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-04-01',
    'https://llm.acme.example?region=eu',
  ])('accepts a base URL with a query (%s)', base_url => {
    expect(ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url })).success).toBe(
      true
    );
  });

  describe('disable_url_suffix', () => {
    it('accepts a full request URL for a model with one API', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ disable_url_suffix: true })
      );

      expect(result.data?.disable_url_suffix).toBe(true);
    });

    it('rejects a provider-level full request URL with several APIs', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ disable_url_suffix: true, api_kinds: ['chat_completions', 'responses'] })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['api_kinds'] });
    });

    it('reports a per-model full request URL with several APIs on the model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({ disable_url_suffix: true }),
        api_kinds: ['chat_completions', 'responses'],
      });

      expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0] });
    });

    it('lets a model with several APIs turn the provider-level setting off', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({ disable_url_suffix: false, api_kinds: ['chat_completions', 'responses'] }),
        disable_url_suffix: true,
      });

      expect(result.success).toBe(true);
    });
  });

  describe('extra_headers', () => {
    it('accepts allowed headers in any case, per provider and per model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({ extra_headers: { 'anthropic-beta': 'context-1m-2025-08-07' } }),
        extra_headers: { 'OpenAI-Organization': 'org-123', 'X-Title': 'Acme' },
      });

      expect(result.success).toBe(true);
    });

    it.each([
      'Authorization',
      'authorization',
      'api-key',
      'x-api-key',
      'X-Api-Key',
      'Cookie',
      'set-cookie',
      'proxy-authorization',
      'x-goog-api-key',
      'x-auth-token',
      'x-secret',
      'cf-aig-authorization',
      'host',
      'content-type',
    ])('rejects the header %s', name => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_headers: { [name]: 'value' } })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_headers', name] });
    });

    it('rejects a disallowed header on a model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ extra_headers: { authorization: 'Bearer sk-1' } })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'extra_headers', 'authorization'],
      });
    });

    it('rejects the same header in two cases', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_headers: { 'x-title': 'a', 'X-Title': 'b' } })
      );

      expect(result.success).toBe(false);
    });

    it.each(['a\r\nAuthorization: Bearer x', 'a\nb', '', ' padded', 'é', 'x'.repeat(1001)])(
      'rejects the header value %j',
      value => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({ extra_headers: { 'x-title': value } })
        );

        expect(result.success).toBe(false);
      }
    );
  });

  describe('extra_body and remove_from_body', () => {
    it('accepts body fields and paths', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({ extra_body: { temperature: 0.2 }, remove_from_body: ['stream_options'] }),
        extra_body: { provider: { order: ['acme'] }, metadata: { team: 'core' } },
        remove_from_body: ['tools.*.function.strict', 'usage'],
      });

      expect(result.success).toBe(true);
    });

    it.each([
      'model',
      'stream',
      'user',
      'safety_identifier',
      'session_id',
      'prompt_cache_key',
      'constructor',
    ])('rejects the extra body field %s', field => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_body: JSON.parse(`{"${field}": "x"}`) })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_body', field] });
    });

    it('drops a __proto__ extra body field', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_body: JSON.parse('{"__proto__": {"polluted": true}, "a": 1}') })
      );

      expect(JSON.stringify(result.data?.extra_body)).toBe('{"a":1}');
      expect(result.data?.extra_body).not.toHaveProperty('polluted');
    });

    it('rejects metadata.user_id in the extra body', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ extra_body: { metadata: { user_id: 'x' } } })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'extra_body', 'metadata', 'user_id'],
      });
    });

    it('bounds the size of one extra body and of all of them', () => {
      const big = { note: 'x'.repeat(4100) };
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ extra_body: big })).success
      ).toBe(false);

      const models = Array.from({ length: 20 }, (_, index) => ({
        id: `m${index}`,
        internal_id: `m${index}`,
        context_length: 1000,
        max_completion_tokens: 10,
        extra_body: { note: 'x'.repeat(4000) },
      }));
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ models }));
      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_body'] });
    });

    it.each([['a..b'], ['tools.*'], ['__proto__.x'], ['x'.repeat(201)], ['model'], ['stream']])(
      'rejects the remove_from_body path %s',
      path => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({ remove_from_body: [path] })
        );

        expect(result.success).toBe(false);
      }
    );

    it('bounds the number of remove_from_body paths', () => {
      const remove_from_body = Array.from({ length: 21 }, (_, index) => `f${index}`);
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ remove_from_body })).success
      ).toBe(false);
    });
  });

  it('accepts a reasoning effort map per provider and per model', () => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse({
      ...withModel({ reasoning_effort_map: { minimal: 'low' } }),
      reasoning_effort_map: { xhigh: 'high', max: 'high' },
    });

    expect(result.success).toBe(true);
    expect(
      ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ reasoning_effort_map: { xhigh: 'extreme' } })
      ).success
    ).toBe(false);
  });

  describe('reasoning_options', () => {
    const options = [{ type: 'effort', values: ['low', 'medium', 'high'] }];

    it('accepts reasoning options on a reasoning model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ flags: ['reasoning'], reasoning_options: options })
      );

      expect(result.data?.models[0].reasoning_options).toEqual(options);
    });

    it('rejects reasoning options without the Reasoning flag', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ reasoning_options: options })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'reasoning_options'],
      });
    });
  });
});

describe('OrganizationBrowserAllowedOriginSchema', () => {
  it.each([
    'https://example.com',
    'https://example.com/',
    'http://example.com',
    'http://localhost:3000',
    'https://app.example.com:8443',
  ])('accepts the origin %s', origin => {
    expect(OrganizationBrowserAllowedOriginSchema.safeParse(origin).success).toBe(true);
  });

  it.each([
    'example.com',
    'https://example.com/path',
    'https://example.com?query=1',
    'https://example.com#section',
    'https://user:password@example.com',
    'ftp://example.com',
    'https://',
    '',
  ])('rejects %s', origin => {
    expect(OrganizationBrowserAllowedOriginSchema.safeParse(origin).success).toBe(false);
  });

  it('normalizes a trailing slash to the bare origin', () => {
    expect(normalizeOrganizationBrowserOrigin('https://Example.com:443/')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('https://example.com/path')).toBeNull();
  });
});

describe('OrganizationSettingsSchema browser control', () => {
  it('keeps the browser control policy', () => {
    const parsed = OrganizationSettingsSchema.parse({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com', 'http://localhost:3000'],
    });

    expect(parsed.browserControl).toBe('playwright_only');
    expect(parsed.browserAllowedOrigins).toEqual(['https://example.com', 'http://localhost:3000']);
  });

  it('rejects an unknown browser control mode', () => {
    const parsed = OrganizationSettingsSchema.safeParse({ browserControl: 'ask' });
    expect(parsed.success).toBe(false);
  });

  it('rejects an allowed origin with a path', () => {
    const parsed = OrganizationSettingsSchema.safeParse({
      browserAllowedOrigins: ['https://example.com/checkout'],
    });
    expect(parsed.success).toBe(false);
  });
});

describe('CustomLlmDefinitionSchema partner', () => {
  const baseDefinition = {
    internal_id: 'upstream-model',
    display_name: 'Partner model',
    context_length: 128_000,
    max_completion_tokens: 4096,
    base_url: 'https://partner.example.com/v1',
  };
  const pricing = [
    {
      start_context_length: 0,
      pricing: {
        prompt_per_million: 1,
        completion_per_million: 2,
        input_cache_read_per_million: null,
        input_cache_write_per_million: null,
      },
    },
  ];
  const partner = { inference_provider: 'acme-ai' };
  const uuid = '00000000-0000-4000-8000-000000000123';

  function issuePaths(definition: Record<string, unknown>) {
    const result = CustomLlmDefinitionSchema.safeParse({ ...baseDefinition, ...definition });
    return result.success ? null : result.error.issues.map(issue => issue.path.join('.'));
  }

  it('parses a partner definition with pricing', () => {
    const result = CustomLlmDefinitionSchema.safeParse({ ...baseDefinition, partner, pricing });

    expect(result.success).toBe(true);
    expect(result.data?.partner).toEqual(partner);
  });

  it('parses a partner definition with a reasoning details transform', () => {
    const result = CustomLlmDefinitionSchema.safeParse({
      ...baseDefinition,
      partner,
      pricing,
      may_train_on_prompts: false,
      reasoning_details_transform: 'mistral-thinking',
    });

    expect(result.success).toBe(true);
  });

  it('requires pricing', () => {
    expect(issuePaths({ partner })).toEqual(['pricing']);
  });

  it.each([
    ['public', { public: { inference_providers: ['acme-ai'], description: 'A public model' } }],
    ['organization_ids', { organization_ids: [uuid] }],
    ['organization_ids', { organization_ids: [] }],
    ['group_ids', { group_ids: [uuid] }],
    ['country_deny_list', { country_deny_list: ['CU'] }],
    ['country_deny_list', { country_deny_list: [] }],
  ])('rejects %s', (key, extra) => {
    expect(issuePaths({ partner, pricing, ...extra })).toEqual([key]);
  });

  it('rejects an inference provider that is not a lowercase slug', () => {
    expect(issuePaths({ partner: { inference_provider: 'Acme AI' }, pricing })).toEqual([
      'partner.inference_provider',
    ]);
  });

  it('keeps accepting a definition without a partner or pricing', () => {
    expect(CustomLlmDefinitionSchema.safeParse(baseDefinition).success).toBe(true);
  });
});

describe('ReasoningDetailsTransformSchema', () => {
  it('accepts mistral-thinking', () => {
    expect(ReasoningDetailsTransformSchema.parse('mistral-thinking')).toBe('mistral-thinking');
  });
});

describe('CustomLlmApiConfigSchema remove_from_body', () => {
  const parse = (remove_from_body: string[]) =>
    CustomLlmApiConfigSchema.safeParse({
      base_url: 'https://llm.example.com/v1',
      remove_from_body,
    });

  it.each([
    ['usage'],
    ['tools.*.function.strict'],
    ['messages.*.content.*.cache_control'],
    ['a.*.*.b'],
  ])('accepts %s', path => {
    expect(parse([path]).success).toBe(true);
  });

  it('accepts an empty list', () => {
    expect(parse([]).success).toBe(true);
  });

  it.each([
    [''],
    ['.'],
    ['a..b'],
    ['.a'],
    ['a.'],
    ['*'],
    ['a.*'],
    ['__proto__'],
    ['a.__proto__.b'],
    ['constructor.prototype.x'],
    ['messages.*.prototype'],
  ])('rejects %j', path => {
    const result = parse(['usage', path]);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(issue => issue.path)).toEqual([['remove_from_body', 1]]);
  });
});
