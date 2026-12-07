import { describe, expect, test } from '@jest/globals';
import {
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  type ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import {
  EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
  addToImportSelection,
  applyModelsDevProposal,
  buildPrivateProviderCredentials,
  buildPrivateProviderDefinition,
  countNewModels,
  describeImportAction,
  findUnlistedRows,
  getCatalogModeModelIds,
  getImportCapacity,
  isPrivateModelInCatalogMode,
  getReasoningOptionEfforts,
  hasReasoningOptionChoice,
  mergeImportedModels,
  removalLeavesNoModel,
  settingsForRequestFormat,
  setReasoningOptionEffort,
  setReasoningToggleOption,
  suggestCredentialsType,
  sendsPromptCacheKeyOver,
  setPrivateModelFlag,
  toPrivateProviderForm,
  toPrivateModelRow,
} from './private-provider-form';

const MODEL = {
  id: 'my-model',
  internal_id: 'My-Model',
  context_length: 100000,
  max_completion_tokens: 8000,
};

describe('sendsPromptCacheKeyOver', () => {
  test('applies to Chat Completions and Responses only', () => {
    expect(sendsPromptCacheKeyOver(['messages', 'responses'])).toBe(true);
    expect(sendsPromptCacheKeyOver(['chat_completions'])).toBe(true);
    expect(sendsPromptCacheKeyOver(['messages'])).toBe(false);
  });
});

describe('buildPrivateProviderDefinition', () => {
  const VERTEX_PROVIDER = {
    ...toPrivateProviderForm(null),
    name: 'Vertex',
    base_url: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global',
    request_format: 'vertex-anthropic' as const,
    api_kinds: ['messages' as const],
    client_provider: 'anthropic' as const,
    reasoning_format: 'reasoning-content' as const,
    send_prompt_cache_key: true,
  };

  test('keeps Chat Completions defaults a standard model inherits under a Vertex format', () => {
    const definition = buildPrivateProviderDefinition({
      ...VERTEX_PROVIDER,
      models: [
        toPrivateModelRow({
          ...MODEL,
          internal_id: 'my-model',
          request_format: 'standard',
          api_kinds: ['chat_completions'],
          client_provider: 'openrouter',
        }),
      ],
    });
    expect(definition.success && definition.data).toMatchObject({
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: true,
    });
  });

  test('drops Chat Completions defaults no model of a Vertex format can use', () => {
    const definition = buildPrivateProviderDefinition({
      ...VERTEX_PROVIDER,
      models: [toPrivateModelRow({ ...MODEL, internal_id: 'my-model' })],
    });
    expect(definition.success && definition.data).toMatchObject({
      reasoning_format: 'reasoning-details',
    });
    expect(definition.success && definition.data.send_prompt_cache_key).toBeUndefined();
  });

  test('builds a definition and leaves unset overrides out', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: ' Gateway ',
      base_url: ' https://api.example.com/v1 ',
      models: [toPrivateModelRow(MODEL)],
    };

    expect(buildPrivateProviderDefinition(form)).toEqual({
      success: true,
      data: {
        name: 'Gateway',
        base_url: 'https://api.example.com/v1',
        api_kinds: ['chat_completions'],
        client_provider: 'openrouter',
        // A new provider does not send OpenRouter's `reasoning` object, which most upstreams reject.
        reasoning_format: 'reasoning-content',
        models: [MODEL],
      },
    });
  });

  test('round-trips a stored definition with model overrides', () => {
    const definition = {
      name: 'Gateway',
      base_url: 'https://api.example.com/v1',
      api_kinds: ['chat_completions' as const, 'messages' as const],
      client_provider: 'anthropic' as const,
      reasoning_format: 'reasoning-content' as const,
      send_prompt_cache_key: true,
      models: [
        {
          ...MODEL,
          name: 'Mine',
          flags: ['vision' as const, 'recommended' as const],
          api_kinds: ['chat_completions' as const],
          client_provider: 'openrouter' as const,
          send_prompt_cache_key: false,
        },
        {
          ...MODEL,
          id: 'other-host',
          base_url: 'https://other.example.com/anthropic/v1',
          serve_catalog_models: false,
        },
        { ...MODEL, id: 'openai/gpt-5-nano', serve_catalog_models: true },
      ],
    };

    expect(buildPrivateProviderDefinition(toPrivateProviderForm(definition))).toEqual({
      success: true,
      data: definition,
    });
  });

  test('leaves request_format out of a definition without one', () => {
    const definition = {
      name: 'Gateway',
      base_url: 'https://api.example.com/v1',
      api_kinds: ['chat_completions' as const],
      client_provider: 'openrouter' as const,
      reasoning_format: 'reasoning-details' as const,
      models: [MODEL],
    };

    const form = toPrivateProviderForm(definition);
    const result = buildPrivateProviderDefinition(form);

    expect(form.request_format).toBe('standard');
    expect(result).toEqual({ success: true, data: definition });
    expect(result.success && Object.keys(result.data)).not.toContain('request_format');
    expect(result.success && Object.keys(result.data.models[0])).not.toContain('request_format');
  });

  test('round-trips provider-level and per-model request formats', () => {
    const definition = {
      name: 'Vertex',
      base_url: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global',
      request_format: 'vertex-anthropic' as const,
      api_kinds: ['messages' as const],
      client_provider: 'anthropic' as const,
      reasoning_format: 'reasoning-details' as const,
      models: [
        { ...MODEL, id: 'claude', internal_id: 'claude-sonnet-4-5@20250929' },
        {
          ...MODEL,
          id: 'mistral',
          internal_id: 'mistral-medium-3',
          base_url:
            'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1',
          request_format: 'vertex-mistral' as const,
          api_kinds: ['chat_completions' as const],
          client_provider: 'openrouter' as const,
        },
      ],
    };

    const form = toPrivateProviderForm(definition);

    expect(form.request_format).toBe('vertex-anthropic');
    expect(form.models.map(row => row.request_format)).toEqual([null, 'vertex-mistral']);
    expect(buildPrivateProviderDefinition(form)).toEqual({ success: true, data: definition });
  });

  test('saves the APIs a Vertex AI format decides and none of the settings it does not use', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: 'Vertex',
      base_url: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global',
      send_prompt_cache_key: true,
      models: [
        {
          ...toPrivateModelRow({ ...MODEL, internal_id: 'claude-sonnet-4-5@20250929' }),
          request_format: 'vertex-anthropic' as const,
          // Hidden for a Vertex AI format, kept for when the model leaves it.
          api_kinds: ['responses' as const],
          client_provider: 'openai' as const,
          reasoning_format: 'reasoning-content' as const,
          send_prompt_cache_key: true,
          disable_url_suffix: true,
        },
      ],
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result.success && result.data.models[0]).toEqual({
      ...MODEL,
      internal_id: 'claude-sonnet-4-5@20250929',
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
    expect(form.models[0].api_kinds).toEqual(['responses']);
    expect(
      buildPrivateProviderDefinition({
        ...form,
        models: [{ ...form.models[0], request_format: null }],
      })
    ).toMatchObject({
      success: true,
      data: {
        models: [
          {
            api_kinds: ['responses'],
            client_provider: 'openai',
            reasoning_format: 'reasoning-content',
            send_prompt_cache_key: true,
          },
        ],
      },
    });
  });

  test('saves the APIs of a provider-level Vertex AI format, without a prompt cache key', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: 'Vertex',
      base_url: 'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1',
      request_format: 'vertex-mistral' as const,
      api_kinds: ['chat_completions' as const, 'messages' as const],
      reasoning_format: 'gemini-thought' as const,
      send_prompt_cache_key: true,
      models: [toPrivateModelRow({ ...MODEL, internal_id: 'mistral-medium-3' })],
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result).toEqual({
      success: true,
      data: {
        name: 'Vertex',
        base_url: form.base_url,
        request_format: 'vertex-mistral',
        api_kinds: ['chat_completions'],
        client_provider: 'openrouter',
        reasoning_format: 'reasoning-details',
        models: [{ ...MODEL, internal_id: 'mistral-medium-3' }],
      },
    });
  });

  test('names the model and field of each problem', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: 'Gateway',
      base_url: 'https://api.example.com/v1/',
      models: [toPrivateModelRow({ ...MODEL, id: 'Bad ID' }), toPrivateModelRow()],
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        'Base URL: must not end with a slash',
        'Model 1 (Bad ID), Model ID: Model IDs may only contain lowercase letters, digits, and . / _ -',
        expect.stringMatching(/^Model 2, Upstream model ID: /),
        expect.stringMatching(/^Model 2, Context window: /),
      ])
    );
  });
});

test('treats a row whose only change is a request format as touched', () => {
  const imported = [{ ...MODEL, id: 'imported', internal_id: 'Imported' }];

  expect(
    mergeImportedModels([{ ...toPrivateModelRow(), request_format: 'vertex-mistral' }], imported)
  ).toHaveLength(2);
});

describe('request options', () => {
  const provider = {
    name: 'Gateway',
    base_url: 'https://x.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=1',
    api_kinds: ['chat_completions' as const],
    client_provider: 'openrouter' as const,
    reasoning_format: 'reasoning-content' as const,
  };
  const reasoningModel = { ...MODEL, flags: ['reasoning' as const] };

  function formFor(definition: Record<string, unknown>) {
    return toPrivateProviderForm({ ...provider, models: [MODEL], ...definition } as never);
  }

  test('an old definition without request options builds to exactly itself', () => {
    const definition = {
      ...provider,
      models: [{ ...MODEL, name: 'Mine', flags: ['vision' as const] }],
    };

    const result = buildPrivateProviderDefinition(toPrivateProviderForm(definition));

    expect(result).toEqual({ success: true, data: definition });
    expect(result.success && Object.keys(result.data).sort()).toEqual(
      Object.keys(definition).sort()
    );
    expect(result.success && Object.keys(result.data.models[0]).sort()).toEqual(
      ['context_length', 'flags', 'id', 'internal_id', 'max_completion_tokens', 'name'].sort()
    );
  });

  test('round-trips provider-level request options', () => {
    const definition = {
      ...provider,
      disable_url_suffix: true,
      extra_headers: { 'anthropic-version': '2023-06-01', 'x-title': 'Kilo' },
      extra_body: { top_k: 40, thinking: { type: 'enabled' } },
      remove_from_body: ['tools.*.function.strict', 'stream_options'],
      reasoning_effort_map: { xhigh: 'high' as const, max: 'high' as const },
      models: [MODEL],
    };

    const form = toPrivateProviderForm(definition);

    expect(form).toMatchObject({
      disable_url_suffix: true,
      extra_headers: [
        { name: 'anthropic-version', value: '2023-06-01' },
        { name: 'x-title', value: 'Kilo' },
      ],
      remove_from_body: 'tools.*.function.strict\nstream_options',
    });
    expect(form.models[0]).toMatchObject({
      disable_url_suffix: null,
      extra_headers: null,
      extra_body: null,
      remove_from_body: null,
      reasoning_effort_map: null,
      reasoning_options: null,
    });
    expect(buildPrivateProviderDefinition(form)).toEqual({ success: true, data: definition });
  });

  test('round-trips model-level request options, including overrides that clear the provider', () => {
    const definition: ByokPrivateProviderDefinition = {
      ...provider,
      disable_url_suffix: true,
      extra_headers: { 'x-title': 'Kilo' },
      extra_body: { top_k: 40 },
      remove_from_body: ['stream_options'],
      reasoning_effort_map: { max: 'high' as const },
      models: [
        {
          ...reasoningModel,
          disable_url_suffix: false,
          extra_headers: { 'openai-beta': 'assistants=v2' },
          extra_body: { top_p: 0.5 },
          remove_from_body: ['tools.*.function.strict'],
          reasoning_effort_map: { xhigh: 'high' as const },
          reasoning_options: [
            { type: 'effort' as const, values: ['low' as const, 'high' as const] },
            { type: 'toggle' as const },
          ],
        },
        {
          ...MODEL,
          id: 'cleared',
          extra_headers: {},
          extra_body: {},
          remove_from_body: [],
          reasoning_effort_map: {},
        },
      ],
    };

    expect(buildPrivateProviderDefinition(toPrivateProviderForm(definition))).toEqual({
      success: true,
      data: definition,
    });
  });

  test('ignores blank rows and lines, and trims', () => {
    const form = {
      ...formFor({}),
      extra_headers: [
        { name: '', value: '' },
        { name: ' x-title ', value: ' Kilo ' },
      ],
      remove_from_body: '\n  a.b  \n\n',
      reasoning_effort_map: [{ from: '' as const, to: '' as const }],
      extra_body: '  ',
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result.success && result.data).toMatchObject({
      extra_headers: { 'x-title': 'Kilo' },
      remove_from_body: ['a.b'],
    });
    expect(result.success && result.data).not.toHaveProperty('extra_body');
    expect(result.success && result.data).not.toHaveProperty('reasoning_effort_map');
  });

  test('drops reasoning options of a model without the reasoning flag', () => {
    const form = {
      ...formFor({}),
      models: [{ ...toPrivateModelRow(MODEL), reasoning_options: [{ type: 'toggle' as const }] }],
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result.success && result.data.models[0]).not.toHaveProperty('reasoning_options');
  });

  test('requires a choice in explicit reasoning options', () => {
    const row = { ...toPrivateModelRow(reasoningModel), reasoning_options: [] };

    const result = buildPrivateProviderDefinition({ ...formFor({}), models: [row] });

    expect(result).toEqual({
      success: false,
      errors: [
        'Model 1 (my-model), Reasoning options: select an effort or the on/off option, or follow the guess from the model ID',
      ],
    });
  });

  test('reports extra body that is not a JSON object, labelled with its field', () => {
    const invalid = buildPrivateProviderDefinition({ ...formFor({}), extra_body: '{"a": ' });
    const array = buildPrivateProviderDefinition({
      ...formFor({}),
      models: [{ ...toPrivateModelRow(MODEL), extra_body: '[1]' }],
    });

    expect(invalid.success).toBe(false);
    expect(!invalid.success && invalid.errors).toEqual([
      expect.stringMatching(/^Extra body fields: not valid JSON/),
    ]);
    expect(array).toEqual({
      success: false,
      errors: [
        'Model 1 (my-model), Extra body fields: must be a JSON object, such as {"top_k": 40}',
      ],
    });
  });

  test('reports incomplete and duplicate rows', () => {
    const result = buildPrivateProviderDefinition({
      ...formFor({}),
      extra_headers: [
        { name: 'x-title', value: '' },
        { name: '', value: 'v' },
        { name: 'x-title', value: 'a' },
        { name: 'X-Title', value: 'b' },
      ],
      reasoning_effort_map: [
        { from: 'max', to: '' },
        { from: 'xhigh', to: 'high' },
        { from: 'xhigh', to: 'low' },
      ],
    });

    expect(!result.success && result.errors).toEqual([
      'Extra headers: enter a value for x-title',
      'Extra headers: choose a header name for each value',
      'Extra headers: X-Title is set more than once',
      'Reasoning effort map: choose both efforts of each row',
      'Reasoning effort map: xhigh is mapped more than once',
    ]);
  });

  test('gives readable errors for a disallowed header, at both levels', () => {
    const headers = [{ name: 'Authorization', value: 'Bearer x' }];
    const provider = buildPrivateProviderDefinition({ ...formFor({}), extra_headers: headers });
    const model = buildPrivateProviderDefinition({
      ...formFor({}),
      models: [{ ...toPrivateModelRow(MODEL), extra_headers: headers }],
    });

    expect(!provider.success && provider.errors).toEqual([
      expect.stringMatching(
        /^Extra headers: Header Authorization is not allowed\. Allowed headers: /
      ),
    ]);
    expect(!model.success && model.errors).toEqual([
      expect.stringMatching(
        /^Model 1 \(my-model\), Extra headers: Header Authorization is not allowed\./
      ),
    ]);
  });

  test('gives readable errors for reserved body fields and body paths', () => {
    const result = buildPrivateProviderDefinition({
      ...formFor({}),
      extra_body: '{"user": "x"}',
      remove_from_body: 'ok\na..b',
      models: [{ ...toPrivateModelRow(MODEL), extra_body: '{"metadata": {"user_id": "x"}}' }],
    });

    expect(!result.success && result.errors).toEqual([
      'Extra body fields: Field user is not allowed',
      'Remove from body, a..b: Path segments must not be empty',
      'Model 1 (my-model), Extra body fields: Field metadata.user_id is not allowed',
    ]);
  });

  test('explains that a full request URL needs exactly one supported API', () => {
    const result = buildPrivateProviderDefinition({
      ...formFor({}),
      api_kinds: ['chat_completions', 'messages'],
      disable_url_suffix: true,
    });

    expect(!result.success && result.errors).toEqual([
      'Supported APIs: A base URL used as the full request URL supports one API only; select one supported API',
    ]);
  });

  test('treats a row with only a request option as touched', () => {
    const imported = [{ ...MODEL, id: 'imported', internal_id: 'Imported' }];
    const changes = [
      { disable_url_suffix: true },
      { extra_headers: [] },
      { extra_body: '' },
      { remove_from_body: '' },
      { reasoning_effort_map: [] },
      { reasoning_options: [{ type: 'toggle' as const }] },
    ];

    for (const change of changes) {
      expect(mergeImportedModels([{ ...toPrivateModelRow(), ...change }], imported)).toHaveLength(
        2
      );
    }
  });

  test('edits reasoning options', () => {
    const efforts = setReasoningOptionEffort([], 'high', true);
    const both = setReasoningOptionEffort(
      setReasoningOptionEffort(efforts, 'low', true),
      'xhigh',
      true
    );
    const withToggle = setReasoningToggleOption(both, true);

    expect(getReasoningOptionEfforts(withToggle)).toEqual(['low', 'high', 'xhigh']);
    expect(withToggle).toEqual([
      { type: 'effort', values: ['low', 'high', 'xhigh'] },
      { type: 'toggle' },
    ]);
    expect(setReasoningOptionEffort(withToggle, 'low', false)).toEqual([
      { type: 'effort', values: ['high', 'xhigh'] },
      { type: 'toggle' },
    ]);
    expect(
      setReasoningOptionEffort([{ type: 'effort', values: ['default', 'low'] }], 'high', true)
    ).toEqual([{ type: 'effort', values: ['default', 'low', 'high'] }]);
    expect(hasReasoningOptionChoice(setReasoningOptionEffort(efforts, 'high', false))).toBe(false);
    expect(hasReasoningOptionChoice([{ type: 'toggle' }])).toBe(true);
  });
});

test('treats a row whose only change is a model base URL or catalog mode as touched', () => {
  const imported = [{ ...MODEL, id: 'imported', internal_id: 'Imported' }];

  expect(
    mergeImportedModels([{ ...toPrivateModelRow(), base_url: 'https://x.example/v1' }], imported)
  ).toHaveLength(2);
  expect(
    mergeImportedModels([{ ...toPrivateModelRow(), serve_catalog_models: true }], imported)
  ).toHaveLength(2);
  expect(mergeImportedModels([toPrivateModelRow()], imported)).toHaveLength(1);
});

describe('settingsForRequestFormat', () => {
  test('gives the APIs a Vertex AI format needs and nothing for standard', () => {
    expect(settingsForRequestFormat('standard')).toBeNull();
    expect(settingsForRequestFormat('vertex-anthropic')).toEqual({
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
    expect(settingsForRequestFormat('vertex-mistral')).toEqual({
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
    });
  });

  test('keeps a form valid when its request format is chosen', () => {
    const base = {
      ...toPrivateProviderForm(null),
      name: 'Vertex',
      base_url: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global',
      models: [toPrivateModelRow({ ...MODEL, internal_id: 'claude-sonnet-4-5@20250929' })],
    };

    for (const format of ['vertex-anthropic', 'vertex-mistral'] as const) {
      const form = { ...base, request_format: format, ...settingsForRequestFormat(format) };
      expect(buildPrivateProviderDefinition(form).success).toBe(true);
    }
  });
});

describe('setPrivateModelFlag', () => {
  test('sets and clears one flag and keeps the others', () => {
    expect(setPrivateModelFlag(['recommended'], 'reasoning', true)).toEqual([
      'recommended',
      'reasoning',
    ]);
    expect(setPrivateModelFlag(['reasoning', 'vision'], 'reasoning', true)).toEqual([
      'vision',
      'reasoning',
    ]);
    expect(setPrivateModelFlag(['reasoning', 'vision'], 'vision', false)).toEqual(['reasoning']);
  });

  test('builds a definition with the flags of a row', () => {
    const row = toPrivateModelRow(MODEL);
    const form = {
      ...toPrivateProviderForm(null),
      name: 'Gateway',
      base_url: 'https://api.example.com/v1',
      models: [{ ...row, flags: setPrivateModelFlag(row.flags, 'reasoning', true) }],
    };

    const result = buildPrivateProviderDefinition(form);

    expect(result.success && result.data.models).toEqual([{ ...MODEL, flags: ['reasoning'] }]);
  });
});

describe('buildPrivateProviderCredentials', () => {
  test('keeps the stored credentials only when the user chose to keep them', () => {
    expect(
      buildPrivateProviderCredentials(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, { keepSaved: true })
    ).toEqual({ success: true, data: null });
  });

  test('requires credentials once the user replaces them, whatever the authentication type', () => {
    for (const type of ['api_key', 'x-api-key', 'aws_bedrock', 'service_account'] as const) {
      expect(
        buildPrivateProviderCredentials(
          { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type },
          { keepSaved: false }
        )
      ).toEqual({ success: false, errors: ['Enter the private provider credentials.'] });
    }
  });

  test('builds x-api-key and AWS credentials', () => {
    expect(
      buildPrivateProviderCredentials(
        { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type: 'x-api-key', api_key: ' secret ' },
        { keepSaved: false }
      )
    ).toEqual({ success: true, data: { type: 'x-api-key', api_key: 'secret' } });
    expect(
      buildPrivateProviderCredentials(
        { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type: 'aws_bedrock', region: 'us-east-1' },
        { keepSaved: false }
      ).success
    ).toBe(false);
  });

  test('reports a service account key that is not JSON', () => {
    expect(
      buildPrivateProviderCredentials(
        {
          ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
          type: 'service_account',
          service_account_json: '{',
        },
        { keepSaved: false }
      )
    ).toEqual({ success: false, errors: ['The service account key is not valid JSON.'] });
  });
});

describe('mergeImportedModels', () => {
  test('replaces the empty row, skips listed upstream ids, and renames taken ids', () => {
    const existing = [toPrivateModelRow(MODEL), toPrivateModelRow()];

    const merged = mergeImportedModels(existing, [
      { ...MODEL },
      { ...MODEL, internal_id: 'my-model' },
      { ...MODEL, id: 'other', internal_id: 'Other' },
    ]);

    expect(merged.map(row => [row.id, row.internal_id])).toEqual([
      ['my-model', 'My-Model'],
      ['my-model-2', 'my-model'],
      ['other', 'Other'],
    ]);
  });

  test.each([
    ['a name', { name: 'Draft' }],
    ['a context window', { context_length: '1000' }],
    ['max output tokens', { max_completion_tokens: '100' }],
    ['a flag', { flags: ['vision' as const] }],
    ['an API override', { api_kinds: ['messages' as const] }],
    ['a client API override', { client_provider: 'anthropic' as const }],
    ['a reasoning format override', { reasoning_format: 'reasoning' as const }],
    ['a prompt cache key override', { send_prompt_cache_key: false }],
  ])('keeps a draft row without an id that has %s', (_label, change) => {
    const draft = { ...toPrivateModelRow(), ...change };

    const merged = mergeImportedModels([draft, toPrivateModelRow()], [{ ...MODEL }]);

    expect(merged.map(row => row.id)).toEqual(['', 'my-model']);
    expect(merged[0]).toBe(draft);
    expect(getImportCapacity([draft])).toBe(BYOK_PRIVATE_PROVIDER_MAX_MODELS - 1);
  });

  test('keeps renamed ids within the length limit', () => {
    const longId = 'a'.repeat(200);
    const existing = [toPrivateModelRow({ ...MODEL, id: longId, internal_id: 'first' })];

    const merged = mergeImportedModels(existing, [
      { ...MODEL, id: longId, internal_id: 'second' },
      { ...MODEL, id: longId, internal_id: 'third' },
    ]);

    expect(merged.map(row => row.id)).toEqual([
      longId,
      `${'a'.repeat(198)}-2`,
      `${'a'.repeat(198)}-3`,
    ]);
    expect(merged.every(row => row.id.length <= 200)).toBe(true);
  });
});

describe('updating models with an import', () => {
  const stored = {
    ...MODEL,
    name: 'Old name',
    flags: ['recommended' as const, 'vision' as const],
    serve_catalog_models: true,
    send_prompt_cache_key: true,
    base_url: 'https://own.example.com/v1',
    api_kinds: ['messages' as const],
    client_provider: 'anthropic' as const,
  };

  test('takes the imported values and keeps the id, flags it does not set, and route settings', () => {
    const existing = [toPrivateModelRow(stored)];

    const [row] = mergeImportedModels(existing, [
      {
        ...MODEL,
        id: 'renamed-upstream',
        name: 'New name',
        context_length: 200000,
        max_completion_tokens: 16000,
        flags: ['reasoning'],
        base_url: 'https://ignored.example.com/v1',
        api_kinds: ['responses'],
      },
    ]);

    expect(row).toMatchObject({
      rowKey: existing[0].rowKey,
      id: 'my-model',
      internal_id: 'My-Model',
      name: 'New name',
      context_length: '200000',
      max_completion_tokens: '16000',
      serve_catalog_models: true,
      send_prompt_cache_key: true,
      base_url: 'https://own.example.com/v1',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
    });
    expect([...row.flags].sort()).toEqual(['reasoning', 'recommended']);
  });

  test('keeps the current value of everything the import guessed', () => {
    const existing = [toPrivateModelRow(stored)];
    const imported = {
      ...MODEL,
      name: 'Guessed name',
      context_length: 200000,
      max_completion_tokens: 16000,
      flags: ['reasoning' as const],
    };

    const [row] = mergeImportedModels(existing, [
      {
        ...imported,
        guessed: ['name', 'context_length', 'max_completion_tokens', 'vision', 'reasoning'],
      },
    ]);

    expect(row).toMatchObject({
      name: 'Old name',
      context_length: '100000',
      max_completion_tokens: '8000',
    });
    expect(row.flags).toEqual(['recommended', 'vision']);

    const [partial] = mergeImportedModels(existing, [
      { ...imported, guessed: ['context_length', 'vision'] },
    ]);

    expect(partial).toMatchObject({
      name: 'Guessed name',
      context_length: '100000',
      max_completion_tokens: '16000',
    });
    expect([...partial.flags].sort()).toEqual(['reasoning', 'recommended', 'vision']);
  });

  test('gives new rows the guessed values, without the guess list', () => {
    const [row] = mergeImportedModels(
      [toPrivateModelRow()],
      [{ ...MODEL, name: 'Default', flags: ['reasoning'], guessed: ['name', 'reasoning'] }]
    );

    expect(row).toMatchObject({ name: 'Default', flags: ['reasoning'] });
    expect(row).not.toHaveProperty('guessed');
  });

  test('keeps the guessed values when a models.dev proposal updates a row', () => {
    const form = {
      ...toPrivateProviderForm(null),
      models: [toPrivateModelRow(stored)],
    };

    const applied = applyModelsDevProposal(
      form,
      {
        name: 'P',
        base_url: 'https://p.example.com/v1',
        api_kinds: ['chat_completions'],
        client_provider: 'openrouter',
        reasoning_format: 'reasoning-details',
      },
      [{ ...MODEL, context_length: 1, max_completion_tokens: 1, guessed: ['context_length'] }]
    );

    expect(applied.models[0]).toMatchObject({
      context_length: '100000',
      max_completion_tokens: '1',
    });
    expect(applied.models[0]).not.toHaveProperty('guessed');
  });

  test('keeps the name when the import has none, and matches the trimmed upstream id', () => {
    const [row] = mergeImportedModels(
      [toPrivateModelRow({ ...stored, internal_id: ' My-Model ' })],
      [{ ...MODEL, context_length: 5 }]
    );

    expect(row).toMatchObject({ name: 'Old name', context_length: '5' });
    expect(row.flags).toEqual(['recommended']);
  });

  test('updates and adds in one merge, without renaming the updated id', () => {
    const merged = mergeImportedModels(
      [toPrivateModelRow(stored), toPrivateModelRow()],
      [
        { ...MODEL, id: 'my-model-2', context_length: 1 },
        { ...MODEL, id: 'my-model', internal_id: 'Other' },
      ]
    );

    expect(merged.map(row => [row.id, row.internal_id, row.context_length])).toEqual([
      ['my-model', 'My-Model', '1'],
      ['my-model-2', 'Other', '100000'],
    ]);
  });

  test('counts only new models against the capacity', () => {
    const listed = new Set(['a', 'b', 'c']);

    expect(countNewModels(new Set(['a', 'b', 'x']), listed)).toBe(1);
    expect([...addToImportSelection(new Set(), ['a', 'x', 'b', 'y', 'c', 'z'], 1, listed)]).toEqual(
      ['a', 'x', 'b', 'c']
    );
    expect([...addToImportSelection(new Set(['x']), ['a', 'y'], 1, listed)]).toEqual(['x', 'a']);
  });
});

describe('removing models the source no longer lists', () => {
  const rows = () => [
    toPrivateModelRow({ ...MODEL, id: 'a', internal_id: 'a' }),
    toPrivateModelRow({ ...MODEL, id: 'b', internal_id: 'b' }),
    toPrivateModelRow(),
  ];

  test('finds the rows with content that the source lacks', () => {
    expect(findUnlistedRows(rows(), new Set(['a'])).map(row => row.internal_id)).toEqual(['b']);
    expect(findUnlistedRows(rows(), new Set(['a', 'b']))).toEqual([]);
  });

  test('removes them on request, whatever was selected', () => {
    const merged = mergeImportedModels(rows(), [{ ...MODEL, id: 'c', internal_id: 'c' }], {
      removeUnlistedFrom: new Set(['a', 'c']),
    });

    expect(merged.map(row => row.internal_id)).toEqual(['a', 'c']);
  });

  test('keeps them by default', () => {
    const merged = mergeImportedModels(rows(), [{ ...MODEL, id: 'c', internal_id: 'c' }]);

    expect(merged.map(row => row.internal_id)).toEqual(['a', 'b', 'c']);
  });

  test('never removes the last model', () => {
    const existing = rows();

    expect(removalLeavesNoModel(existing, findUnlistedRows(existing, new Set(['z'])), 0)).toBe(
      true
    );
    expect(removalLeavesNoModel(existing, findUnlistedRows(existing, new Set(['z'])), 1)).toBe(
      false
    );
    expect(removalLeavesNoModel(existing, findUnlistedRows(existing, new Set(['a'])), 0)).toBe(
      false
    );
    expect(
      mergeImportedModels(existing, [], { removeUnlistedFrom: new Set(['z']) }).map(
        row => row.internal_id
      )
    ).toEqual(['a', 'b']);
    expect(
      mergeImportedModels(existing, [{ ...MODEL, id: 'z', internal_id: 'z' }], {
        removeUnlistedFrom: new Set(['z']),
      }).map(row => row.internal_id)
    ).toEqual(['z']);
  });

  test('ignores untouched empty rows', () => {
    expect(removalLeavesNoModel([toPrivateModelRow()], [], 0)).toBe(false);
    expect(findUnlistedRows([toPrivateModelRow()], new Set())).toEqual([]);
  });
});

describe('describeImportAction', () => {
  test.each([
    [{ added: 3, updated: 12, removed: 0 }, 'Add 3 and update 12 models'],
    [{ added: 1, updated: 0, removed: 0 }, 'Add 1 model'],
    [{ added: 0, updated: 1, removed: 0 }, 'Update 1 model'],
    [{ added: 0, updated: 2, removed: 0 }, 'Update 2 models'],
    [{ added: 1, updated: 1, removed: 0 }, 'Add 1 and update 1 model'],
    [{ added: 2, updated: 3, removed: 4 }, 'Add 2, update 3 and remove 4 models'],
    [{ added: 0, updated: 0, removed: 1 }, 'Remove 1 model'],
    [{ added: 0, updated: 0, removed: 0 }, 'Import models'],
  ])('describes %j', (counts, label) => {
    expect(describeImportAction(counts)).toBe(label);
  });
});

describe('import capacity', () => {
  test('counts only the rows with content against the model limit', () => {
    expect(getImportCapacity([toPrivateModelRow()])).toBe(BYOK_PRIVATE_PROVIDER_MAX_MODELS);
    expect(getImportCapacity([toPrivateModelRow(MODEL), toPrivateModelRow()])).toBe(
      BYOK_PRIVATE_PROVIDER_MAX_MODELS - 1
    );
  });

  test('is never negative', () => {
    const rows = Array.from({ length: BYOK_PRIVATE_PROVIDER_MAX_MODELS + 1 }, (_, index) =>
      toPrivateModelRow({ ...MODEL, id: `model-${index}`, internal_id: `model-${index}` })
    );

    expect(getImportCapacity(rows)).toBe(0);
  });

  test('stops adding to a selection at capacity', () => {
    const next = addToImportSelection(new Set(['a']), ['a', 'b', 'c', 'd'], 3);

    expect([...next]).toEqual(['a', 'b', 'c']);
  });

  test('leaves a selection at capacity unchanged', () => {
    expect([...addToImportSelection(new Set(['a', 'b']), ['c'], 2)]).toEqual(['a', 'b']);
  });
});

describe('catalog mode of a model', () => {
  test('follows the key unless the model sets it', () => {
    expect(isPrivateModelInCatalogMode({}, true)).toBe(true);
    expect(isPrivateModelInCatalogMode({ serve_catalog_models: null }, false)).toBe(false);
    expect(isPrivateModelInCatalogMode({ serve_catalog_models: true }, false)).toBe(true);
    expect(isPrivateModelInCatalogMode({ serve_catalog_models: false }, true)).toBe(false);
  });

  test('lists the ids of the models in catalog mode', () => {
    const models = [
      { id: 'a' },
      { id: 'b', serve_catalog_models: true },
      { id: 'c', serve_catalog_models: false },
    ];

    expect(getCatalogModeModelIds(models, false)).toEqual(['b']);
    expect(getCatalogModeModelIds(models, true)).toEqual(['a', 'b']);
    expect(getCatalogModeModelIds([], true)).toEqual([]);
  });
});

describe('applyModelsDevProposal', () => {
  const proposal = {
    name: 'Amazon Bedrock',
    base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    api_kinds: ['chat_completions' as const, 'messages' as const],
    client_provider: 'anthropic' as const,
    reasoning_format: 'reasoning-content' as const,
  };

  test('sets the settings and adds the models, with their overrides', () => {
    const form = toPrivateProviderForm(null);

    const applied = applyModelsDevProposal(form, proposal, [
      {
        ...MODEL,
        base_url: 'https://bedrock-mantle.us-east-1.api.aws/v1',
        api_kinds: ['responses'],
        client_provider: 'openai',
      },
    ]);

    expect(applied).toMatchObject({
      name: 'Amazon Bedrock',
      base_url: proposal.base_url,
      api_kinds: ['chat_completions', 'messages'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning-content',
    });
    expect(applied.models).toHaveLength(1);
    expect(applied.models[0]).toMatchObject({
      id: 'my-model',
      base_url: 'https://bedrock-mantle.us-east-1.api.aws/v1',
      api_kinds: ['responses'],
      client_provider: 'openai',
    });
  });

  test('carries the request format of the proposal and its models', () => {
    const applied = applyModelsDevProposal(
      toPrivateProviderForm(null),
      { ...proposal, request_format: 'vertex-anthropic', api_kinds: ['messages'] },
      [
        {
          ...MODEL,
          request_format: 'vertex-mistral',
          api_kinds: ['chat_completions'],
          client_provider: 'openrouter',
        },
      ]
    );

    expect(applied.request_format).toBe('vertex-anthropic');
    expect(applied.models[0]).toMatchObject({ request_format: 'vertex-mistral' });
    expect(applyModelsDevProposal(applied, proposal, []).request_format).toBe('standard');
  });

  test('pins the request format of the models that follow the provider', () => {
    const stored = toPrivateProviderForm({
      name: 'Vertex',
      base_url: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global',
      request_format: 'vertex-anthropic',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning-details',
      models: [
        { ...MODEL, id: 'plain', internal_id: 'claude-sonnet-4-5@20250929' },
        {
          ...MODEL,
          id: 'own',
          internal_id: 'mistral-medium-3',
          request_format: 'vertex-mistral',
          api_kinds: ['chat_completions'],
          client_provider: 'openrouter',
        },
      ],
    });

    const applied = applyModelsDevProposal(stored, proposal, []);

    expect(applied.request_format).toBe('standard');
    expect(applied.models[0]).toMatchObject({ request_format: 'vertex-anthropic' });
    expect(applied.models[1]).toMatchObject({ request_format: 'vertex-mistral' });
  });

  test('does not pin a request format that does not change', () => {
    const stored = toPrivateProviderForm({
      name: 'Gateway',
      base_url: proposal.base_url,
      api_kinds: proposal.api_kinds,
      client_provider: proposal.client_provider,
      reasoning_format: proposal.reasoning_format,
      models: [{ ...MODEL, id: 'plain', internal_id: 'plain' }],
    });

    expect(applyModelsDevProposal(stored, proposal, []).models[0].request_format).toBeNull();
  });

  test('keeps the name the user entered', () => {
    const form = { ...toPrivateProviderForm(null), name: 'Our Bedrock' };

    expect(applyModelsDevProposal(form, proposal, []).name).toBe('Our Bedrock');
  });

  test('keeps the base URL when the proposal has none', () => {
    const form = { ...toPrivateProviderForm(null), base_url: 'https://gateway.example.com/v1' };

    const applied = applyModelsDevProposal(form, { ...proposal, base_url: '' }, []);

    expect(applied.base_url).toBe('https://gateway.example.com/v1');
    expect(applied.client_provider).toBe('anthropic');
  });

  test('keeps the settings of the models already in the form as overrides', () => {
    const stored = toPrivateProviderForm({
      name: 'Gateway',
      base_url: 'https://gateway.example.com/v1',
      api_kinds: ['responses'],
      client_provider: 'openai',
      reasoning_format: 'reasoning',
      models: [
        { ...MODEL, id: 'plain', internal_id: 'plain' },
        {
          ...MODEL,
          id: 'own',
          internal_id: 'own',
          base_url: 'https://other.example.com/v1',
          api_kinds: ['messages'],
          client_provider: 'anthropic',
          reasoning_format: 'reasoning-details',
        },
      ],
    });

    const applied = applyModelsDevProposal(stored, proposal, [
      { ...MODEL, id: 'new', internal_id: 'new' },
    ]);

    expect(applied.base_url).toBe(proposal.base_url);
    const [plain, own, added] = applied.models;
    expect(plain).toMatchObject({
      base_url: 'https://gateway.example.com/v1',
      api_kinds: ['responses'],
      client_provider: 'openai',
      reasoning_format: 'reasoning',
    });
    expect(own).toMatchObject({
      base_url: 'https://other.example.com/v1',
      api_kinds: ['messages'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning-details',
    });
    expect(added).toMatchObject({ id: 'new', base_url: '', api_kinds: null });
  });

  test('pins only the settings that change', () => {
    const stored = toPrivateProviderForm({
      name: 'Gateway',
      base_url: proposal.base_url,
      api_kinds: ['messages', 'chat_completions'],
      client_provider: 'anthropic',
      reasoning_format: 'reasoning',
      models: [{ ...MODEL, id: 'plain', internal_id: 'plain' }],
    });

    const [plain] = applyModelsDevProposal(stored, proposal, []).models;

    expect(plain).toMatchObject({
      base_url: '',
      api_kinds: null,
      client_provider: null,
      reasoning_format: 'reasoning',
    });
  });

  test('keeps the base URL of an existing model when the proposal has none', () => {
    const stored = {
      ...toPrivateProviderForm(null),
      base_url: 'https://gateway.example.com/v1',
      models: [toPrivateModelRow(MODEL)],
    };

    const [row] = applyModelsDevProposal(stored, { ...proposal, base_url: '' }, []).models;

    expect(row.base_url).toBe('');
  });

  test('resets the full request URL setting and pins it on the models that followed it', () => {
    const stored = toPrivateProviderForm({
      name: 'Gateway',
      base_url: 'https://x.openai.azure.com/openai/deployments/gpt/chat/completions',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
      reasoning_format: 'reasoning-content',
      disable_url_suffix: true,
      models: [
        { ...MODEL, id: 'plain', internal_id: 'plain' },
        { ...MODEL, id: 'own', internal_id: 'own', disable_url_suffix: false },
      ],
    });
    const form = { ...stored, models: [...stored.models, toPrivateModelRow()] };

    const applied = applyModelsDevProposal(
      form,
      { ...proposal, api_kinds: ['chat_completions'] },
      []
    );

    expect(applied.disable_url_suffix).toBe(false);
    expect(applied.models.map(row => row.disable_url_suffix)).toEqual([true, false]);
  });

  test('keeps the request options of the provider', () => {
    const form = {
      ...toPrivateProviderForm(null),
      extra_headers: [{ name: 'x-title', value: 'Kilo' }],
      extra_body: '{"top_k": 40}',
      remove_from_body: 'a.b',
      reasoning_effort_map: [{ from: 'max' as const, to: 'high' as const }],
    };

    const applied = applyModelsDevProposal(form, proposal, []);

    expect(applied).toMatchObject({
      extra_headers: form.extra_headers,
      extra_body: form.extra_body,
      remove_from_body: form.remove_from_body,
      reasoning_effort_map: form.reasoning_effort_map,
    });
  });

  test('does not pin the full request URL setting when it stays off', () => {
    const stored = { ...toPrivateProviderForm(null), models: [toPrivateModelRow(MODEL)] };

    const [row] = applyModelsDevProposal(stored, proposal, []).models;

    expect(row.disable_url_suffix).toBeNull();
  });

  test('does not make empty rows count as models', () => {
    const form = { ...toPrivateProviderForm(null), base_url: 'https://gateway.example.com/v1' };

    const applied = applyModelsDevProposal(form, proposal, []);

    expect(applied.models).toEqual([]);
  });

  describe('refreshing a provider', () => {
    const stored = () =>
      toPrivateProviderForm({
        name: 'Gateway',
        base_url: 'https://gateway.example.com/v1',
        api_kinds: ['responses'],
        client_provider: 'openai',
        reasoning_format: 'reasoning',
        models: [
          { ...MODEL, id: 'plain', internal_id: 'plain', name: 'Plain' },
          {
            ...MODEL,
            id: 'selected',
            internal_id: 'selected',
            base_url: 'https://old.example.com/v1',
            api_kinds: ['messages'],
            reasoning_format: 'reasoning-details',
            send_prompt_cache_key: false,
          },
          { ...MODEL, id: 'gone', internal_id: 'gone' },
        ],
      });

    test('gives a selected model the proposal route settings and does not pin it', () => {
      const applied = applyModelsDevProposal(stored(), proposal, [
        {
          ...MODEL,
          id: 'selected',
          internal_id: 'selected',
          context_length: 7,
          base_url: 'https://new.example.com/v1',
          request_format: 'vertex-mistral',
          api_kinds: ['chat_completions'],
          client_provider: 'openrouter',
        },
      ]);

      const [, selected] = applied.models;
      expect(selected).toMatchObject({
        id: 'selected',
        context_length: '7',
        base_url: 'https://new.example.com/v1',
        request_format: 'vertex-mistral',
        api_kinds: ['chat_completions'],
        client_provider: 'openrouter',
        reasoning_format: null,
        send_prompt_cache_key: false,
      });
    });

    test('clears overrides the proposal does not set instead of pinning the old settings', () => {
      const applied = applyModelsDevProposal(stored(), proposal, [
        { ...MODEL, id: 'selected', internal_id: 'selected' },
      ]);

      expect(applied.models[1]).toMatchObject({
        base_url: '',
        request_format: null,
        api_kinds: null,
        client_provider: null,
        reasoning_format: null,
      });
    });

    test('pins the models that are not selected', () => {
      const applied = applyModelsDevProposal(stored(), proposal, [
        { ...MODEL, id: 'selected', internal_id: 'selected' },
      ]);

      expect(applied.models[0]).toMatchObject({
        id: 'plain',
        base_url: 'https://gateway.example.com/v1',
        api_kinds: ['responses'],
        client_provider: 'openai',
        reasoning_format: 'reasoning',
      });
    });

    test('removes the models the proposal no longer lists on request', () => {
      const applied = applyModelsDevProposal(
        stored(),
        proposal,
        [
          { ...MODEL, id: 'selected', internal_id: 'selected' },
          { ...MODEL, id: 'new', internal_id: 'new' },
        ],
        { removeUnlistedFrom: new Set(['selected', 'new', 'unselected']) }
      );

      expect(applied.models.map(row => row.id)).toEqual(['selected', 'new']);
    });
  });

  test('merges into existing models without duplicating upstream ids', () => {
    const form = {
      ...toPrivateProviderForm(null),
      models: [toPrivateModelRow(MODEL), toPrivateModelRow()],
    };

    const applied = applyModelsDevProposal(form, proposal, [
      { ...MODEL },
      { ...MODEL, id: 'other', internal_id: 'Other' },
    ]);

    expect(applied.models.map(row => row.id)).toEqual(['my-model', 'other']);
  });
});

describe('suggestCredentialsType', () => {
  test('switches untouched credentials to the suggested type', () => {
    expect(suggestCredentialsType(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, 'aws_bedrock')).toEqual({
      ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
      type: 'aws_bedrock',
    });
  });

  test.each([
    ['an API key', { api_key: 'sk-test' }],
    ['an AWS region', { type: 'aws_bedrock' as const, region: 'us-east-1' }],
    ['a service account key', { type: 'service_account' as const, service_account_json: '{}' }],
  ])('keeps credentials with %s', (_label, input) => {
    const credentials = { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, ...input };

    expect(suggestCredentialsType(credentials, 'x-api-key')).toBe(credentials);
  });

  test('ignores whitespace as input', () => {
    const credentials = { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, api_key: '  ' };

    expect(suggestCredentialsType(credentials, 'service_account').type).toBe('service_account');
  });
});
