import { describe, expect, test } from '@jest/globals';
import {
  ByokPrivateProviderConnectionSchemas,
  ByokPrivateProviderTypeSchema,
  type ByokPrivateProviderConnection,
} from '@kilocode/db/schema-types';
import { getByokPrivateProviderModelsUrl } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import {
  buildPrivateProviderConnection,
  toPrivateModelRow,
  toPrivateProviderForm,
  type PrivateProviderForm,
} from './private-provider-form';
import {
  PRIVATE_PROVIDER_TYPE_SPECS,
  canImportPrivateProviderModels,
  countAdvancedProviderSettings,
  countModelOverrides,
  credentialsTypeForType,
  formatTokenCount,
  getClientApiKinds,
  getExtraHeaderNames,
  getModelApiKinds,
  getModelFieldVisibility,
  getProviderFieldVisibility,
  hasVertexMistralInGlobalLocation,
  sendsPromptCacheKeyOver,
  suggestBedrockEndpoint,
  suggestVertexFamily,
  withApiKinds,
} from './private-provider-kind';

const MODEL = { id: 'm', internal_id: 'm', context_length: 1000, max_completion_tokens: 100 };

function formOf(type: PrivateProviderForm['type'], change: Partial<PrivateProviderForm> = {}) {
  return {
    ...toPrivateProviderForm(null),
    type,
    name: 'P',
    base_url: 'https://api.example.com/v1',
    region: 'us-east-1',
    project: 'my-project',
    location: 'global',
    models: [toPrivateModelRow(MODEL)],
    ...change,
  };
}

describe('PRIVATE_PROVIDER_TYPE_SPECS', () => {
  test('offers the credentials types each type stores, the first as the default', () => {
    for (const type of ByokPrivateProviderTypeSchema.options) {
      expect(PRIVATE_PROVIDER_TYPE_SPECS[type].credentialsTypes).toEqual(
        ByokPrivateProviderConnectionSchemas[type].shape.credentials_type.options
      );
    }
    expect(PRIVATE_PROVIDER_TYPE_SPECS.standard.credentialsTypes).toEqual([
      'api_key',
      'x-api-key',
      'service_account',
    ]);
    expect(PRIVATE_PROVIDER_TYPE_SPECS.bedrock.credentialsTypes[0]).toBe('aws_bedrock');
  });

  test('labels each type', () => {
    expect(
      ByokPrivateProviderTypeSchema.options.map(type => PRIVATE_PROVIDER_TYPE_SPECS[type].label)
    ).toEqual(['OpenAI- or Anthropic-compatible API', 'Amazon Bedrock', 'Google Vertex AI']);
  });
});

describe('credentialsTypeForType', () => {
  test('keeps a credentials type the type takes, else takes its default', () => {
    expect(credentialsTypeForType('standard', 'x-api-key')).toBe('x-api-key');
    expect(credentialsTypeForType('standard', 'aws_bedrock')).toBe('api_key');
    expect(credentialsTypeForType('vertex', 'x-api-key')).toBe('service_account');
    expect(credentialsTypeForType('bedrock', 'api_key')).toBe('api_key');
  });
});

describe('withApiKinds', () => {
  test('keeps the client API one of the supported APIs', () => {
    const form = formOf('standard', {
      api_kinds: ['chat_completions', 'responses'],
      client_api: 'responses',
    });

    expect(withApiKinds(form, ['chat_completions']).client_api).toBe('chat_completions');
    expect(withApiKinds(form, ['responses', 'chat_completions']).client_api).toBe('responses');
  });

  test('never picks Gemini generateContent as the client API', () => {
    const form = formOf('standard', {
      api_kinds: ['generate_content', 'messages'],
      client_api: 'messages',
    });

    const withGenerateContent = withApiKinds(form, ['generate_content', 'chat_completions']);
    expect(withGenerateContent.api_kinds).toEqual(['generate_content', 'chat_completions']);
    expect(withGenerateContent.client_api).toBe('chat_completions');
    expect(withApiKinds(form, ['messages', 'generate_content']).client_api).toBe('messages');
    // Nothing a client can call: the client API stays as it was.
    expect(withApiKinds(form, ['generate_content']).client_api).toBe('messages');
  });
});

describe('getClientApiKinds', () => {
  test('leaves out Gemini generateContent', () => {
    expect(
      getClientApiKinds(['chat_completions', 'generate_content', 'messages', 'responses'])
    ).toEqual(['chat_completions', 'messages', 'responses']);
    expect(getClientApiKinds(['generate_content'])).toEqual([]);
    expect(getClientApiKinds([])).toEqual([]);
  });
});

describe('getProviderFieldVisibility', () => {
  test('shows each type its own connection settings', () => {
    const shown = (type: PrivateProviderForm['type']) => {
      const visible = getProviderFieldVisibility(formOf(type));
      return Object.entries({
        baseUrl: visible.baseUrl,
        region: visible.region,
        vertexLocation: visible.vertexLocation,
        apiKinds: visible.apiKinds !== null,
        reasoningFormat: visible.reasoningFormat,
        promptCacheKey: visible.promptCacheKey,
        maxCompletionTokens: visible.maxCompletionTokens,
        fullRequestUrl: visible.fullRequestUrl,
      })
        .filter(([, value]) => value)
        .map(([key]) => key);
    };

    expect(shown('standard')).toEqual([
      'baseUrl',
      'apiKinds',
      'reasoningFormat',
      'promptCacheKey',
      'maxCompletionTokens',
      'fullRequestUrl',
    ]);
    expect(shown('bedrock')).toEqual(['region']);
    expect(shown('vertex')).toEqual(['vertexLocation']);
  });

  test('offers every API to a standard provider', () => {
    expect(getProviderFieldVisibility(formOf('standard')).apiKinds).toEqual([
      'chat_completions',
      'messages',
      'responses',
      'generate_content',
    ]);
  });

  test('shows the settings of the chosen APIs only', () => {
    const visibility = (change: Partial<PrivateProviderForm>) => {
      const visible = getProviderFieldVisibility(formOf('standard', change));
      return {
        clientApi: visible.clientApi,
        reasoningFormat: visible.reasoningFormat,
        promptCacheKey: visible.promptCacheKey,
        maxCompletionTokens: visible.maxCompletionTokens,
      };
    };

    expect(visibility({ api_kinds: ['chat_completions'] })).toEqual({
      clientApi: false,
      reasoningFormat: true,
      promptCacheKey: true,
      maxCompletionTokens: true,
    });
    expect(visibility({ api_kinds: ['responses', 'messages'], client_api: 'responses' })).toEqual({
      clientApi: true,
      reasoningFormat: false,
      promptCacheKey: true,
      maxCompletionTokens: false,
    });
    expect(visibility({ api_kinds: ['messages'], client_api: 'messages' })).toEqual({
      clientApi: false,
      reasoningFormat: false,
      promptCacheKey: false,
      maxCompletionTokens: false,
    });
  });

  test('lets the user choose a client API only among the APIs clients call', () => {
    const visibility = (api_kinds: PrivateProviderForm['api_kinds']) => {
      const visible = getProviderFieldVisibility(formOf('standard', { api_kinds }));
      return {
        clientApi: visible.clientApi,
        reasoningFormat: visible.reasoningFormat,
        promptCacheKey: visible.promptCacheKey,
        maxCompletionTokens: visible.maxCompletionTokens,
      };
    };

    expect(visibility(['chat_completions', 'generate_content'])).toEqual({
      clientApi: false,
      reasoningFormat: true,
      promptCacheKey: true,
      maxCompletionTokens: true,
    });
    expect(visibility(['messages', 'generate_content'])).toMatchObject({
      clientApi: false,
      promptCacheKey: false,
    });
    expect(visibility(['chat_completions', 'responses', 'generate_content']).clientApi).toBe(true);
  });

  test('offers the OpenAI extra headers to the OpenAI APIs only', () => {
    expect(getExtraHeaderNames('standard', ['generate_content'])).not.toContain('openai-beta');
    expect(getExtraHeaderNames('standard', ['messages', 'generate_content'])).not.toContain(
      'openai-beta'
    );
    expect(getExtraHeaderNames('standard', ['chat_completions', 'generate_content'])).toContain(
      'openai-beta'
    );
    expect(getExtraHeaderNames('standard', ['responses'])).toContain('openai-beta');
  });

  test('offers a credentials type choice only where there is one', () => {
    expect(getProviderFieldVisibility(formOf('vertex')).credentialsTypes).toBeNull();
    expect(getProviderFieldVisibility(formOf('standard')).credentialsTypes).toEqual([
      'api_key',
      'x-api-key',
      'service_account',
    ]);
    expect(getProviderFieldVisibility(formOf('bedrock')).credentialsTypes).toEqual([
      'aws_bedrock',
      'api_key',
    ]);
  });

  test('names the extra headers that mean something to the models', () => {
    const anthropic = getProviderFieldVisibility(
      formOf('standard', { api_kinds: ['messages'], client_api: 'messages' })
    ).extraHeaderNames;
    const bedrock = getProviderFieldVisibility(
      formOf('bedrock', {
        models: [toPrivateModelRow({ ...MODEL, endpoint: 'runtime-anthropic' })],
      })
    ).extraHeaderNames;
    const vertex = getProviderFieldVisibility(
      formOf('vertex', { models: [toPrivateModelRow({ ...MODEL, family: 'claude' })] })
    ).extraHeaderNames;

    expect(anthropic).toContain('anthropic-beta');
    expect(anthropic).not.toContain('openai-beta');
    // A standard provider may be a Google Cloud API; Bedrock is not.
    expect(anthropic).toContain('x-goog-user-project');
    expect(bedrock).toContain('anthropic-beta');
    expect(bedrock).not.toContain('x-goog-user-project');
    expect(vertex).toEqual(expect.arrayContaining(['anthropic-beta', 'x-goog-user-project']));
    expect(vertex).not.toContain('openai-beta');
  });
});

describe('importing models', () => {
  const connection = (form: PrivateProviderForm): ByokPrivateProviderConnection => {
    const credentialsType = PRIVATE_PROVIDER_TYPE_SPECS[form.type].credentialsTypes[0];
    const result = buildPrivateProviderConnection(form, credentialsType);
    if (!result.success) throw new Error(result.errors.join('\n'));
    return result.data;
  };

  test('is offered exactly where the provider can list its models', () => {
    const azureLike = formOf('standard', {
      base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
      api_kinds: ['responses', 'chat_completions'],
      client_api: 'responses',
    });
    const forms = [
      ...ByokPrivateProviderTypeSchema.options.map(type => formOf(type)),
      formOf('standard', { disable_url_suffix: true }),
      azureLike,
    ];

    for (const form of forms) {
      expect([form.type, canImportPrivateProviderModels(form)]).toEqual([
        form.type,
        getByokPrivateProviderModelsUrl(connection(form)) !== null,
      ]);
      expect(getProviderFieldVisibility(form).importModels).toBe(
        canImportPrivateProviderModels(form)
      );
    }
    expect(canImportPrivateProviderModels(formOf('standard'))).toBe(true);
    expect(canImportPrivateProviderModels(azureLike)).toBe(true);
    expect(canImportPrivateProviderModels(formOf('vertex'))).toBe(false);
    expect(canImportPrivateProviderModels(formOf('standard', { disable_url_suffix: true }))).toBe(
      false
    );
    expect(canImportPrivateProviderModels(formOf('bedrock'))).toBe(true);
  });
});

describe('model defaults', () => {
  test('suggests the Bedrock endpoint from the upstream id', () => {
    expect(suggestBedrockEndpoint('global.anthropic.claude-sonnet-5')).toBe('runtime-anthropic');
    expect(suggestBedrockEndpoint('zai.glm-5')).toBe('mantle-chat');
  });

  test('suggests the Vertex AI family from the upstream id', () => {
    expect(suggestVertexFamily('claude-sonnet-4-5@20250929')).toBe('claude');
    expect(suggestVertexFamily('gemini-3-pro')).toBe('gemini');
    expect(suggestVertexFamily('mistral-medium-3')).toBe('mistral');
    expect(suggestVertexFamily('codestral-2')).toBe('mistral');
    expect(suggestVertexFamily('zai-org/glm-5-maas')).toBe('other');
  });

  test('serves a model over the API of its type, endpoint or family', () => {
    const row = (change: object) => ({ ...toPrivateModelRow(MODEL), ...change });

    expect(
      getModelApiKinds(row({}), formOf('standard', { api_kinds: ['messages', 'responses'] }))
    ).toEqual(['messages', 'responses']);
    expect(getModelApiKinds(row({ endpoint: 'mantle-openai' }), formOf('bedrock'))).toEqual([
      'responses',
    ]);
    expect(getModelApiKinds(row({ internal_id: 'anthropic.claude' }), formOf('bedrock'))).toEqual([
      'messages',
    ]);
    expect(getModelApiKinds(row({ family: 'other-responses' }), formOf('vertex'))).toEqual([
      'responses',
    ]);
  });

  test('flags Mistral models in the global Vertex AI location', () => {
    const mistral = toPrivateModelRow({ ...MODEL, internal_id: 'mistral-medium-3' });

    expect(hasVertexMistralInGlobalLocation(formOf('vertex', { models: [mistral] }))).toBe(true);
    expect(
      hasVertexMistralInGlobalLocation(
        formOf('vertex', { models: [mistral], location: 'us-central1' })
      )
    ).toBe(false);
    expect(hasVertexMistralInGlobalLocation(formOf('vertex'))).toBe(false);
  });
});

describe('getModelFieldVisibility', () => {
  test('shows the endpoint for Bedrock and the family for Vertex AI', () => {
    const row = toPrivateModelRow(MODEL);

    expect(getModelFieldVisibility(row, formOf('bedrock'))).toMatchObject({
      endpoint: true,
      family: false,
    });
    expect(getModelFieldVisibility(row, formOf('vertex'))).toMatchObject({
      endpoint: false,
      family: true,
    });
    expect(getModelFieldVisibility(row, formOf('standard'))).toMatchObject({
      endpoint: false,
      family: false,
      reasoningOptions: false,
      reasoningEffortMap: false,
    });
  });

  test('shows reasoning settings for reasoning models, and an effort map that is set', () => {
    const reasoning = toPrivateModelRow({ ...MODEL, flags: ['reasoning'] });
    const mapped = { ...toPrivateModelRow(MODEL), reasoning_effort_map: [] };

    expect(getModelFieldVisibility(reasoning, formOf('standard'))).toMatchObject({
      reasoningOptions: true,
      reasoningEffortMap: true,
    });
    expect(getModelFieldVisibility(mapped, formOf('standard')).reasoningEffortMap).toBe(true);
  });
});

describe('counting settings', () => {
  test('counts the advanced provider settings that apply and differ from their defaults', () => {
    expect(countAdvancedProviderSettings(formOf('standard'))).toBe(0);
    expect(
      countAdvancedProviderSettings(
        formOf('standard', {
          api_kinds: ['chat_completions', 'responses'],
          client_api: 'responses',
          reasoning_format: 'reasoning',
          send_prompt_cache_key: true,
          send_max_completion_tokens: true,
          disable_url_suffix: true,
          extra_body: '{}',
        })
      )
    ).toBe(6);
    expect(
      countAdvancedProviderSettings(
        formOf('standard', {
          api_kinds: ['messages'],
          client_api: 'messages',
          reasoning_format: 'reasoning',
          send_max_completion_tokens: true,
        })
      )
    ).toBe(0);
    // The client API is no choice when only one API is one clients call.
    expect(
      countAdvancedProviderSettings(
        formOf('standard', {
          api_kinds: ['messages', 'generate_content'],
          client_api: 'messages',
        })
      )
    ).toBe(0);
    // Hidden settings do not count.
    expect(
      countAdvancedProviderSettings(
        formOf('bedrock', {
          reasoning_format: 'reasoning',
          send_prompt_cache_key: true,
          send_max_completion_tokens: true,
          disable_url_suffix: true,
        })
      )
    ).toBe(0);
  });

  test('counts the overrides of a model', () => {
    const row = toPrivateModelRow(MODEL);

    expect(countModelOverrides(row)).toBe(0);
    expect(countModelOverrides({ ...row, serve_catalog_models: false, extra_body: '' })).toBe(2);
    expect(countModelOverrides({ ...row, endpoint: 'mantle-chat' })).toBe(0);
  });
});

describe('sendsPromptCacheKeyOver', () => {
  test('applies to Chat Completions and Responses only', () => {
    expect(sendsPromptCacheKeyOver(['messages', 'responses'])).toBe(true);
    expect(sendsPromptCacheKeyOver(['chat_completions'])).toBe(true);
    expect(sendsPromptCacheKeyOver(['messages'])).toBe(false);
    expect(sendsPromptCacheKeyOver(['messages', 'generate_content'])).toBe(false);
    expect(sendsPromptCacheKeyOver(['chat_completions', 'generate_content'])).toBe(true);
  });
});

describe('formatTokenCount', () => {
  test.each([
    ['128000', '128K'],
    ['202752', '203K'],
    ['1000000', '1M'],
    ['1048576', '1.05M'],
    ['512', '512'],
    ['', null],
    ['0', null],
    ['abc', null],
  ])('formats %s as %s', (value, expected) => {
    expect(formatTokenCount(value)).toBe(expected);
  });
});
