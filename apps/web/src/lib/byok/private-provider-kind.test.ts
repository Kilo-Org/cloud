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
  applyPrivateProviderType,
  canImportPrivateProviderModels,
  countAdvancedProviderSettings,
  countModelOverrides,
  credentialsTypeForType,
  formatTokenCount,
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
    ...applyPrivateProviderType(
      {
        ...toPrivateProviderForm(null),
        name: 'P',
        base_url: 'https://api.example.com/v1',
        region: 'us-east-1',
        project: 'my-project',
        location: 'global',
        models: [toPrivateModelRow(MODEL)],
      },
      type
    ),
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
    expect(PRIVATE_PROVIDER_TYPE_SPECS['anthropic-compatible'].credentialsTypes[0]).toBe(
      'x-api-key'
    );
    expect(PRIVATE_PROVIDER_TYPE_SPECS.bedrock.credentialsTypes[0]).toBe('aws_bedrock');
  });

  test('labels each type', () => {
    expect(
      ByokPrivateProviderTypeSchema.options.map(type => PRIVATE_PROVIDER_TYPE_SPECS[type].label)
    ).toEqual([
      'OpenAI-compatible',
      'Anthropic-compatible',
      'Mistral',
      'Azure OpenAI or Foundry',
      'Amazon Bedrock',
      'Google Vertex AI',
      'Custom',
    ]);
  });
});

describe('credentialsTypeForType', () => {
  test('keeps a credentials type the type takes, else takes its default', () => {
    expect(credentialsTypeForType('openai-compatible', 'x-api-key')).toBe('x-api-key');
    expect(credentialsTypeForType('vertex', 'x-api-key')).toBe('service_account');
    expect(credentialsTypeForType('bedrock', 'api_key')).toBe('api_key');
    expect(credentialsTypeForType('mistral', 'aws_bedrock')).toBe('api_key');
  });
});

describe('applyPrivateProviderType', () => {
  test('narrows the APIs to the ones the type offers, keeping the client API among them', () => {
    const custom = formOf('custom', {
      api_kinds: ['messages', 'responses'],
      client_api: 'messages',
    });

    expect(applyPrivateProviderType(custom, 'azure')).toMatchObject({
      type: 'azure',
      api_kinds: ['responses'],
      client_api: 'responses',
    });
    expect(
      applyPrivateProviderType({ ...custom, api_kinds: ['messages'] }, 'openai-compatible')
    ).toMatchObject({ api_kinds: ['chat_completions'], client_api: 'chat_completions' });
  });

  test("fills in Mistral's base URL when there is none", () => {
    expect(applyPrivateProviderType(toPrivateProviderForm(null), 'mistral').base_url).toBe(
      'https://api.mistral.ai/v1'
    );
    expect(formOf('mistral').base_url).toBe('https://api.example.com/v1');
  });
});

describe('withApiKinds', () => {
  test('keeps the client API one of the supported APIs', () => {
    const form = formOf('openai-compatible', {
      api_kinds: ['chat_completions', 'responses'],
      client_api: 'responses',
    });

    expect(withApiKinds(form, ['chat_completions']).client_api).toBe('chat_completions');
    expect(withApiKinds(form, ['responses', 'chat_completions']).client_api).toBe('responses');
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
        fullRequestUrl: visible.fullRequestUrl,
        modelEndpoint: visible.modelEndpoint,
        modelFamily: visible.modelFamily,
      })
        .filter(([, value]) => value)
        .map(([key]) => key);
    };

    expect(shown('openai-compatible')).toEqual([
      'baseUrl',
      'apiKinds',
      'reasoningFormat',
      'promptCacheKey',
    ]);
    expect(shown('azure')).toEqual(['baseUrl', 'apiKinds', 'reasoningFormat', 'promptCacheKey']);
    expect(shown('custom')).toEqual([
      'baseUrl',
      'apiKinds',
      'reasoningFormat',
      'promptCacheKey',
      'fullRequestUrl',
    ]);
    expect(shown('anthropic-compatible')).toEqual(['baseUrl']);
    expect(shown('mistral')).toEqual(['baseUrl']);
    expect(shown('bedrock')).toEqual(['region', 'modelEndpoint']);
    expect(shown('vertex')).toEqual(['vertexLocation', 'modelFamily']);
  });

  test('offers the API choices of the type', () => {
    expect(getProviderFieldVisibility(formOf('openai-compatible')).apiKinds).toEqual([
      'chat_completions',
      'responses',
    ]);
    expect(getProviderFieldVisibility(formOf('custom')).apiKinds).toEqual([
      'chat_completions',
      'messages',
      'responses',
    ]);
  });

  test('shows the client API only with a choice, and the reasoning format only for Chat Completions', () => {
    const one = getProviderFieldVisibility(formOf('openai-compatible'));
    const both = getProviderFieldVisibility(
      formOf('openai-compatible', { api_kinds: ['chat_completions', 'responses'] })
    );
    const responses = getProviderFieldVisibility(
      formOf('openai-compatible', { api_kinds: ['responses'], client_api: 'responses' })
    );
    const messages = getProviderFieldVisibility(
      formOf('custom', { api_kinds: ['messages'], client_api: 'messages' })
    );

    expect([one.clientApi, both.clientApi]).toEqual([false, true]);
    expect([one.reasoningFormat, responses.reasoningFormat]).toEqual([true, false]);
    expect(messages.promptCacheKey).toBe(false);
  });

  test('offers a credentials type choice only where there is one', () => {
    expect(getProviderFieldVisibility(formOf('mistral')).credentialsTypes).toBeNull();
    expect(getProviderFieldVisibility(formOf('bedrock')).credentialsTypes).toEqual([
      'aws_bedrock',
      'api_key',
    ]);
  });

  test('names the extra headers that mean something to the models', () => {
    const anthropic = getProviderFieldVisibility(formOf('anthropic-compatible')).extraHeaderNames;
    const vertex = getProviderFieldVisibility(
      formOf('vertex', { models: [toPrivateModelRow({ ...MODEL, family: 'claude' })] })
    ).extraHeaderNames;

    expect(anthropic).toContain('anthropic-beta');
    expect(anthropic).not.toContain('openai-beta');
    expect(anthropic).not.toContain('x-goog-user-project');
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
    const forms = [
      ...ByokPrivateProviderTypeSchema.options.map(type => formOf(type)),
      formOf('custom', { disable_url_suffix: true }),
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
    expect(canImportPrivateProviderModels(formOf('azure'))).toBe(false);
    expect(canImportPrivateProviderModels(formOf('vertex'))).toBe(false);
    expect(canImportPrivateProviderModels(formOf('custom', { disable_url_suffix: true }))).toBe(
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

    expect(getModelApiKinds(row({}), formOf('anthropic-compatible'))).toEqual(['messages']);
    expect(getModelApiKinds(row({}), formOf('mistral'))).toEqual(['chat_completions']);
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
    expect(getModelFieldVisibility(row, formOf('openai-compatible'))).toMatchObject({
      endpoint: false,
      family: false,
      reasoningOptions: false,
      reasoningEffortMap: false,
    });
  });

  test('shows reasoning settings for reasoning models, and an effort map that is set', () => {
    const reasoning = toPrivateModelRow({ ...MODEL, flags: ['reasoning'] });
    const mapped = { ...toPrivateModelRow(MODEL), reasoning_effort_map: [] };

    expect(getModelFieldVisibility(reasoning, formOf('custom'))).toMatchObject({
      reasoningOptions: true,
      reasoningEffortMap: true,
    });
    expect(getModelFieldVisibility(mapped, formOf('custom')).reasoningEffortMap).toBe(true);
  });
});

describe('counting settings', () => {
  test('counts the advanced provider settings that apply and differ from their defaults', () => {
    expect(countAdvancedProviderSettings(formOf('openai-compatible'))).toBe(0);
    expect(
      countAdvancedProviderSettings(
        formOf('openai-compatible', {
          api_kinds: ['chat_completions', 'responses'],
          client_api: 'responses',
          reasoning_format: 'reasoning',
          send_prompt_cache_key: true,
          extra_body: '{}',
        })
      )
    ).toBe(4);
    // Hidden settings do not count.
    expect(
      countAdvancedProviderSettings(
        formOf('bedrock', { reasoning_format: 'reasoning', send_prompt_cache_key: true })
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
