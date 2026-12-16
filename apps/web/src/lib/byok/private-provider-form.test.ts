import { describe, expect, test } from '@jest/globals';
import {
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  ByokPrivateProviderTypeSchema,
  type ByokPrivateProviderDefinition,
  type CustomPricingTiers,
} from '@kilocode/db/schema-types';
import {
  EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
  addToImportSelection,
  applyModelsDevProposal,
  buildPrivateProviderConnection,
  buildPrivateProviderCredentials,
  buildPrivateProviderDefinition,
  countNewModels,
  describeImportAction,
  findUnlistedRows,
  getCatalogModeModelIds,
  getImportCapacity,
  getPrivateProviderCredentialsType,
  isPrivateModelInCatalogMode,
  getReasoningOptionEfforts,
  hasReasoningOptionChoice,
  mergeImportedModels,
  removalLeavesNoModel,
  setReasoningOptionEffort,
  setReasoningToggleOption,
  suggestCredentialsType,
  setPrivateModelFlag,
  toPrivateProviderCredentialsForm,
  toPrivateProviderForm,
  toPrivateModelRow,
  type PrivateProviderForm,
} from './private-provider-form';

const MODEL = {
  id: 'my-model',
  internal_id: 'My-Model',
  context_length: 100000,
  max_completion_tokens: 8000,
};

const STANDARD = {
  type: 'standard',
  credentials_type: 'api_key',
  name: 'Gateway',
  base_url: 'https://api.example.com/v1',
  api_kinds: ['chat_completions'],
  disable_url_suffix: false,
  reasoning_format: 'reasoning-content',
  send_prompt_cache_key: false,
  send_max_completion_tokens: false,
  models: [MODEL],
} as const satisfies ByokPrivateProviderDefinition;

function withType(form: PrivateProviderForm, type: PrivateProviderForm['type']) {
  return { ...form, type };
}

function build(form: PrivateProviderForm, credentialsType = 'api_key' as const) {
  return buildPrivateProviderDefinition(form, credentialsType);
}

/** A form with every connection setting of every type filled in. */
function filledForm(): PrivateProviderForm {
  return {
    ...toPrivateProviderForm(null),
    name: 'Provider',
    base_url: 'https://api.example.com/v1',
    region: 'eu-west-1',
    project: 'my-project',
    location: 'us-central1',
    api_kinds: ['chat_completions', 'responses'],
    reasoning_format: 'reasoning',
    send_prompt_cache_key: true,
    send_max_completion_tokens: true,
    disable_url_suffix: false,
    models: [toPrivateModelRow({ ...MODEL, internal_id: 'my-model' })],
  };
}

describe('toPrivateProviderForm', () => {
  test('starts a new provider as a standard Chat Completions provider', () => {
    expect(toPrivateProviderForm(null)).toMatchObject({
      type: 'standard',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      send_max_completion_tokens: false,
      disable_url_suffix: false,
    });
  });

  test('round-trips a stored definition of each shape', () => {
    const definitions: ByokPrivateProviderDefinition[] = [
      {
        ...STANDARD,
        api_kinds: ['chat_completions', 'responses'],
      },
      {
        ...STANDARD,
        base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
        send_prompt_cache_key: true,
        send_max_completion_tokens: true,
      },
      { ...STANDARD, reasoning_format: 'mistral-thinking' },
      {
        ...STANDARD,
        credentials_type: 'service_account',
        api_kinds: ['messages'],
        disable_url_suffix: true,
      },
      {
        ...STANDARD,
        credentials_type: 'x-api-key',
        api_kinds: ['messages', 'responses'],
        send_prompt_cache_key: true,
      },
      {
        type: 'bedrock',
        credentials_type: 'aws_bedrock',
        name: 'B',
        region: 'us-east-1',
        models: [{ ...MODEL, endpoint: 'runtime-responses' }],
      },
      {
        type: 'vertex',
        credentials_type: 'service_account',
        name: 'V',
        project: 'my-project',
        location: 'global',
        models: [{ ...MODEL, internal_id: 'my-model', endpoint: 'openapi-responses' }],
      },
    ];

    for (const definition of definitions) {
      expect(
        buildPrivateProviderDefinition(
          toPrivateProviderForm(definition),
          definition.credentials_type
        )
      ).toEqual({ success: true, data: definition });
    }
  });
});

describe('buildPrivateProviderDefinition', () => {
  test('builds a definition and leaves unset overrides out', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: ' Gateway ',
      base_url: ' https://api.example.com/v1 ',
      models: [toPrivateModelRow(MODEL)],
    };

    expect(build(form)).toEqual({ success: true, data: STANDARD });
  });

  test.each(ByokPrivateProviderTypeSchema.options)(
    'saves only the connection settings of a %s provider',
    type => {
      const form = withType(filledForm(), type);
      const credentialsType = {
        standard: 'api_key',
        bedrock: 'aws_bedrock',
        vertex: 'service_account',
      } as const;

      const result = buildPrivateProviderDefinition(form, credentialsType[type]);

      if (!result.success) throw new Error(result.errors.join('\n'));
      const keys = {
        standard: [
          'base_url',
          'api_kinds',
          'disable_url_suffix',
          'reasoning_format',
          'send_prompt_cache_key',
          'send_max_completion_tokens',
        ],
        bedrock: ['region'],
        vertex: ['project', 'location'],
      }[type];
      expect(Object.keys(result.data).sort()).toEqual(
        ['type', 'credentials_type', 'name', 'models', ...keys].sort()
      );
      expect(result.data.credentials_type).toBe(credentialsType[type]);
      const [model] = result.data.models;
      expect('endpoint' in model).toBe(type !== 'standard');
    }
  );

  test('saves the default of settings the chosen APIs do not use', () => {
    const responsesOnly = build({
      ...filledForm(),
      api_kinds: ['responses'],
    });
    expect(responsesOnly.success && responsesOnly.data).toMatchObject({
      api_kinds: ['responses'],
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: true,
      send_max_completion_tokens: false,
    });

    const messagesOnly = build({
      ...filledForm(),
      api_kinds: ['messages'],
    });
    expect(messagesOnly.success && messagesOnly.data).toMatchObject({
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      send_max_completion_tokens: false,
    });

    const chatCompletions = build({ ...filledForm(), api_kinds: ['chat_completions'] });
    expect(chatCompletions.success && chatCompletions.data).toMatchObject({
      reasoning_format: 'reasoning',
      send_prompt_cache_key: true,
      send_max_completion_tokens: true,
    });
  });

  test('accepts Gemini alone and preserves the selected API order when a model overrides it', () => {
    const definition: ByokPrivateProviderDefinition = {
      ...STANDARD,
      api_kinds: ['generate_content', 'messages'],
      models: [{ ...MODEL, api_kinds: ['messages', 'generate_content'] }],
    };
    expect(build(toPrivateProviderForm(definition))).toEqual({ success: true, data: definition });
    const gemini = { ...STANDARD, api_kinds: ['generate_content' as const] };
    expect(build(toPrivateProviderForm(gemini))).toEqual({ success: true, data: gemini });
  });

  test('saves the endpoint the upstream id suggests when the model has none', () => {
    const models = [
      toPrivateModelRow({
        ...MODEL,
        id: 'claude',
        internal_id: 'global.anthropic.claude-sonnet-5',
      }),
      toPrivateModelRow({ ...MODEL, id: 'gemini', internal_id: 'gemini-3-pro' }),
      toPrivateModelRow({ ...MODEL, id: 'codestral', internal_id: 'codestral-2' }),
      toPrivateModelRow({ ...MODEL, id: 'glm', internal_id: 'zai-org/glm-5-maas' }),
    ];
    const form = { ...filledForm(), models };

    const bedrock = buildPrivateProviderDefinition(withType(form, 'bedrock'), 'aws_bedrock');
    const vertex = buildPrivateProviderDefinition(withType(form, 'vertex'), 'service_account');

    expect(
      bedrock.success && bedrock.data.models.map(model => 'endpoint' in model && model.endpoint)
    ).toEqual(['runtime-messages', 'mantle-chat', 'mantle-chat', 'mantle-chat']);
    expect(
      vertex.success && vertex.data.models.map(model => 'endpoint' in model && model.endpoint)
    ).toEqual([
      'raw-predict-messages',
      'openapi-chat-and-generate-content',
      'raw-predict-chat',
      'openapi-chat',
    ]);
  });

  test('rejects a credentials type the provider type does not take', () => {
    const result = buildPrivateProviderDefinition(withType(filledForm(), 'vertex'), 'api_key');

    expect(!result.success && result.errors).toEqual([
      expect.stringMatching(/^Credentials type: /),
    ]);
  });

  test('names the model and field of each problem', () => {
    const form = {
      ...toPrivateProviderForm(null),
      name: 'Gateway',
      base_url: 'https://api.example.com/v1/',
      models: [toPrivateModelRow({ ...MODEL, id: 'Bad ID' }), toPrivateModelRow()],
    };

    const result = build(form);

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

  test('names the location settings of Bedrock and Vertex AI', () => {
    const bedrock = buildPrivateProviderDefinition(
      { ...withType(filledForm(), 'bedrock'), region: 'nowhere' },
      'aws_bedrock'
    );
    const vertex = buildPrivateProviderDefinition(
      { ...withType(filledForm(), 'vertex'), project: '', location: 'mars' },
      'service_account'
    );

    expect(!bedrock.success && bedrock.errors).toEqual([
      'AWS region: must be an AWS region such as us-east-1',
    ]);
    expect(!vertex.success && vertex.errors).toEqual([
      'Google Cloud project: must be a Google Cloud project ID such as my-project',
      'Vertex AI location: must be global or a region such as us-central1',
    ]);
  });
});

describe('buildPrivateProviderConnection', () => {
  test('builds the connection a model import needs, without models', () => {
    expect(
      buildPrivateProviderConnection(
        { ...withType(filledForm(), 'bedrock'), models: [] },
        'api_key'
      )
    ).toEqual({
      success: true,
      data: { type: 'bedrock', credentials_type: 'api_key', region: 'eu-west-1' },
    });
    expect(
      buildPrivateProviderConnection({ ...toPrivateProviderForm(null), base_url: 'x' }, 'api_key')
        .success
    ).toBe(false);
  });
});

describe('credentials type', () => {
  test('a stored definition preselects its credentials type for replacing them', () => {
    expect(toPrivateProviderCredentialsForm({ credentials_type: 'x-api-key' }).type).toBe(
      'x-api-key'
    );
    expect(toPrivateProviderCredentialsForm(null)).toEqual(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM);
  });

  test('is saved from the entered credentials, or from the stored definition when they are kept', () => {
    const credentials = { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type: 'x-api-key' as const };
    const stored = { credentials_type: 'api_key' as const };

    expect(getPrivateProviderCredentialsType({ credentials, keepSaved: false, stored })).toBe(
      'x-api-key'
    );
    expect(getPrivateProviderCredentialsType({ credentials, keepSaved: true, stored })).toBe(
      'api_key'
    );
    expect(getPrivateProviderCredentialsType({ credentials, keepSaved: true, stored: null })).toBe(
      'x-api-key'
    );
  });
});

describe('request options', () => {
  const provider = {
    ...STANDARD,
    base_url: 'https://x.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=1',
    disable_url_suffix: false,
  };
  const reasoningModel = { ...MODEL, flags: ['reasoning' as const] };

  function formFor(definition: Record<string, unknown>) {
    return toPrivateProviderForm({ ...provider, models: [MODEL], ...definition } as never);
  }

  test('a definition without request options builds to exactly itself', () => {
    const definition = {
      ...provider,
      models: [{ ...MODEL, name: 'Mine', flags: ['vision' as const] }],
    };

    const result = build(toPrivateProviderForm(definition));

    expect(result).toEqual({ success: true, data: definition });
    expect(result.success && Object.keys(result.data).sort()).toEqual(
      Object.keys(definition).sort()
    );
    expect(result.success && Object.keys(result.data.models[0]).sort()).toEqual(
      ['context_length', 'flags', 'id', 'internal_id', 'max_completion_tokens', 'name'].sort()
    );
  });

  test('round-trips per-model API and request options, including explicit false and inheritance', () => {
    const definition: ByokPrivateProviderDefinition = {
      ...STANDARD,
      api_kinds: ['chat_completions', 'responses'],
      send_prompt_cache_key: true,
      send_max_completion_tokens: true,
      models: [
        MODEL,
        {
          ...MODEL,
          id: 'custom',
          api_kinds: ['responses', 'chat_completions'],
          reasoning_format: 'reasoning',
          send_prompt_cache_key: false,
          send_max_completion_tokens: false,
        },
      ],
    };
    const form = toPrivateProviderForm(definition);
    expect(build(form)).toEqual({ success: true, data: definition });
    const changed = build({ ...form, api_kinds: ['responses'] });
    if (!changed.success) throw new Error(changed.errors.join('\n'));
    expect(changed.data.models[1]).toEqual({
      ...MODEL,
      id: 'custom',
      api_kinds: ['responses'],
      send_prompt_cache_key: false,
    });
    expect(build({ ...form, api_kinds: ['messages'] }).success).toBe(false);
  });

  test('round-trips provider-level request options', () => {
    const definition = {
      ...provider,
      disable_url_suffix: true,
      extra_headers: { 'anthropic-version': '2023-06-01', 'openai-project': 'Kilo' },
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
        { name: 'openai-project', value: 'Kilo' },
      ],
      remove_from_body: 'tools.*.function.strict\nstream_options',
    });
    expect(form.models[0]).toMatchObject({
      extra_headers: null,
      extra_body: null,
      remove_from_body: null,
      reasoning_effort_map: null,
      reasoning_options: null,
    });
    expect(build(form)).toEqual({ success: true, data: definition });
  });

  test('round-trips model-level request options, including overrides that clear the provider', () => {
    const definition: ByokPrivateProviderDefinition = {
      ...provider,
      disable_url_suffix: true,
      extra_headers: { 'openai-project': 'Kilo' },
      extra_body: { top_k: 40 },
      remove_from_body: ['stream_options'],
      reasoning_effort_map: { max: 'high' as const },
      models: [
        {
          ...reasoningModel,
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

    expect(build(toPrivateProviderForm(definition))).toEqual({
      success: true,
      data: definition,
    });
  });

  test('ignores blank rows and lines, and trims', () => {
    const form = {
      ...formFor({}),
      extra_headers: [
        { name: '', value: '' },
        { name: ' openai-project ', value: ' Kilo ' },
      ],
      remove_from_body: '\n  a.b  \n\n',
      reasoning_effort_map: [{ from: '' as const, to: '' as const }],
      extra_body: '  ',
    };

    const result = build(form);

    expect(result.success && result.data).toMatchObject({
      extra_headers: { 'openai-project': 'Kilo' },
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

    const result = build(form);

    expect(result.success && result.data.models[0]).not.toHaveProperty('reasoning_options');
  });

  test('requires a choice in explicit reasoning options', () => {
    const row = { ...toPrivateModelRow(reasoningModel), reasoning_options: [] };

    const result = build({ ...formFor({}), models: [row] });

    expect(result).toEqual({
      success: false,
      errors: [
        'Model 1 (my-model), Reasoning options: select an effort or the on/off option, or follow the guess from the model ID',
      ],
    });
  });

  test('reports extra body that is not a JSON object, labelled with its field', () => {
    const invalid = build({ ...formFor({}), extra_body: '{"a": ' });
    const array = build({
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
    const result = build({
      ...formFor({}),
      extra_headers: [
        { name: 'openai-project', value: '' },
        { name: '', value: 'v' },
        { name: 'openai-project', value: 'a' },
        { name: 'OpenAI-Project', value: 'b' },
      ],
      reasoning_effort_map: [
        { from: 'max', to: '' },
        { from: 'xhigh', to: 'high' },
        { from: 'xhigh', to: 'low' },
      ],
    });

    expect(!result.success && result.errors).toEqual([
      'Extra headers: enter a value for openai-project',
      'Extra headers: enter a header name for each value',
      'Extra headers: OpenAI-Project is set more than once',
      'Reasoning effort map: choose both efforts of each row',
      'Reasoning effort map: xhigh is mapped more than once',
    ]);
  });

  test('gives readable errors for a disallowed header, at both levels', () => {
    const headers = [{ name: 'Authorization', value: 'Bearer x' }];
    const provider = build({ ...formFor({}), extra_headers: headers });
    const model = build({
      ...formFor({}),
      models: [{ ...toPrivateModelRow(MODEL), extra_headers: headers }],
    });

    expect(!provider.success && provider.errors).toEqual([
      expect.stringMatching(/^Extra headers: Header Authorization is not allowed\. /),
    ]);
    expect(!model.success && model.errors).toEqual([
      expect.stringMatching(
        /^Model 1 \(my-model\), Extra headers: Header Authorization is not allowed\./
      ),
    ]);
  });

  test('gives readable errors for reserved body fields and body paths', () => {
    const result = build({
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
    const result = build({
      ...formFor({}),
      api_kinds: ['chat_completions', 'messages'],
      disable_url_suffix: true,
    });

    expect(!result.success && result.errors).toEqual([
      'Supported APIs: A base URL used as the full request URL supports one API only; select one supported API',
    ]);
  });

  test('treats a row with only a request option, catalog mode or endpoint as touched', () => {
    const imported = [{ ...MODEL, id: 'imported', internal_id: 'Imported' }];
    const changes = [
      { serve_catalog_models: true },
      { endpoint: 'mantle-responses' as const },
      { endpoint: 'raw-predict-messages' as const },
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
    expect(mergeImportedModels([toPrivateModelRow()], imported)).toHaveLength(1);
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

    const result = build(form);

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

  test('builds x-api-key and AWS credentials, which have no region', () => {
    expect(
      buildPrivateProviderCredentials(
        { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type: 'x-api-key', api_key: ' secret ' },
        { keepSaved: false }
      )
    ).toEqual({ success: true, data: { type: 'x-api-key', api_key: 'secret' } });
    expect(
      buildPrivateProviderCredentials(
        {
          ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
          type: 'aws_bedrock',
          access_key_id: ' AKIAEXAMPLE ',
          secret_access_key: 'secret',
        },
        { keepSaved: false }
      )
    ).toEqual({
      success: true,
      data: { type: 'aws_bedrock', access_key_id: 'AKIAEXAMPLE', secret_access_key: 'secret' },
    });
    expect(
      buildPrivateProviderCredentials(
        { ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM, type: 'aws_bedrock', access_key_id: 'x' },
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
    ['a Bedrock endpoint', { endpoint: 'runtime-messages' as const }],
    ['a Vertex AI endpoint', { endpoint: 'openapi-chat-and-generate-content' as const }],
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
  const pricing: CustomPricingTiers = [
    {
      start_context_length: 0,
      pricing: {
        prompt_per_million: 2,
        completion_per_million: 8,
        input_cache_read_per_million: null,
        input_cache_write_per_million: null,
      },
    },
  ];

  test('keeps stored prices for a renamed public id but drops them for a different upstream model', () => {
    const form = toPrivateProviderForm({ ...STANDARD, models: [{ ...MODEL, pricing }] });
    const row = form.models[0];
    row.id = 'renamed';
    row.internal_id = ` ${MODEL.internal_id} `;
    const renamed = build(form);
    expect(renamed.success && renamed.data.models[0]).toMatchObject({ id: 'renamed', pricing });

    row.internal_id = 'different';
    const changed = build(form);
    expect(changed.success && changed.data.models[0]).toEqual({
      ...MODEL,
      id: 'renamed',
      internal_id: 'different',
    });
  });

  test('refreshes prices for selected upstream ids and keeps them on a subsequent unpriced import', () => {
    const form = toPrivateProviderForm(STANDARD);
    form.models = mergeImportedModels(form.models, [{ ...MODEL, id: 'alias', pricing }]);
    form.models = mergeImportedModels(form.models, [MODEL]);
    const saved = build(form);
    expect(saved.success && saved.data.models).toEqual([{ ...MODEL, pricing }]);
  });

  const stored = {
    ...MODEL,
    name: 'Old name',
    flags: ['recommended' as const, 'vision' as const],
    serve_catalog_models: true,
    endpoint: 'runtime-chat' as const,
  };

  test('takes the imported values and keeps the id, flags it does not set, and endpoint', () => {
    const existing = [toPrivateModelRow(stored)];

    const [row] = mergeImportedModels(existing, [
      {
        ...MODEL,
        id: 'renamed-upstream',
        name: 'New name',
        context_length: 200000,
        max_completion_tokens: 16000,
        flags: ['reasoning'],
        endpoint: 'mantle-chat',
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
      endpoint: 'runtime-chat',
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

    const applied = applyModelsDevProposal(form, { type: 'bedrock', name: 'P', region: '' }, [
      { ...MODEL, context_length: 1, max_completion_tokens: 1, guessed: ['context_length'] },
    ]);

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
  const bedrock = { type: 'bedrock' as const, name: 'Amazon Bedrock', region: '' };
  const vertex = {
    type: 'vertex' as const,
    name: 'Vertex',
    project: '',
    location: '',
  };
  const openRouter = {
    type: 'standard' as const,
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_kinds: ['chat_completions' as const],
    reasoning_format: 'reasoning-details' as const,
    send_max_completion_tokens: false,
  };

  test('keeps a full request URL together with its mode when the proposal has no base URL', () => {
    const form = {
      ...toPrivateProviderForm(null),
      base_url: 'https://api.example.com/completion',
      disable_url_suffix: true,
    };

    expect(applyModelsDevProposal(form, { ...openRouter, base_url: '' }, [])).toMatchObject({
      base_url: 'https://api.example.com/completion',
      disable_url_suffix: true,
    });
    expect(applyModelsDevProposal(form, openRouter, [])).toMatchObject({
      base_url: 'https://openrouter.ai/api/v1',
      disable_url_suffix: false,
    });
  });

  test('sets the type and settings, and adds the models with their endpoints', () => {
    const applied = applyModelsDevProposal(
      { ...toPrivateProviderForm(null), region: 'eu-west-1' },
      bedrock,
      [{ ...MODEL, endpoint: 'mantle-responses' }]
    );

    expect(applied).toMatchObject({ type: 'bedrock', name: 'Amazon Bedrock', region: 'eu-west-1' });
    expect(applied.models).toHaveLength(1);
    expect(applied.models[0]).toMatchObject({ id: 'my-model', endpoint: 'mantle-responses' });
    const result = buildPrivateProviderDefinition(applied, 'aws_bedrock');
    expect(result.success && result.data.models[0]).toMatchObject({ endpoint: 'mantle-responses' });
  });

  test('keeps the location values the proposal leaves empty, such as a region the user entered', () => {
    const form = {
      ...toPrivateProviderForm(null),
      project: 'my-project',
      location: 'us-central1',
      base_url: 'https://gateway.example.com/v1',
    };

    expect(applyModelsDevProposal(form, vertex, [])).toMatchObject({
      type: 'vertex',
      project: 'my-project',
      location: 'us-central1',
      base_url: 'https://gateway.example.com/v1',
    });
    expect(applyModelsDevProposal(form, { ...vertex, location: 'europe-west4' }, [])).toMatchObject(
      { location: 'europe-west4' }
    );
    expect(applyModelsDevProposal(form, { ...openRouter, base_url: '' }, []).base_url).toBe(
      'https://gateway.example.com/v1'
    );
  });

  test('sets the APIs and request format settings of a standard proposal', () => {
    const form = { ...filledForm(), disable_url_suffix: true, models: [] };

    expect(applyModelsDevProposal(form, openRouter, [])).toMatchObject({
      type: 'standard',
      base_url: 'https://openrouter.ai/api/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-details',
      send_max_completion_tokens: false,
      // A proposed base URL is an API root.
      disable_url_suffix: false,
      // Not stated by the proposal.
      send_prompt_cache_key: true,
    });
    expect(
      applyModelsDevProposal(
        form,
        {
          ...openRouter,
          api_kinds: ['responses', 'chat_completions'],
          send_max_completion_tokens: true,
        },
        []
      )
    ).toMatchObject({
      api_kinds: ['responses', 'chat_completions'],
      send_max_completion_tokens: true,
    });
  });

  test('keeps the name the user entered', () => {
    const form = { ...toPrivateProviderForm(null), name: 'Our Bedrock' };

    expect(applyModelsDevProposal(form, bedrock, []).name).toBe('Our Bedrock');
  });

  test('keeps the request options of the provider', () => {
    const form = {
      ...toPrivateProviderForm(null),
      extra_headers: [{ name: 'openai-project', value: 'Kilo' }],
      extra_body: '{"top_k": 40}',
      remove_from_body: 'a.b',
      reasoning_effort_map: [{ from: 'max' as const, to: 'high' as const }],
    };

    const applied = applyModelsDevProposal(form, bedrock, []);

    expect(applied).toMatchObject({
      extra_headers: form.extra_headers,
      extra_body: form.extra_body,
      remove_from_body: form.remove_from_body,
      reasoning_effort_map: form.reasoning_effort_map,
    });
  });

  test('does not make empty rows count as models', () => {
    expect(applyModelsDevProposal(toPrivateProviderForm(null), bedrock, []).models).toEqual([]);
  });

  describe('refreshing a provider', () => {
    const stored = () =>
      toPrivateProviderForm({
        type: 'vertex',
        credentials_type: 'service_account',
        name: 'Vertex',
        project: 'my-project',
        location: 'global',
        models: [
          { ...MODEL, id: 'plain', internal_id: 'plain', name: 'Plain', endpoint: 'openapi-chat' },
          { ...MODEL, id: 'selected', internal_id: 'selected', endpoint: 'openapi-chat' },
          {
            ...MODEL,
            id: 'gone',
            internal_id: 'gone',
            endpoint: 'openapi-chat-and-generate-content',
          },
        ],
      });

    test('gives a selected model the endpoint of the proposal and keeps the others', () => {
      const applied = applyModelsDevProposal(stored(), vertex, [
        {
          ...MODEL,
          id: 'selected',
          internal_id: 'selected',
          context_length: 7,
          endpoint: 'raw-predict-messages',
        },
      ]);

      expect(applied.models.map(row => [row.id, row.endpoint, row.context_length])).toEqual([
        ['plain', 'openapi-chat', '100000'],
        ['selected', 'raw-predict-messages', '7'],
        ['gone', 'openapi-chat-and-generate-content', '100000'],
      ]);
    });

    test('removes the models the proposal no longer lists on request', () => {
      const applied = applyModelsDevProposal(
        stored(),
        vertex,
        [
          { ...MODEL, id: 'selected', internal_id: 'selected', endpoint: 'openapi-chat' },
          { ...MODEL, id: 'new', internal_id: 'new', endpoint: 'openapi-chat' },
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

    const applied = applyModelsDevProposal(form, openRouter, [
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
    ['an AWS access key', { type: 'aws_bedrock' as const, access_key_id: 'AKIAEXAMPLE' }],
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
