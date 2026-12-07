import { describe, expect, test } from '@jest/globals';
import {
  toPrivateModelRow,
  toPrivateProviderForm,
  type PrivateProviderForm,
} from './private-provider-form';
import {
  applyPrivateProviderKind,
  countAdvancedProviderSettings,
  countModelOverrides,
  credentialsTypeForKind,
  formatTokenCount,
  getExtraHeaderNames,
  getModelFieldVisibility,
  getProviderFieldVisibility,
  inferPrivateProviderKind,
  withApiKinds,
  withModelApiKinds,
} from './private-provider-kind';

function form(change: Partial<PrivateProviderForm> = {}): PrivateProviderForm {
  return { ...toPrivateProviderForm(null), base_url: 'https://llm.example.com/v1', ...change };
}

describe('inferPrivateProviderKind', () => {
  test('a new form is OpenAI-compatible', () => {
    expect(inferPrivateProviderKind(toPrivateProviderForm(null))).toBe('openai');
  });

  test('reads Anthropic-compatible from the Messages API alone', () => {
    expect(
      inferPrivateProviderKind(form({ api_kinds: ['messages'], client_provider: 'anthropic' }))
    ).toBe('anthropic');
  });

  test('reads Azure, Bedrock and Vertex from the host', () => {
    expect(
      inferPrivateProviderKind(form({ base_url: 'https://acme.openai.azure.com/openai/v1' }))
    ).toBe('azure');
    expect(
      inferPrivateProviderKind(form({ base_url: 'https://acme.services.ai.azure.com/models' }))
    ).toBe('azure');
    expect(
      inferPrivateProviderKind(form({ base_url: 'https://bedrock-mantle.us-east-1.api.aws/v1' }))
    ).toBe('bedrock');
    expect(
      inferPrivateProviderKind(
        form({
          base_url:
            'https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi',
        })
      )
    ).toBe('vertex');
  });

  test('reads Vertex from a rawPredict request format, on any host', () => {
    expect(
      inferPrivateProviderKind(
        form({ request_format: 'vertex-anthropic', api_kinds: ['messages'] })
      )
    ).toBe('vertex');
    expect(
      inferPrivateProviderKind(
        form({ models: [{ ...toPrivateModelRow(), request_format: 'vertex-mistral' }] })
      )
    ).toBe('vertex');
  });

  test('prefers the kind the credentials type names', () => {
    expect(inferPrivateProviderKind(form(), 'aws_bedrock')).toBe('bedrock');
    expect(inferPrivateProviderKind(form(), 'service_account')).toBe('vertex');
    expect(inferPrivateProviderKind(form({ api_kinds: ['responses'] }), 'service_account')).toBe(
      'custom'
    );
  });

  test('a full request URL on a Bedrock host is OpenAI-compatible: Bedrock has none', () => {
    expect(
      inferPrivateProviderKind(
        form({
          base_url: 'https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions',
          disable_url_suffix: true,
        })
      )
    ).toBe('openai');
  });

  test('falls back to custom when a specific kind would hide a setting', () => {
    expect(
      inferPrivateProviderKind(
        form({ api_kinds: ['chat_completions', 'messages'], client_provider: 'openrouter' })
      )
    ).toBe('custom');
    expect(
      inferPrivateProviderKind(form({ api_kinds: ['messages'], disable_url_suffix: true }))
    ).toBe('custom');
  });
});

describe('withApiKinds', () => {
  test('keeps the client API when it is still supported', () => {
    const next = withApiKinds(form({ client_provider: 'openai' }), [
      'chat_completions',
      'responses',
    ]);
    expect(next.client_provider).toBe('openai');
  });

  test('moves the client API to the first supported API otherwise', () => {
    const next = withApiKinds(form({ client_provider: 'openai' }), ['messages', 'responses']);
    expect(next.client_provider).toBe('openai');
    expect(withApiKinds(form({ client_provider: 'openai' }), ['messages']).client_provider).toBe(
      'anthropic'
    );
  });

  test('keeps the prompt cache key: models may still use it, and saving drops it otherwise', () => {
    expect(withApiKinds(form({ send_prompt_cache_key: true }), ['messages'])).toMatchObject({
      send_prompt_cache_key: true,
    });
  });
});

describe('applyPrivateProviderKind', () => {
  test('Anthropic-compatible uses the Messages API only', () => {
    expect(applyPrivateProviderKind(form(), 'anthropic')).toMatchObject({
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      request_format: 'standard',
    });
  });

  test('keeps the APIs the new kind offers', () => {
    const next = applyPrivateProviderKind(
      form({ api_kinds: ['chat_completions', 'messages'] }),
      'openai'
    );
    expect(next.api_kinds).toEqual(['chat_completions']);
  });

  test('Vertex starts with the Claude rawPredict format and can switch formats', () => {
    const vertex = applyPrivateProviderKind(form(), 'vertex');
    expect(vertex).toMatchObject({
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
    expect(applyPrivateProviderKind(vertex, 'vertex', 'standard')).toMatchObject({
      request_format: 'standard',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
    });
  });

  test('leaving Vertex goes back to the standard request format', () => {
    const vertex = applyPrivateProviderKind(form(), 'vertex');
    expect(applyPrivateProviderKind(vertex, 'openai')).toMatchObject({
      request_format: 'standard',
      api_kinds: ['chat_completions'],
    });
  });

  test('turns the full request URL off for kinds without it', () => {
    expect(
      applyPrivateProviderKind(form({ disable_url_suffix: true }), 'bedrock').disable_url_suffix
    ).toBe(false);
    expect(
      applyPrivateProviderKind(form({ disable_url_suffix: true }), 'azure').disable_url_suffix
    ).toBe(true);
  });
});

describe('credentialsTypeForKind', () => {
  test('keeps a type the kind offers and switches to its default otherwise', () => {
    expect(credentialsTypeForKind('bedrock', 'api_key')).toBe('api_key');
    expect(credentialsTypeForKind('bedrock', 'x-api-key')).toBe('aws_bedrock');
    expect(credentialsTypeForKind('vertex', 'api_key')).toBe('api_key');
    expect(credentialsTypeForKind('vertex', 'aws_bedrock')).toBe('service_account');
    expect(credentialsTypeForKind('anthropic', 'aws_bedrock')).toBe('x-api-key');
  });
});

describe('getExtraHeaderNames', () => {
  test('offers the headers that mean something to the APIs', () => {
    expect(getExtraHeaderNames('anthropic', ['messages'])).toEqual([
      'anthropic-version',
      'anthropic-beta',
      'http-referer',
      'x-title',
    ]);
    expect(getExtraHeaderNames('openai', ['chat_completions'])).toEqual([
      'openai-organization',
      'openai-project',
      'openai-beta',
      'http-referer',
      'x-title',
    ]);
    expect(getExtraHeaderNames('vertex', ['messages'])).toContain('x-goog-user-project');
  });
});

describe('getProviderFieldVisibility', () => {
  test('OpenAI-compatible with one API shows the API choice and the full request URL', () => {
    const visible = getProviderFieldVisibility(form(), 'openai');
    expect(visible).toMatchObject({
      requestFormats: null,
      apiKinds: ['chat_completions', 'responses'],
      credentialsTypes: ['api_key', 'x-api-key'],
      credentialsTypeIsAdvanced: true,
      clientProvider: false,
      reasoningFormat: true,
      promptCacheKey: true,
      fullRequestUrl: true,
      importFromModels: true,
      reasoningEffortMap: false,
    });
  });

  test('two APIs show the client API and hide the full request URL', () => {
    const visible = getProviderFieldVisibility(
      form({ api_kinds: ['chat_completions', 'responses'] }),
      'openai'
    );
    expect(visible.clientProvider).toBe(true);
    expect(visible.fullRequestUrl).toBe(false);
  });

  test('a full request URL that is on stays visible, and hides the /models import', () => {
    const visible = getProviderFieldVisibility(
      form({ api_kinds: ['chat_completions', 'responses'], disable_url_suffix: true }),
      'azure'
    );
    expect(visible.fullRequestUrl).toBe(true);
    expect(visible.importFromModels).toBe(false);
  });

  test('Azure and Vertex hide the /models import: their lists do not name usable models', () => {
    expect(getProviderFieldVisibility(form(), 'azure').importFromModels).toBe(false);
    expect(
      getProviderFieldVisibility(applyPrivateProviderKind(form(), 'vertex', 'standard'), 'vertex')
        .importFromModels
    ).toBe(false);
    expect(getProviderFieldVisibility(form(), 'bedrock').importFromModels).toBe(true);
  });

  test('Anthropic-compatible hides the API choices and Chat Completions settings', () => {
    const visible = getProviderFieldVisibility(
      applyPrivateProviderKind(form(), 'anthropic'),
      'anthropic'
    );
    expect(visible).toMatchObject({
      apiKinds: null,
      clientProvider: false,
      reasoningFormat: false,
      promptCacheKey: false,
      fullRequestUrl: false,
    });
  });

  test('Vertex rawPredict offers model families and hides API settings and the import', () => {
    const visible = getProviderFieldVisibility(
      applyPrivateProviderKind(form(), 'vertex'),
      'vertex'
    );
    expect(visible).toMatchObject({
      requestFormats: ['vertex-anthropic', 'vertex-mistral', 'standard'],
      apiKinds: null,
      credentialsTypes: ['service_account', 'api_key', 'x-api-key'],
      reasoningFormat: false,
      promptCacheKey: false,
      fullRequestUrl: false,
      importFromModels: false,
    });
  });

  test('custom shows the credentials type as a basic setting', () => {
    const visible = getProviderFieldVisibility(form(), 'custom');
    expect(visible.credentialsTypeIsAdvanced).toBe(false);
    expect(visible.apiKinds).toEqual(['chat_completions', 'messages', 'responses']);
  });

  test('the reasoning effort map shows once a model supports reasoning', () => {
    const reasoningModel = { ...toPrivateModelRow(), flags: ['reasoning' as const] };
    expect(
      getProviderFieldVisibility(form({ models: [reasoningModel] }), 'openai').reasoningEffortMap
    ).toBe(true);
  });
});

describe('countAdvancedProviderSettings', () => {
  test('counts only settings that apply and differ from their defaults', () => {
    expect(countAdvancedProviderSettings(form(), 'openai')).toBe(0);
    expect(
      countAdvancedProviderSettings(
        form({
          extra_body: '{"top_k": 40}',
          send_prompt_cache_key: true,
          reasoning_format: 'reasoning',
        }),
        'openai'
      )
    ).toBe(3);
    // The new-provider default reasoning format is not counted.
    expect(
      countAdvancedProviderSettings(
        form({ reasoning_format: toPrivateProviderForm(null).reasoning_format }),
        'openai'
      )
    ).toBe(0);
    // A reasoning format does not apply without Chat Completions.
    expect(
      countAdvancedProviderSettings(
        form({ api_kinds: ['messages'], reasoning_format: 'reasoning-content' }),
        'anthropic'
      )
    ).toBe(0);
  });
});

describe('getModelFieldVisibility', () => {
  test('a plain model under OpenAI-compatible', () => {
    const row = toPrivateModelRow();
    expect(getModelFieldVisibility(row, form(), 'openai')).toMatchObject({
      requestFormats: null,
      apiKinds: ['chat_completions', 'responses'],
      clientProvider: false,
      reasoningFormat: true,
      promptCacheKey: true,
      fullRequestUrl: true,
      reasoningOptions: false,
      reasoningEffortMap: false,
    });
  });

  test('a set override shows even where it would otherwise be hidden', () => {
    const row = { ...toPrivateModelRow(), client_provider: 'openai' as const, api_kinds: null };
    expect(getModelFieldVisibility(row, form(), 'openai').clientProvider).toBe(true);
    const anthropic = applyPrivateProviderKind(form(), 'anthropic');
    expect(getModelFieldVisibility(toPrivateModelRow(), anthropic, 'anthropic').apiKinds).toBe(
      null
    );
    expect(
      getModelFieldVisibility(
        { ...toPrivateModelRow(), api_kinds: ['chat_completions'] },
        anthropic,
        'anthropic'
      ).apiKinds
    ).toEqual(['chat_completions', 'messages', 'responses']);
  });

  test('a model on a rawPredict format hides the API settings', () => {
    const vertex = applyPrivateProviderKind(form(), 'vertex', 'standard');
    const row = { ...toPrivateModelRow(), request_format: 'vertex-anthropic' as const };
    expect(getModelFieldVisibility(row, vertex, 'vertex')).toMatchObject({
      requestFormats: ['vertex-anthropic', 'vertex-mistral', 'standard'],
      apiKinds: null,
      clientProvider: false,
      reasoningFormat: false,
      promptCacheKey: false,
      fullRequestUrl: false,
    });
  });

  test('reasoning settings show for reasoning models', () => {
    const row = { ...toPrivateModelRow(), flags: ['reasoning' as const] };
    expect(getModelFieldVisibility(row, form(), 'openai')).toMatchObject({
      reasoningOptions: true,
      reasoningEffortMap: true,
    });
  });
});

describe('countModelOverrides', () => {
  test('counts the overrides a model sets', () => {
    expect(countModelOverrides(toPrivateModelRow())).toBe(0);
    expect(
      countModelOverrides({
        ...toPrivateModelRow(),
        base_url: 'https://x.example/v1',
        extra_headers: [],
      })
    ).toBe(2);
  });
});

describe('formatTokenCount', () => {
  test('abbreviates thousands and millions', () => {
    expect(formatTokenCount('128000')).toBe('128K');
    expect(formatTokenCount('1050000')).toBe('1.05M');
    expect(formatTokenCount('202752')).toBe('203K');
    expect(formatTokenCount('512')).toBe('512');
    expect(formatTokenCount('')).toBeNull();
    expect(formatTokenCount('abc')).toBeNull();
  });
});

describe('settings a model inherits stay visible and valid', () => {
  test('a model narrowed to one API that the inherited client API is not shows the client API', () => {
    const row = { ...toPrivateModelRow(), api_kinds: ['responses' as const] };
    expect(getModelFieldVisibility(row, form(), 'openai').clientProvider).toBe(true);
  });

  test('narrowing a model to one API moves an incompatible inherited client API with it', () => {
    expect(withModelApiKinds(toPrivateModelRow(), form(), ['responses'])).toMatchObject({
      api_kinds: ['responses'],
      client_provider: 'openai',
    });
    // A compatible inherited client API stays inherited.
    expect(
      withModelApiKinds(toPrivateModelRow(), form(), ['chat_completions', 'responses'])
        .client_provider
    ).toBeNull();
  });

  test('provider defaults a Chat Completions model inherits show under a Messages provider', () => {
    const chatModel = {
      ...toPrivateModelRow(),
      api_kinds: ['chat_completions' as const],
      client_provider: 'openrouter' as const,
    };
    const messagesProvider = form({
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      models: [chatModel],
    });
    expect(getProviderFieldVisibility(messagesProvider, 'custom')).toMatchObject({
      reasoningFormat: true,
      promptCacheKey: true,
    });
    // A model that overrides both does not keep them visible.
    const ownSettings = {
      ...chatModel,
      reasoning_format: 'reasoning' as const,
      send_prompt_cache_key: false,
    };
    expect(
      getProviderFieldVisibility({ ...messagesProvider, models: [ownSettings] }, 'custom')
    ).toMatchObject({ reasoningFormat: false, promptCacheKey: false });
  });

  test('switching the provider to Messages keeps a prompt cache key a model still inherits', () => {
    const chatModel = {
      ...toPrivateModelRow(),
      api_kinds: ['chat_completions' as const],
      client_provider: 'openrouter' as const,
    };
    expect(
      withApiKinds(form({ send_prompt_cache_key: true, models: [chatModel] }), ['messages'])
        .send_prompt_cache_key
    ).toBe(true);
  });

  test('a model override to an API the kind does not offer makes the kind custom', () => {
    const messagesModel = {
      ...toPrivateModelRow(),
      api_kinds: ['messages' as const],
      client_provider: 'anthropic' as const,
    };
    expect(inferPrivateProviderKind(form({ models: [messagesModel] }))).toBe('custom');
  });

  test('model API checkboxes include every API the model saved', () => {
    const messagesModel = { ...toPrivateModelRow(), api_kinds: ['messages' as const] };
    expect(getModelFieldVisibility(messagesModel, form(), 'openai').apiKinds).toContain('messages');
  });

  test('Vertex can replace credentials with an API key', () => {
    const vertex = applyPrivateProviderKind(form(), 'vertex');
    expect(getProviderFieldVisibility(vertex, 'vertex').credentialsTypes).toEqual([
      'service_account',
      'api_key',
      'x-api-key',
    ]);
  });

  test('switching to custom keeps a Vertex rawPredict request format', () => {
    const vertex = applyPrivateProviderKind(form(), 'vertex');
    expect(applyPrivateProviderKind(vertex, 'custom')).toMatchObject({
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
  });

  test('custom offers every request format for a fresh model and the provider', () => {
    expect(getModelFieldVisibility(toPrivateModelRow(), form(), 'custom').requestFormats).toEqual([
      'standard',
      'vertex-anthropic',
      'vertex-mistral',
    ]);
    expect(getProviderFieldVisibility(form(), 'custom').requestFormats).toEqual([
      'standard',
      'vertex-anthropic',
      'vertex-mistral',
    ]);
  });
});
