// @jest-needs-db
import { describe, expect, it } from '@jest/globals';
import {
  createUserVercelAiGatewayProvider,
  VERCEL_AI_GATEWAY,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  createUserOpenRouterProvider,
  OPENROUTER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { applyVercelSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { applyThinkingToggleAndReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { generateProviderSpecificSessionHash } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import {
  applyPreferredProvider,
  applyProviderSpecificLogic,
  applyReasoningDetailsTransform,
  remainingOnlyProviders,
  removeModelsFallback,
  removeUnsupportedRequestServiceTier,
  withIgnoredProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  ReasoningDetailsTransform,
  type BYOKResult,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { GEMMA_4_26B_A4B_IT_FREE_ID } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import { TEST_BYOK_ONLY_PROVIDERS_CONFIG } from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import type { PreferredProviderOrderConfig } from '@kilocode/db/schema-types';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  applyVercelSettings: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<object>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  resolveOpenRouterModelAlias: jest.fn(async (model: string) =>
    model === '~vendor/model-latest'
      ? 'vendor/model-2'
      : model === '~vendor/free-latest'
        ? 'vendor/model:free'
        : model === '~meta/ember-latest'
          ? 'meta/muse-ember-1.1:free'
          : model
  ),
}));

const USER_GATEWAY_TEST_MODEL = 'vendor/user-gateway-test-model';
const USER_GATEWAY_TEST_ORDER = ['google-vertex', 'amazon-bedrock'];

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config'),
  getCustomPricingConfig: jest.fn(async () => ({ free_models: [], expensive_models: [] })),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProvidersConfig: jest.fn(
    async () =>
      jest.requireActual<typeof ByokOnlyProvidersHelper>(
        '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
      ).TEST_BYOK_ONLY_PROVIDERS_CONFIG
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config', () => ({
  getPreferredProviderOrderConfig: jest.fn(async () => ({
    rules: [
      { includes: ['user-gateway-test-model'], providers: ['google-vertex', 'amazon-bedrock'] },
    ],
  })),
}));

function makeRequest(
  model: string,
  models?: string[]
): Extract<GatewayRequest, { kind: 'chat_completions' }> {
  return {
    kind: 'chat_completions',
    body: {
      model,
      models,
      messages: [{ role: 'user', content: 'hello' }],
    },
  };
}

function makeProvider(responseTransforms: Provider['responseTransforms']): Provider {
  return {
    type: 'openrouter',
    apiUrl: 'https://example.com/v1',
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: 'test-key',
    apiKeyHeader: null,
    supportedChatApis: ['chat_completions'],
    responseTransforms,
    async transformRequest() {},
  };
}

function makeMessagesRequest(model: string): Extract<GatewayRequest, { kind: 'messages' }> {
  return {
    kind: 'messages',
    body: {
      model,
      max_tokens: 2_048,
      messages: [{ role: 'user', content: 'hello' }],
    },
  };
}

describe('removeUnsupportedRequestServiceTier', () => {
  it('removes and logs the request-level tier for the auto small free model', () => {
    const model = GEMMA_4_26B_A4B_IT_FREE_ID;
    const request = makeRequest(model);
    request.body.service_tier = 'priority';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    removeUnsupportedRequestServiceTier(model, request);

    expect(request.body.service_tier).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[applyProviderSpecificLogic] Removed unsupported request-level service tier',
      {
        model,
        requestKind: 'chat_completions',
        serviceTier: 'priority',
        reason: 'auto small free model',
      }
    );
    warn.mockRestore();
  });

  it.each(['auto', 'default', 'flex', 'priority', 'scale'] as const)(
    'records the recognized tier verbatim (%s)',
    tier => {
      const model = GEMMA_4_26B_A4B_IT_FREE_ID;
      const request = makeRequest(model);
      request.body.service_tier = tier;
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      removeUnsupportedRequestServiceTier(model, request);

      expect(request.body.service_tier).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed unsupported request-level service tier',
        expect.objectContaining({ serviceTier: tier })
      );
      warn.mockRestore();
    }
  );

  it.each(['unrecognized-tier', 'constructor', '__proto__', 42, null] as const)(
    'records only a recognized tier value (%s)',
    tier => {
      const model = GEMMA_4_26B_A4B_IT_FREE_ID;
      const request = makeRequest(model);
      request.body.service_tier = tier as unknown as typeof request.body.service_tier;
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      removeUnsupportedRequestServiceTier(model, request);

      expect(request.body.service_tier).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed unsupported request-level service tier',
        {
          model,
          requestKind: 'chat_completions',
          serviceTier: 'unrecognized',
          reason: 'auto small free model',
        }
      );
      warn.mockRestore();
    }
  );

  it.each(['google/gemini-3.8-flash', 'vendor/standard-model'])(
    'preserves the request-level tier for %s',
    model => {
      const request = makeRequest(model);
      request.body.service_tier = 'priority';

      removeUnsupportedRequestServiceTier(model, request);

      expect(request.body.service_tier).toBe('priority');
    }
  );
});

describe('applyProviderSpecificLogic JSON ref field sanitization', () => {
  async function applyToToolResult(model: string, content: string) {
    const request = makeRequest(model);
    request.body.messages = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content },
    ];

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    return request.body.messages.find(message => message.role === 'tool')?.content;
  }

  it('sanitizes JSON ref fields for Gemini models', async () => {
    const content = await applyToToolResult(
      'google/gemini-3.1-pro-preview:free',
      '{"$ref":"#/$defs/result"}'
    );

    expect(content).toBe('{"_ref":"#/$defs/result"}');
  });

  it('preserves JSON ref fields for non-Gemini models', async () => {
    const content = await applyToToolResult('vendor/model:free', '{"$ref":"#/$defs/result"}');

    expect(content).toBe('{"$ref":"#/$defs/result"}');
  });
});

async function applyRequest(provider: Provider, model: string, request: GatewayRequest) {
  await applyProviderSpecificLogic({
    provider,
    requestedModel: model,
    requestToMutate: request,
    extraHeaders: {},
    userByok: null,
    originalHeaders: EmptyFraudDetectionHeaders,
    userId: 'user-1',
    organizationId: null,
    sessionId: null,
    taskId: null,
    isNonTrialEnterprise: false,
    dataRegion: null,
  });
}

describe('applyProviderSpecificLogic Chat Completions effort', () => {
  it.each([
    ['low', 'high', 'enabled'],
    ['none', 'high', 'disabled'],
    ['high', 'none', 'enabled'],
  ] as const)(
    'uses client reasoning.effort %s over reasoning_effort %s before the thinking toggle',
    async (effort, alias, type) => {
      const request = makeRequest('vendor/model');
      request.body.reasoning = { effort };
      request.body.reasoning_effort = alias;
      const provider = makeProvider(null);
      provider.transformRequest = async ({ request }) =>
        applyThinkingToggleAndReasoningEffort(request);

      await applyRequest(provider, request.body.model, request);

      expect(request.body.thinking).toEqual({ type });
      expect(request.body.reasoning_effort).toBe(effort);
      expect(request.body).not.toHaveProperty('reasoning');
    }
  );

  it.each([
    ReasoningDetailsTransform.ReasoningContent,
    ReasoningDetailsTransform.Reasoning,
    ReasoningDetailsTransform.MistralThinking,
    ReasoningDetailsTransform.GeminiThought,
  ])('resolves client conflicts before %s selects the upstream format', async transform => {
    const request = makeRequest('vendor/model');
    request.body.reasoning = { effort: 'low' };
    request.body.reasoning_effort = 'none';

    await applyRequest(makeProvider(transform), request.body.model, request);

    if (transform === ReasoningDetailsTransform.GeminiThought) {
      expect(request.body).toHaveProperty('google.thinking_config.thinking_level', 'low');
    } else {
      expect(request.body.reasoning_effort).toBe('low');
    }
  });

  it.each([
    ['high', 'none'],
    ['none', 'high'],
  ] as const)(
    'forwards reasoning.effort %s over reasoning_effort %s on passthrough routes',
    async (effort, alias) => {
      const request = makeRequest('vendor/model');
      request.body.reasoning = { effort, exclude: true };
      request.body.reasoning_effort = alias;

      await applyRequest(OPENROUTER, request.body.model, request);

      expect(request.body.reasoning).toEqual({ effort, exclude: true });
      expect(request.body.reasoning_effort).toBe(effort);
    }
  );
});

describe('applyProviderSpecificLogic OpenAI function tools', () => {
  it.each([VERCEL_AI_GATEWAY, OPENROUTER])(
    'defaults omitted Responses strict flags on $type, including namespaced functions',
    async provider => {
      const model = 'openai/gpt-6.3-astra';
      const fn = { type: 'function' as const, name: 'search', parameters: { type: 'object' } };
      const namespace = {
        type: 'namespace' as const,
        name: 'files',
        description: 'File tools',
        tools: [{ ...fn }, { ...fn, name: 'read', strict: true }],
      };
      const request = {
        kind: 'responses',
        body: { model, input: 'hello', tools: [{ ...fn }, namespace], parallel_tool_calls: true },
      } as GatewayRequest;

      await applyRequest(provider, model, request);

      expect(request.body).toMatchObject({
        parallel_tool_calls: true,
        tools: [
          { ...fn, strict: false },
          {
            tools: [
              { ...fn, strict: false },
              { ...fn, name: 'read', strict: true },
            ],
          },
        ],
      });
    }
  );

  it('defaults omitted strict flags on nested Chat Completions functions', async () => {
    const model = 'private-a1b2c3d4e5/gpt-5.5';
    const request = makeRequest(model);
    request.body.tools = [
      { type: 'function', function: { name: 'search' } },
      { type: 'function', function: { name: 'read', strict: true } },
      { type: 'function', function: { name: 'list', strict: null } },
    ];

    await applyRequest({ ...makeProvider(null), type: 'direct-byok' }, model, request);

    expect(request.body.tools).toEqual([
      { type: 'function', function: { name: 'search', strict: false } },
      { type: 'function', function: { name: 'read', strict: true } },
      { type: 'function', function: { name: 'list', strict: null } },
    ]);
  });

  it.each(['openai/gpt-oss-120b', 'gpt-oss-20b', 'vendor/model'])(
    'leaves omitted strict flags absent for %s',
    async model => {
      const request = makeRequest(model);
      request.body.tools = [{ type: 'function', function: { name: 'search' } }];
      await applyRequest(OPENROUTER, model, request);
      expect(request.body.tools).toEqual([{ type: 'function', function: { name: 'search' } }]);
    }
  );
});

describe('applyProviderSpecificLogic latest aliases', () => {
  async function upstreamModel(provider: Provider, model: string) {
    const request = makeRequest(model);
    await applyRequest(provider, model, request);
    return request.body.model;
  }

  it('sends OpenRouter the target a latest alias resolves to', async () => {
    await expect(upstreamModel(makeProvider(null), '~vendor/model-latest')).resolves.toBe(
      'vendor/model-2'
    );
  });

  it('leaves other OpenRouter models unchanged', async () => {
    await expect(upstreamModel(makeProvider(null), 'vendor/model-1')).resolves.toBe(
      'vendor/model-1'
    );
  });

  it('leaves the alias to the Vercel settings on the Vercel route', async () => {
    await expect(upstreamModel(VERCEL_AI_GATEWAY, '~vendor/model-latest')).resolves.toBe(
      '~vendor/model-latest'
    );
  });
});

describe('applyProviderSpecificLogic recursive tool schemas', () => {
  async function applyToToolParameters(model: string) {
    const request: Extract<GatewayRequest, { kind: 'responses' }> = {
      kind: 'responses',
      body: {
        model,
        input: 'hello',
        tools: [
          {
            type: 'function',
            name: 'filter',
            strict: false,
            parameters: {
              type: 'object',
              properties: { filters: { $ref: '#/$defs/filters' } },
              $defs: {
                filters: { type: 'array', items: { $ref: '#/$defs/filters' } },
              },
            },
          },
        ],
      },
    };

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    const tool = request.body.tools?.[0];
    return tool?.type === 'function' ? tool.parameters : undefined;
  }

  it('removes recursive refs for Muse models', async () => {
    const parameters = await applyToToolParameters('meta/muse-spark-1.3');

    expect(parameters?.$defs).toEqual({ filters: { type: 'array', items: { type: 'array' } } });
  });

  it('preserves recursive refs for other models', async () => {
    const parameters = await applyToToolParameters('vendor/model');

    expect(parameters?.$defs).toEqual({
      filters: { type: 'array', items: { $ref: '#/$defs/filters' } },
    });
  });
});

describe('applyProviderSpecificLogic top-level tool schema combinators', () => {
  async function applyToTool(model: string) {
    const request = makeMessagesRequest(model);
    request.body.tools = [
      {
        name: 'nteract_create_cell',
        description: 'Create a cell.',
        input_schema: {
          type: 'object',
          properties: { notebook_id: { type: ['string', 'null'] } },
          oneOf: [{ required: ['notebook_id'] }],
        },
      },
    ];

    await applyRequest(makeProvider(null), model, request);

    return request.body.tools[0];
  }

  it('removes top-level combinators for Claude models', async () => {
    const tool = await applyToTool('anthropic/claude-opus-5.5');

    expect(tool).toEqual({
      name: 'nteract_create_cell',
      description:
        'Create a cell.\n\nThe input must also match exactly one of these JSON schemas: [{"required":["notebook_id"]}]',
      input_schema: {
        type: 'object',
        properties: { notebook_id: { type: ['string', 'null'] } },
        required: ['notebook_id'],
      },
    });
  });

  it('preserves top-level combinators for other models', async () => {
    const tool = await applyToTool('vendor/model');

    expect(tool).toEqual({
      name: 'nteract_create_cell',
      description: 'Create a cell.',
      input_schema: {
        type: 'object',
        properties: { notebook_id: { type: ['string', 'null'] } },
        oneOf: [{ required: ['notebook_id'] }],
      },
    });
  });
});

describe('applyProviderSpecificLogic untyped tool schema enums', () => {
  async function applyToToolParameters(model: string) {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model,
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'edit_page',
              parameters: {
                type: 'object',
                properties: { op: { enum: ['set_title', 'delete_block'] } },
              },
            },
          },
        ],
      },
    };

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    const tool = request.body.tools?.[0];
    return tool?.type === 'function' ? tool.function.parameters?.properties : undefined;
  }

  it('adds enum types for Kimi models', async () => {
    const properties = await applyToToolParameters('moonshotai/kimi-k3.1-pro');

    expect(properties).toEqual({ op: { type: 'string', enum: ['set_title', 'delete_block'] } });
  });

  it('preserves untyped enums for other models', async () => {
    const properties = await applyToToolParameters('vendor/model');

    expect(properties).toEqual({ op: { enum: ['set_title', 'delete_block'] } });
  });
});

describe('applyProviderSpecificLogic Gemini tool schemas', () => {
  async function applyToToolParameters(model: string) {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model,
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'edit_page',
              parameters: {
                type: 'object',
                properties: {
                  align: { anyOf: [{ type: 'string' }], nullable: true, enum: ['left', 'null'] },
                },
              },
            },
          },
        ],
      },
    };

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    const tool = request.body.tools?.[0];
    return tool?.type === 'function' ? tool.function.parameters?.properties : undefined;
  }

  it('moves keys beside anyOf into its branches for Gemini models', async () => {
    const properties = await applyToToolParameters('google/gemini-3.7-flash');

    expect(properties).toEqual({
      align: { anyOf: [{ type: 'string', enum: ['left'] }, { type: 'null' }] },
    });
  });

  it('preserves keys beside anyOf for other models', async () => {
    const properties = await applyToToolParameters('vendor/model');

    expect(properties).toEqual({
      align: { anyOf: [{ type: 'string' }], nullable: true, enum: ['left', 'null'] },
    });
  });
});

describe('applyProviderSpecificLogic OpenRouter Gemini signature suffixes', () => {
  const model = 'google/gemini-4-neon';
  const googleSignature = 'AY89a1+FAKE/SIGNATURE==';
  const openRouterSignature = `${googleSignature}.eyJlbmRwb2ludF9zbHVnIjoiZmFrZSJ9`;

  async function apply(provider: Provider) {
    const request = makeRequest(model);
    request.body.messages.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
        reasoning_details: [
          {
            type: 'reasoning.encrypted',
            format: 'google-gemini-v1',
            id: 'call_1',
            data: openRouterSignature,
          },
          { type: 'reasoning.encrypted', format: 'unknown', data: 'other.data' },
        ],
      } as never,
      { role: 'tool', tool_call_id: 'call_1', content: 'done' }
    );
    await applyProviderSpecificLogic({
      provider,
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    return request.body.messages[1];
  }

  it('keeps the suffix for OpenRouter, which reads it', async () => {
    const message = await apply(OPENROUTER);

    expect(message).toMatchObject({
      reasoning_details: [{ data: openRouterSignature }, { data: 'other.data' }],
    });
  });

  it('strips the suffix for Vercel', async () => {
    const message = await apply(VERCEL_AI_GATEWAY);

    expect(message).toMatchObject({
      reasoning_details: [{ data: googleSignature }, { data: 'other.data' }],
    });
  });

  it('sends direct Gemini routes the signature Google issued', async () => {
    const message = await apply({
      ...makeProvider(ReasoningDetailsTransform.GeminiThought),
      type: 'custom',
    });

    expect(message).toMatchObject({
      tool_calls: [{ extra_content: { google: { thought_signature: googleSignature } } }],
    });
  });
});

describe('applyReasoningDetailsTransform', () => {
  function makeReasoningRequest(): Extract<GatewayRequest, { kind: 'chat_completions' }> {
    return {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [
          { role: 'user', content: 'hello' },
          {
            role: 'assistant',
            content: 'hi',
            reasoning_details: [
              { type: 'reasoning.text' as const, text: 'thinking ', signature: null },
              { type: 'reasoning.summary' as const, summary: 'summary must not be transplanted' },
              { type: 'reasoning.encrypted' as const, data: 'opaque-blob' },
              { type: 'reasoning.text' as const, text: 'hard' },
            ],
          } as never,
        ],
      },
    };
  }

  it('folds reasoning_details into reasoning_content when the transform is enabled', () => {
    const request = makeReasoningRequest();

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    expect('reasoning_details' in assistant).toBe(false);
    expect(assistant.reasoning_content).toBe('thinking hard');
  });

  it('replaces the reasoning object with reasoning_effort for reasoning-content upstreams', () => {
    const request = makeReasoningRequest();
    request.body.reasoning = { effort: 'high', enabled: true };

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(request.body).not.toHaveProperty('reasoning');
    expect(request.body.reasoning_effort).toBe('high');
  });

  it('folds reasoning_details into a reasoning string for reasoning upstreams', () => {
    const request = makeReasoningRequest();
    request.body.reasoning = { effort: 'high', enabled: true };

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.Reasoning), request);

    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    expect('reasoning_details' in assistant).toBe(false);
    expect(assistant).not.toHaveProperty('reasoning_content');
    expect(assistant.reasoning).toBe('thinking hard');
    expect(request.body).not.toHaveProperty('reasoning');
    expect(request.body.reasoning_effort).toBe('high');
  });

  it('keeps a legacy reasoning string for reasoning upstreams without reasoning_details', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    delete assistant.reasoning_details;
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.Reasoning), request);

    expect(assistant.reasoning).toBe('legacy thinking');
    expect(assistant).not.toHaveProperty('reasoning_content');
  });

  it('keeps the reasoning object without a transform', () => {
    const request = makeReasoningRequest();
    request.body.reasoning = { effort: 'high' };

    applyReasoningDetailsTransform(makeProvider(null), request);

    expect(request.body.reasoning).toEqual({ effort: 'high' });
    expect(request.body).not.toHaveProperty('reasoning_effort');
  });

  it('drops the legacy reasoning string next to reasoning_details', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning = 'thinking hard';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant.reasoning_content).toBe('thinking hard');
  });

  it('folds a legacy reasoning string into reasoning_content without reasoning_details', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    delete assistant.reasoning_details;
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant.reasoning_content).toBe('legacy thinking');
  });

  it('keeps existing reasoning_content over a legacy reasoning string', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    delete assistant.reasoning_details;
    assistant.reasoning = 'legacy thinking';
    assistant.reasoning_content = 'upstream thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant.reasoning_content).toBe('upstream thinking');
  });

  it('keeps a legacy reasoning string when reasoning_details is an empty array', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [];
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant).not.toHaveProperty('reasoning_details');
    expect(assistant.reasoning_content).toBe('legacy thinking');
  });

  it('keeps a legacy reasoning string when reasoning_details hold only encrypted entries', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [{ type: 'reasoning.encrypted', data: 'opaque-blob' }];
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant).not.toHaveProperty('reasoning_details');
    expect(assistant.reasoning_content).toBe('legacy thinking');
  });

  it('keeps a legacy reasoning string when reasoning_details fold to no text for reasoning upstreams', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [{ type: 'reasoning.encrypted', data: 'opaque-blob' }];
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.Reasoning), request);

    expect(assistant).not.toHaveProperty('reasoning_details');
    expect(assistant.reasoning).toBe('legacy thinking');
  });

  it('keeps a legacy reasoning string when reasoning_details are blank', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [
      { type: 'reasoning.text', text: '' },
      { type: 'reasoning.summary', summary: '' },
    ];
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant).not.toHaveProperty('reasoning_details');
    expect(assistant.reasoning_content).toBe('legacy thinking');
  });

  it.each([
    {
      responseTransform: ReasoningDetailsTransform.ReasoningContent,
      targetField: 'reasoning_content',
    },
    { responseTransform: ReasoningDetailsTransform.Reasoning, targetField: 'reasoning' },
  ] as const)(
    'does not transplant summary-only reasoning_details into $targetField',
    ({ responseTransform, targetField }) => {
      const request = makeReasoningRequest();
      const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
      assistant.reasoning_details = [{ type: 'reasoning.summary', summary: 'summarized thought' }];

      applyReasoningDetailsTransform(makeProvider(responseTransform), request);

      expect(assistant).not.toHaveProperty('reasoning_details');
      expect(assistant).not.toHaveProperty(targetField);
    }
  );

  it.each([
    {
      responseTransform: ReasoningDetailsTransform.ReasoningContent,
      targetField: 'reasoning_content',
    },
    { responseTransform: ReasoningDetailsTransform.Reasoning, targetField: 'reasoning' },
  ] as const)(
    'falls back to legacy raw reasoning when $targetField has no reasoning.text entries',
    ({ responseTransform, targetField }) => {
      const request = makeReasoningRequest();
      const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
      assistant.reasoning_details = [
        { type: 'reasoning.summary', summary: 'summarized thought' },
        { type: 'reasoning.encrypted', data: 'opaque-blob' },
      ];
      assistant.reasoning = 'legacy raw reasoning';

      applyReasoningDetailsTransform(makeProvider(responseTransform), request);

      expect(assistant).not.toHaveProperty('reasoning_details');
      expect(assistant).toHaveProperty(targetField, 'legacy raw reasoning');
    }
  );

  it('keeps an empty target field for a legacy reasoning string when reasoning_details is empty', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [];
    assistant.reasoning = 'legacy thinking';
    assistant.reasoning_content = '';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant.reasoning_content).toBe('legacy thinking');
  });

  it('keeps a set target field when reasoning_details is an empty array', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning_details = [];
    assistant.reasoning = 'legacy thinking';
    assistant.reasoning_content = 'upstream thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant.reasoning_content).toBe('upstream thinking');
  });

  it('prefers folded reasoning_details over a legacy reasoning string', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning = 'legacy thinking';

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant.reasoning_content).toBe('thinking hard');
  });

  it('drops the legacy reasoning string for Gemini', () => {
    const request = makeReasoningRequest();
    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    assistant.reasoning = 'thinking hard';

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.GeminiThought), request);

    expect(assistant).not.toHaveProperty('reasoning');
    expect(assistant).not.toHaveProperty('reasoning_details');
  });

  it('leaves reasoning_details untouched without a transform', () => {
    const request = makeReasoningRequest();

    applyReasoningDetailsTransform(makeProvider(null), request);

    const assistant = request.body.messages[1] as unknown as Record<string, unknown>;
    expect(assistant.reasoning_details).toBeDefined();
    expect(assistant.reasoning_content).toBeUndefined();
  });

  it.each([
    [false, { thought_tag_marker: 'think' }],
    [undefined, { thought_tag_marker: 'think' }],
    [true, {}],
  ])(
    'asks Gemini for thought tags only without streaming (stream: %s)',
    (stream, expectedMarker) => {
      const request = makeReasoningRequest();
      request.body.stream = stream;
      request.body.reasoning_effort = 'high';

      applyReasoningDetailsTransform(
        makeProvider(ReasoningDetailsTransform.GeminiThought),
        request
      );

      expect((request.body as { google?: unknown }).google).toEqual({
        thinking_config: { thinking_level: 'high', include_thoughts: true },
        ...expectedMarker,
      });
    }
  );

  it('maps Gemini encrypted details to matching tool-call signatures', () => {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        reasoning_effort: 'high',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
              },
            ],
            reasoning_details: [
              {
                type: 'reasoning.encrypted',
                data: 'opaque-signature',
                id: 'call-1',
                format: 'google-gemini-v1',
              },
            ],
          } as never,
        ],
      },
    };

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.GeminiThought), request);

    expect(request.body).toMatchObject({
      google: { thinking_config: { thinking_level: 'high', include_thoughts: true } },
      messages: [
        {
          tool_calls: [
            {
              id: 'call-1',
              extra_content: { google: { thought_signature: 'opaque-signature' } },
            },
          ],
        },
      ],
    });
    expect(request.body).not.toHaveProperty('reasoning_effort');
    expect(request.body.messages[0]).not.toHaveProperty('reasoning_details');
  });

  it('keeps id-less Gemini signatures on the message when tool calls are present', () => {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
              },
            ],
            reasoning_details: [
              {
                type: 'reasoning.encrypted',
                data: 'message-signature',
                format: 'google-gemini-v1',
              },
              {
                type: 'reasoning.encrypted',
                data: 'tool-signature',
                id: 'call-1',
                format: 'google-gemini-v1',
              },
            ],
          } as never,
        ],
      },
    };

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.GeminiThought), request);

    expect(request.body.messages[0]).toMatchObject({
      extra_content: { google: { thought_signature: 'message-signature' } },
      tool_calls: [
        {
          id: 'call-1',
          extra_content: { google: { thought_signature: 'tool-signature' } },
        },
      ],
    });
  });

  it('maps a Gemini detail whose id appears twice to the first matching tool call', () => {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'first', arguments: '{}' },
              },
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'second', arguments: '{}' },
              },
            ],
            reasoning_details: [
              {
                type: 'reasoning.encrypted',
                data: 'duplicate-id-signature',
                id: 'call-1',
                format: 'google-gemini-v1',
              },
            ],
          } as never,
        ],
      },
    };

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.GeminiThought), request);

    const assistant = request.body.messages[0] as unknown as Record<string, unknown>;
    const toolCalls = assistant.tool_calls as Array<Record<string, unknown>>;
    expect(toolCalls[0]).toMatchObject({
      function: { name: 'first' },
      extra_content: { google: { thought_signature: 'duplicate-id-signature' } },
    });
    expect(toolCalls[1]).toMatchObject({ function: { name: 'second' } });
    expect(toolCalls[1]).not.toHaveProperty('extra_content');
  });

  it('keeps a Gemini detail with no matching tool-call id on the message', () => {
    const request: Extract<GatewayRequest, { kind: 'chat_completions' }> = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
              },
            ],
            reasoning_details: [
              {
                type: 'reasoning.encrypted',
                data: 'unmatched-signature',
                id: 'call-other',
                format: 'google-gemini-v1',
              },
            ],
          } as never,
        ],
      },
    };

    applyReasoningDetailsTransform(makeProvider(ReasoningDetailsTransform.GeminiThought), request);

    const assistant = request.body.messages[0] as unknown as Record<string, unknown>;
    expect(assistant).toMatchObject({
      extra_content: { google: { thought_signature: 'unmatched-signature' } },
    });
    expect((assistant.tool_calls as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'extra_content'
    );
  });

  it('does not touch Messages requests', () => {
    const request = makeMessagesRequest('vendor/model');

    applyReasoningDetailsTransform(
      makeProvider(ReasoningDetailsTransform.ReasoningContent),
      request
    );

    expect(request.body.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });
});

describe('removeModelsFallback', () => {
  it.each(['anthropic/claude-fable-5', 'anthropic/claude-opus-5', 'openai/gpt-4o'])(
    'removes and logs caller-provided fallbacks for %s',
    requestedModel => {
      const request = makeRequest(requestedModel, ['caller/fallback']);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      removeModelsFallback(requestedModel, request);

      expect(request.body.models).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed caller-provided fallback models',
        {
          model: requestedModel,
          requestKind: 'chat_completions',
          modelsPresent: true,
          modelsCount: 1,
          fallbacksPresent: false,
          fallbacksCount: null,
        }
      );
      warn.mockRestore();
    }
  );

  it.each([[[{ model: 'anthropic/claude-opus-4.6' }]], ['default']])(
    'removes and logs caller-provided Messages API fallbacks %j',
    fallbacks => {
      const model = 'thinkingmachines/inkling-small:free';
      const request = makeMessagesRequest(model);
      request.body.fallbacks = fallbacks;
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      removeModelsFallback(model, request);

      expect(request.body).not.toHaveProperty('fallbacks');
      expect(warn).toHaveBeenCalledWith(
        '[applyProviderSpecificLogic] Removed caller-provided fallback models',
        {
          model,
          requestKind: 'messages',
          modelsPresent: false,
          modelsCount: null,
          fallbacksPresent: true,
          fallbacksCount: Array.isArray(fallbacks) ? fallbacks.length : null,
        }
      );
      warn.mockRestore();
    }
  );

  it.each([
    ['no fallback fields', {}],
    ['empty models', { models: [] }],
    ['null fallbacks', { fallbacks: null }],
    ['empty fallbacks', { fallbacks: [] }],
  ])('does not log when there is nothing to remove (%s)', (_, fields) => {
    const model = 'anthropic/claude-opus-5';
    const request = makeMessagesRequest(model);
    Object.assign(request.body, fields);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    removeModelsFallback(model, request);

    expect(request.body).not.toHaveProperty('models');
    expect(request.body).not.toHaveProperty('fallbacks');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('removes Messages API fallbacks before a free model request is sent upstream', async () => {
    const model = 'thinkingmachines/inkling-small:free';
    const request = makeMessagesRequest(model);
    request.body.fallbacks = [{ model: 'anthropic/claude-opus-4.6' }];
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    expect(request.body).not.toHaveProperty('fallbacks');
    expect(warn).toHaveBeenCalledWith(
      '[applyProviderSpecificLogic] Removed caller-provided fallback models',
      expect.objectContaining({
        model,
        requestKind: 'messages',
        fallbacksPresent: true,
        fallbacksCount: 1,
      })
    );
    warn.mockRestore();
  });
});

describe('applyProviderSpecificLogic with a user gateway key', () => {
  const requestedModel = USER_GATEWAY_TEST_MODEL;

  async function apply(userByok: BYOKResult[] | null, provider = makeProvider(null)) {
    const request = makeRequest(requestedModel, ['caller/fallback']);
    await applyProviderSpecificLogic({
      provider,
      requestedModel,
      requestToMutate: request,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: true,
      dataRegion: null,
    });
    return request;
  }

  it('shapes a user Vercel AI Gateway key request like a managed Vercel request', async () => {
    const request = await apply(
      [{ providerId: 'vercel-ai-gateway', decryptedAPIKey: 'user-key' }],
      createUserVercelAiGatewayProvider('user-key')
    );

    expect(applyVercelSettings).toHaveBeenCalledWith(requestedModel, request, null, null);
  });

  it('passes inference provider keys to the Vercel settings', async () => {
    const userByok: BYOKResult[] = [{ providerId: 'anthropic', decryptedAPIKey: 'user-key' }];

    const request = await apply(userByok, VERCEL_AI_GATEWAY);

    expect(applyVercelSettings).toHaveBeenCalledWith(requestedModel, request, userByok, null);
  });

  it.each(['openrouter', 'vercel-ai-gateway'] as const)(
    'skips Kilo provider order for a %s key',
    async providerId => {
      const request = await apply([{ providerId, decryptedAPIKey: 'user-key' }]);

      expect(request.body.provider).toBeUndefined();
    }
  );

  it('keeps Kilo provider order on Kilo keys', async () => {
    const request = await apply(null);

    expect(request.body.provider).toEqual({ order: USER_GATEWAY_TEST_ORDER });
  });

  it('treats an empty key list as a user BYOK request, not a Kilo request', async () => {
    const request = makeRequest(requestedModel);
    const serverFeatures = { plugins: [{ id: 'web' }] };
    Object.assign(request.body, structuredClone(serverFeatures));

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel,
      requestToMutate: request,
      extraHeaders: {},
      userByok: [],
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: true,
      dataRegion: null,
    });

    expect(request.body).not.toMatchObject(serverFeatures);
    expect(request.body.provider).toBeUndefined();
  });

  it('classifies a list that holds a gateway key and an inference key as a gateway key', async () => {
    const userByok: BYOKResult[] = [
      { providerId: 'anthropic', decryptedAPIKey: 'inference-key' },
      { providerId: 'vercel-ai-gateway', decryptedAPIKey: 'gateway-key' },
    ];
    const request = makeRequest(requestedModel);
    const serverFeatures = { plugins: [{ id: 'web' }] };
    Object.assign(request.body, structuredClone(serverFeatures));

    await applyProviderSpecificLogic({
      provider: VERCEL_AI_GATEWAY,
      requestedModel,
      requestToMutate: request,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: true,
      dataRegion: 'eu',
    });

    expect(request.body).toMatchObject(serverFeatures);
    expect(request.body.provider).toBeUndefined();
    expect(applyVercelSettings).toHaveBeenCalledWith(requestedModel, request, null, null);
  });

  it.each([
    { providerId: 'openrouter', provider: makeProvider(null), tool: 'openrouter:web_search' },
    {
      providerId: 'vercel-ai-gateway',
      provider: createUserVercelAiGatewayProvider('user-key'),
      tool: 'vercel:perplexity_search',
    },
  ] as const)(
    'keeps paid server features for a $providerId key, which bills the user account',
    async ({ providerId, provider, tool }) => {
      const request = makeRequest(requestedModel);
      const serverFeatures = {
        plugins: [{ id: 'web' }],
        tools: [{ type: tool }],
        web_search_options: {},
      };
      Object.assign(request.body, structuredClone(serverFeatures));

      await applyProviderSpecificLogic({
        provider,
        requestedModel,
        requestToMutate: request,
        extraHeaders: {},
        userByok: [{ providerId, decryptedAPIKey: 'user-key' }],
        originalHeaders: EmptyFraudDetectionHeaders,
        userId: 'user-1',
        organizationId: null,
        sessionId: null,
        taskId: null,
        isNonTrialEnterprise: true,
        dataRegion: null,
      });

      expect(request.body).toMatchObject(serverFeatures);
    }
  );
});

describe('applyProviderSpecificLogic thinking block binding', () => {
  const model = 'anthropic/claude-opus-5.5';

  async function apply(
    provider: Provider,
    requestedModel = model,
    thinking: 'adaptive' | 'disabled' | 'omitted' = 'adaptive'
  ) {
    const request = makeMessagesRequest(requestedModel);
    request.body.thinking = thinking === 'omitted' ? undefined : { type: thinking };
    request.body.messages.push(
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'FAKE_PROVIDER_TEST_SIGNATURE' },
          { type: 'redacted_thinking', data: 'FAKE_PROVIDER_TEST_REDACTED_DATA' },
          { type: 'text', text: 'Previous answer.' },
        ],
      },
      { role: 'user', content: 'Continue.' }
    );
    const extraHeaders: Record<string, string> = {};
    await applyProviderSpecificLogic({
      provider,
      requestedModel,
      requestToMutate: request,
      extraHeaders,
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    return { thinking: request.body.thinking, messages: request.body.messages, extraHeaders };
  }

  it.each([
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY, model },
    { name: 'OpenRouter', provider: OPENROUTER, model },
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY, model: 'anthropic/claude-opus-latest' },
    { name: 'OpenRouter', provider: OPENROUTER, model: 'anthropic/claude-opus-latest' },
  ])('drops mismatched thinking blocks on $name for $model', async ({ provider, model }) => {
    const { thinking, extraHeaders } = await apply(provider, model);

    expect(thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(extraHeaders['anthropic-beta']).toBe(
      'fine-grained-tool-streaming-2025-05-14,thinking-binding-controls-2026-08-01'
    );
  });

  it.each([
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY },
    { name: 'OpenRouter', provider: OPENROUTER },
  ])('handles disabled and omitted thinking on $name', async ({ provider }) => {
    const disabled = await apply(provider, model, 'disabled');
    const omitted = await apply(provider, model, 'omitted');

    expect(disabled.thinking).toEqual({ type: 'disabled' });
    expect(disabled.messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Previous answer.' }],
    });
    expect(omitted.thinking).toEqual({
      type: 'adaptive',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(omitted.messages[1]).toMatchObject({
      content: [{ type: 'thinking' }, { type: 'redacted_thinking' }, { type: 'text' }],
    });
    for (const headers of [disabled.extraHeaders, omitted.extraHeaders]) {
      expect(headers['anthropic-beta']).toContain('thinking-binding-controls-2026-08-01');
      expect(headers['x-anthropic-beta']).toContain('thinking-binding-controls-2026-08-01');
    }
  });

  it('leaves upstreams without verified support untouched', async () => {
    const { thinking, extraHeaders } = await apply({ ...makeProvider(null), type: 'custom' });

    expect(thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(extraHeaders['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
  });
});

describe('applyProviderSpecificLogic whitespace-only messages', () => {
  const model = 'anthropic/claude-opus-5.5';

  it.each([
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY },
    { name: 'OpenRouter', provider: OPENROUTER },
    { name: 'a direct provider', provider: { ...makeProvider(null), type: 'custom' as const } },
  ])('removes a whitespace-only assistant turn on $name', async ({ provider }) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const toolUse = { type: 'tool_use' as const, id: 'toolu_1', name: 'read', input: {} };
    const toolResult = { type: 'tool_result' as const, tool_use_id: 'toolu_1', content: 'ok' };
    const request = makeMessagesRequest(model);
    request.body.thinking = { type: 'adaptive' };
    request.body.messages = [
      { role: 'user', content: [{ type: 'text', text: 'Read the file.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Use the read tool.', signature: 'sig-1' },
          { type: 'text', text: '\n\n' },
          toolUse,
        ],
      },
      { role: 'user', content: [toolResult] },
      { role: 'assistant', content: [{ type: 'text', text: '\n\n' }] },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Continue.', cache_control: { type: 'ephemeral' } }],
      },
    ];

    await applyProviderSpecificLogic({
      provider,
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    expect(request.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Read the file.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Use the read tool.', signature: 'sig-1' },
          { type: 'text', text: '\n\n' },
          toolUse,
        ],
      },
      { role: 'user', content: [toolResult] },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Continue.', cache_control: { type: 'ephemeral' } }],
      },
    ]);
    jest.restoreAllMocks();
  });
});

describe('applyProviderSpecificLogic paid server features', () => {
  const fields = {
    web_search_options: { search_context_size: 'high' },
    plugins: [{ id: 'web' }],
    tools: [
      { type: 'openrouter:web_search' },
      { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
    ],
  };

  const userByok: BYOKResult[] = [{ providerId: 'anthropic', decryptedAPIKey: 'key' }];

  async function applyToRequest(
    request: Extract<GatewayRequest, { kind: 'chat_completions' | 'generate_content' }>,
    byok: BYOKResult[] | null,
    provider = makeProvider(null)
  ) {
    await applyProviderSpecificLogic({
      provider,
      requestedModel: request.body.model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: byok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
  }

  async function applyTo(model: string, byok: BYOKResult[] | null = null) {
    const request = makeRequest(model);
    Object.assign(request.body, structuredClone(fields));
    await applyToRequest(request, byok);
    return request.body;
  }

  it.each([
    { model: 'vendor/model:free', byok: null, payer: 'Kilo' },
    {
      model: 'vendor/model:free',
      byok: [{ providerId: 'openrouter' as const, decryptedAPIKey: 'key' }],
      payer: 'a user gateway key',
    },
    { model: 'vendor/model', byok: userByok, payer: 'an inference key' },
  ])('removes paid server features from $model with $payer', async ({ model, byok }) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const body = await applyTo(model, byok);

    expect(body).not.toHaveProperty('web_search_options');
    expect(body.plugins).toEqual([{ id: 'file-parser', pdf: { engine: 'cloudflare-ai' } }]);
    expect(body.tools).toEqual([fields.tools[1]]);
    warn.mockRestore();
  });

  it('keeps paid server features for an ordinary alias targeting a free model', async () => {
    const body = await applyTo('~vendor/free-latest');
    expect(body).toMatchObject({ ...fields, model: 'vendor/model:free' });
  });

  it('keeps them for paid model requests without BYOK', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const body = await applyTo('vendor/model');

    expect(body).toMatchObject(fields);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('removes Gemini built-ins but keeps client functions on direct BYOK', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const request: GatewayRequest = {
      kind: 'generate_content',
      body: {
        model: 'opencode-go/gemini-4-argon',
        contents: [],
        tools: [
          { googleSearch: {}, functionDeclarations: [{ name: 'lookup' }] },
          { urlContext: {} },
        ],
      },
    };

    await applyToRequest(request, [{ providerId: 'opencode-go', decryptedAPIKey: 'key' }], {
      ...makeProvider(null),
      type: 'direct-byok',
      supportedChatApis: ['generate_content'],
    });

    expect(request.body.tools).toEqual([{ functionDeclarations: [{ name: 'lookup' }] }]);
    warn.mockRestore();
  });

  it('removes Vercel server tools from user BYOK requests routed through Vercel', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const model = 'anthropic/claude-sonnet-4.5';
    const request = makeRequest(model);
    Object.assign(request.body, {
      web_search_options: {},
      tools: [{ type: 'vercel:perplexity_search' }, structuredClone(fields.tools[1])],
      tool_choice: { type: 'vercel:perplexity_search' },
    });

    await applyToRequest(request, userByok, VERCEL_AI_GATEWAY);

    expect(request.body).not.toHaveProperty('web_search_options');
    expect(request.body.tools).toEqual([fields.tools[1]]);
    expect(request.body).not.toHaveProperty('tool_choice');
    expect(request.body).not.toHaveProperty('plugins');
    expect(warn).toHaveBeenCalledWith(
      '[applyProviderSpecificLogic] Removed paid server features from free or BYOK request',
      expect.objectContaining({ model, removedToolCount: 1 })
    );
    warn.mockRestore();
  });
});

describe('applyPreferredProvider', () => {
  const config: PreferredProviderOrderConfig = {
    rules: [
      { includes: ['openai', 'gpt'], excludes: ['gpt-oss'], providers: ['openai'] },
      { includes: ['claude'], providers: ['google-vertex', 'amazon-bedrock'] },
      { includes: ['kimi'], providers: ['amazon-bedrock', 'alibaba'] },
    ],
  };

  it.each(['openai/gpt-5.6-terra', 'openai/o3', 'gpt-5.5'])(
    'applies the order of the first matching rule to %s',
    model => {
      const request = makeRequest(model);

      applyPreferredProvider(config, TEST_BYOK_ONLY_PROVIDERS_CONFIG, model, request.body, true);

      expect(request.body.provider).toEqual({ order: ['openai'], ignore: ['amazon-bedrock'] });
    }
  );

  it('does not set a provider order when an exclude skips the rule', () => {
    const model = 'openai/gpt-oss-120b';
    const request = makeRequest(model);

    applyPreferredProvider(config, TEST_BYOK_ONLY_PROVIDERS_CONFIG, model, request.body, false);

    expect(request.body.provider).toBeUndefined();
  });

  it('does not set a provider order without a stored config', () => {
    const model = 'moonshotai/kimi-k3';
    const request = makeRequest(model);

    applyPreferredProvider(
      EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      model,
      request.body,
      true
    );

    expect(request.body.provider).toBeUndefined();
  });

  it('still ignores Amazon Bedrock for OpenAI models without a stored config', () => {
    const model = 'openai/gpt-5.5';
    const request = makeRequest(model);

    applyPreferredProvider(
      EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      model,
      request.body,
      false
    );

    expect(request.body.provider).toEqual({ ignore: ['amazon-bedrock'] });
  });

  it('still ignores Anthropic for Claude without a stored config', () => {
    const model = 'anthropic/claude-sonnet-4.5';
    const request = makeRequest(model);

    applyPreferredProvider(
      EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      model,
      request.body,
      false
    );

    expect(request.body.provider).toEqual({ ignore: ['anthropic'] });
  });

  it('prefers Vertex then Bedrock and ignores Anthropic for Fable', () => {
    const request = makeRequest('anthropic/claude-fable-5');

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'anthropic/claude-fable-5',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({
      order: ['google-vertex', 'amazon-bedrock'],
      ignore: ['anthropic'],
    });
  });

  it('does not ignore Anthropic for Claude when Anthropic is allowed', () => {
    const request = makeRequest('anthropic/claude-sonnet-4.5');

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'anthropic/claude-sonnet-4.5',
      request.body,
      true
    );

    expect(request.body.provider).toEqual({ order: ['google-vertex', 'amazon-bedrock'] });
  });

  it('ignores Anthropic for Claude even when the caller set an order', () => {
    const request = makeRequest('anthropic/claude-sonnet-4.5');
    request.body.provider = { order: ['anthropic'], ignore: ['azure', 'anthropic'] };

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'anthropic/claude-sonnet-4.5',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({
      order: ['anthropic'],
      ignore: ['azure', 'anthropic'],
    });
  });

  it('ignores Amazon Bedrock instead of Anthropic for OpenAI models', () => {
    const request = makeRequest('openai/gpt-5.5');

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'openai/gpt-5.5',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({ order: ['openai'], ignore: ['amazon-bedrock'] });
  });

  it('ignores Amazon Bedrock for OpenAI models even when the organization is a non-trial enterprise', () => {
    const request = makeRequest('openai/gpt-5.5');

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'openai/gpt-5.5',
      request.body,
      true
    );

    expect(request.body.provider).toEqual({ order: ['openai'], ignore: ['amazon-bedrock'] });
  });

  it('does not ignore Amazon Bedrock for gpt-oss', () => {
    const request = makeRequest('openai/gpt-oss-120b');

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'openai/gpt-oss-120b',
      request.body,
      false
    );

    expect(request.body.provider).toBeUndefined();
  });

  it('preserves valid provider options when adding order', () => {
    const request = makeRequest('anthropic/claude-sonnet-4.5');
    request.body.provider = { zdr: true };

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'anthropic/claude-sonnet-4.5',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({
      zdr: true,
      order: ['google-vertex', 'amazon-bedrock'],
      ignore: ['anthropic'],
    });
  });

  it('preserves an explicit provider order and allowed providers', () => {
    const request = makeRequest('moonshotai/kimi-k3');
    request.body.provider = { only: ['alibaba'], order: ['alibaba'] };

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'moonshotai/kimi-k3',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({ only: ['alibaba'], order: ['alibaba'] });
  });

  it('overwrites a malformed provider value', () => {
    const request = makeRequest('anthropic/claude-sonnet-4.5');
    Object.assign(request.body, { provider: 'lmstudio' });

    applyPreferredProvider(
      config,
      TEST_BYOK_ONLY_PROVIDERS_CONFIG,
      'anthropic/claude-sonnet-4.5',
      request.body,
      false
    );

    expect(request.body.provider).toEqual({
      order: ['google-vertex', 'amazon-bedrock'],
      ignore: ['anthropic'],
    });
  });
});

describe('applyProviderSpecificLogic Anthropic provider ignore', () => {
  async function applyToClaude(isNonTrialEnterprise: boolean, userByok: BYOKResult[] | null) {
    const model = 'anthropic/claude-sonnet-4.5';
    const request = makeRequest(model);

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: 'org-1',
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise,
      dataRegion: null,
    });

    return request.body.provider;
  }

  it('ignores Anthropic outside non-trial enterprise organizations', async () => {
    expect((await applyToClaude(false, null))?.ignore).toEqual(['anthropic']);
  });

  it('does not ignore Anthropic for non-trial enterprise organizations', async () => {
    expect((await applyToClaude(true, null))?.ignore).toBeUndefined();
  });

  it('does not ignore Anthropic for BYOK requests', async () => {
    expect(
      (await applyToClaude(false, [{ providerId: 'anthropic', decryptedAPIKey: 'key' }]))?.ignore
    ).toBeUndefined();
  });
  it("adds no Kilo provider order to a request served by the user's own provider key", async () => {
    const request = makeRequest(USER_GATEWAY_TEST_MODEL);

    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: USER_GATEWAY_TEST_MODEL,
      requestToMutate: request,
      extraHeaders: {},
      userByok: [{ providerId: 'bedrock', decryptedAPIKey: 'key' }],
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: 'org-1',
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    expect(request.body.provider).toBeUndefined();
  });
});

describe('applyProviderSpecificLogic mandatory Muse reasoning', () => {
  const model = 'meta/muse-ember-1.1:free';
  const routes = [
    { name: 'a Kilo OpenRouter key', provider: OPENROUTER, userByok: null },
    {
      name: 'a user OpenRouter key',
      provider: createUserOpenRouterProvider('user-key'),
      userByok: [{ providerId: 'openrouter', decryptedAPIKey: 'user-key' }] satisfies BYOKResult[],
    },
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY, userByok: null },
    {
      name: 'a direct provider',
      provider: { ...makeProvider(null), type: 'custom' as const },
      userByok: null,
    },
  ];

  async function apply<Request extends GatewayRequest>(
    request: Request,
    provider: Provider = OPENROUTER,
    userByok: BYOKResult[] | null = null
  ): Promise<Request['body']> {
    await applyProviderSpecificLogic({
      provider,
      requestedModel: request.body.model ?? model,
      requestToMutate: request,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    return request.body;
  }

  function makeDisabledChatRequest(requestModel = model) {
    const request = makeRequest(requestModel);
    request.body.reasoning_effort = 'none';
    request.body.reasoning = { effort: 'none', enabled: false };
    return request;
  }

  function expectNoChatReasoningDisable(body: OpenRouterChatCompletionRequest) {
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).toMatchObject({ model, messages: [{ role: 'user', content: 'hello' }] });
  }

  it.each(routes)(
    'drops disabled Chat Completions reasoning on $name',
    async ({ provider, userByok }) => {
      expectNoChatReasoningDisable(await apply(makeDisabledChatRequest(), provider, userByok));
    }
  );

  it.each([
    'meta/muse-ember-1.1',
    'meta/muse-ember',
    'meta/muse-spark-1.3',
    'meta/muse-spark-1.3-contributor',
    'meta/muse-wonder',
    'meta/muse-glimmer-30b:batch',
  ])('drops disabled Chat Completions reasoning for %s', async museModel => {
    const body = await apply(makeDisabledChatRequest(museModel));

    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
    expect(body.model).toBe(museModel);
  });

  it('matches the served model id case-insensitively', async () => {
    const body = await apply(makeDisabledChatRequest('Meta/Muse-Ember-1.1:FREE'));

    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
    expect(body.model).toBe('Meta/Muse-Ember-1.1:FREE');
  });

  it('matches the model a latest alias is pinned to', async () => {
    expectNoChatReasoningDisable(await apply(makeDisabledChatRequest('~meta/ember-latest')));
  });

  it('keeps valid efforts, visibility settings, history, and other fields', async () => {
    const request = makeRequest(model);
    const assistantWithReasoning = {
      role: 'assistant' as const,
      content: 'Hi.',
      reasoning: 'Greet back.',
    };
    request.body.messages = [
      { role: 'user', content: 'hello' },
      assistantWithReasoning,
      { role: 'user', content: 'Continue.' },
    ];
    request.body.reasoning_effort = 'low';
    request.body.reasoning = { effort: 'high', exclude: true, enabled: false };
    request.body.include_reasoning = false;
    request.body.temperature = 0.2;

    const body = await apply(request);

    expect(body.reasoning).toEqual({ effort: 'high', exclude: true });
    expect(body).toMatchObject({
      model,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'Hi.', reasoning: 'Greet back.' },
        { role: 'user', content: 'Continue.' },
      ],
      reasoning_effort: 'high',
      reasoning: { effort: 'high', exclude: true },
      include_reasoning: false,
      temperature: 0.2,
    });
  });

  it('keeps a reasoning object that still hides reasoning', async () => {
    const request = makeRequest(model);
    request.body.reasoning = { enabled: false, exclude: true };

    expect((await apply(request)).reasoning).toEqual({ exclude: true });
  });

  it.each(routes)(
    'drops a disabled Responses effort and keeps the summary on $name',
    async ({ provider, userByok }) => {
      const input = [
        { role: 'user' as const, content: 'hello' },
        {
          type: 'reasoning' as const,
          id: 'rs_1',
          summary: [{ type: 'summary_text' as const, text: 'Greeted.' }],
          encrypted_content: 'FAKE_ENCRYPTED_CONTENT',
        },
        { role: 'user' as const, content: 'Continue.' },
      ];
      const reasoning = { effort: 'none' as const, summary: 'detailed' as const, enabled: false };
      const request: Extract<GatewayRequest, { kind: 'responses' }> = {
        kind: 'responses',
        body: { model, input: structuredClone(input), reasoning, max_output_tokens: 1_000 },
      };

      const body = await apply(request, provider, userByok);

      expect(body.reasoning).toEqual({ summary: 'detailed' });
      expect(body).toMatchObject({ model, input, max_output_tokens: 1_000 });
    }
  );

  it('keeps a valid Responses effort', async () => {
    const request: Extract<GatewayRequest, { kind: 'responses' }> = {
      kind: 'responses',
      body: { model, input: 'hello', reasoning: { effort: 'minimal' } },
    };

    const body = await apply(request);

    expect(body).toMatchObject({ reasoning: { effort: 'minimal', summary: 'auto' } });
  });

  it.each(routes)('drops disabled Messages thinking on $name', async ({ provider, userByok }) => {
    const request = makeMessagesRequest(model);
    request.body.thinking = { type: 'disabled' };
    request.body.temperature = 0.2;

    const body = await apply(request, provider, userByok);

    expect(body).not.toHaveProperty('thinking');
    expect(body).toMatchObject({
      model,
      max_tokens: 2_048,
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0.2,
    });
  });

  it('keeps enabled Messages thinking and its effort', async () => {
    const request = makeMessagesRequest(model);
    request.body.thinking = { type: 'adaptive' };
    request.body.output_config = { effort: 'high' };

    const body = await apply(request);

    expect(body).toMatchObject({
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
    });
  });

  it('removes disabled reasoning before and after a direct provider rewrites the request', async () => {
    const extraReasoning = { enabled: false, exclude: true };
    const provider: Provider = {
      ...makeProvider(null),
      type: 'custom',
      async transformRequest({ request }) {
        if (request.kind !== 'chat_completions') throw new Error('expected Chat Completions');
        expectNoChatReasoningDisable(request.body);
        request.body.model = 'deployment-1';
        request.body.reasoning = extraReasoning;
      },
    };

    const body = await apply(makeDisabledChatRequest(), provider);

    expect(body.model).toBe('deployment-1');
    expect(body.reasoning).toEqual({ exclude: true });
    expect(extraReasoning).toEqual({ enabled: false, exclude: true });
  });

  it.each(routes)(
    'leaves disabled reasoning unchanged for another model on $name',
    async ({ provider, userByok }) => {
      const body = await apply(makeDisabledChatRequest('openai/gpt-5.6-sol'), provider, userByok);

      expect(body).toMatchObject({
        reasoning_effort: 'none',
        reasoning: { effort: 'none', enabled: false },
      });
    }
  );
});

describe('applyProviderSpecificLogic Muse tool_choice', () => {
  const model = 'meta/muse-ember-1.1:free';

  const tools = [
    {
      type: 'function' as const,
      function: {
        name: 'read',
        description: 'Read a file.',
        parameters: {
          type: 'object' as const,
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    },
  ];

  const toolHistory = [
    { role: 'user' as const, content: 'hello' },
    {
      role: 'assistant' as const,
      content: 'Reading.',
      tool_calls: [
        {
          id: 'call-1',
          type: 'function' as const,
          function: { name: 'read', arguments: '{"path":"a.txt"}' },
        },
      ],
    },
    { role: 'tool' as const, tool_call_id: 'call-1', content: 'file contents' },
  ];

  async function apply<Request extends GatewayRequest>(
    request: Request,
    provider: Provider = OPENROUTER,
    requestedModel: string = request.body.model ?? model
  ): Promise<Request['body']> {
    await applyProviderSpecificLogic({
      provider,
      requestedModel,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    return request.body;
  }

  function makeMuseRequest(requestModel = model) {
    const request = makeRequest(requestModel);
    request.body.tools = tools;
    request.body.messages = structuredClone(toolHistory);
    request.body.temperature = 0.2;
    return request;
  }

  async function normalizeLogLines(run: () => Promise<unknown>) {
    const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    try {
      await run();
      return debugSpy.mock.calls.filter(
        ([message]) => message === '[normalizeMuseToolChoice] found an unsupported Muse tool choice'
      );
    } finally {
      debugSpy.mockRestore();
    }
  }

  it('drops a none choice together with the tool definitions and keeps tool history', async () => {
    const request = makeMuseRequest();
    request.body.tool_choice = 'none';
    request.body.reasoning_effort = 'low';

    const body = await apply(request);

    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
    expect(body).toMatchObject({
      model,
      messages: toolHistory,
      temperature: 0.2,
      reasoning_effort: 'low',
    });
  });

  it('drops a none choice when the tools list is empty', async () => {
    const request = makeMuseRequest();
    request.body.tools = [];
    request.body.tool_choice = 'none';

    const body = await apply(request);

    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
    expect(body.messages).toEqual(toolHistory);
  });

  it('drops a none choice when the request has no tools', async () => {
    const request = makeMuseRequest();
    delete request.body.tools;
    request.body.tool_choice = 'none';

    const lines = await normalizeLogLines(async () => {
      const body = await apply(request);

      expect(body).not.toHaveProperty('tool_choice');
      expect(body).not.toHaveProperty('tools');
      expect(body.messages).toEqual(toolHistory);
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({
      toolChoice: 'none',
      normalized: true,
      removedToolCount: 0,
    });
  });

  it('removes tools a provider transform adds after a none choice', async () => {
    const provider: Provider = {
      ...makeProvider(null),
      type: 'custom',
      async transformRequest({ request }) {
        if (request.kind !== 'chat_completions') return;
        request.body.tools = tools;
      },
    };
    const request = makeMuseRequest();
    request.body.tool_choice = 'none';

    const body = await apply(request, provider);

    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
    expect(body.messages).toEqual(toolHistory);
  });

  it('drops a none choice for the model a latest alias is pinned to', async () => {
    const request = makeMuseRequest('~meta/ember-latest');
    request.body.tool_choice = 'none';

    const body = await apply(request);

    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.model).toBe(model);
  });

  it('keeps tools and logs nothing when the request sends no choice or auto', async () => {
    const lines = await normalizeLogLines(async () => {
      for (const toolChoice of [undefined, 'auto' as const]) {
        const request = makeMuseRequest();
        if (toolChoice === undefined) {
          delete request.body.tool_choice;
        } else {
          request.body.tool_choice = toolChoice;
        }

        const body = await apply(request);

        expect(body.tool_choice).toBe(toolChoice);
        expect(body.tools).toEqual(tools);
        expect(body.messages).toEqual(toolHistory);
      }
    });

    expect(lines).toHaveLength(0);
  });

  it.each([
    ['required', 'required' as const],
    ['a named function', { type: 'function' as const, function: { name: 'read' } }],
  ])('leaves %s unchanged', async (_name, toolChoice) => {
    const request = makeMuseRequest();
    request.body.tool_choice = toolChoice;

    const body = await apply(request);

    expect(body.tool_choice).toEqual(toolChoice);
    expect(body.tools).toEqual(tools);
    expect(body.messages).toEqual(toolHistory);
  });

  it('logs a bounded choice label without the client function name', async () => {
    const request = makeMuseRequest();
    request.body.tool_choice = { type: 'function', function: { name: 'internal_secret_tool' } };

    const lines = await normalizeLogLines(() => apply(request));

    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ toolChoice: 'named', normalized: false });
    expect(JSON.stringify(lines[0])).not.toContain('internal_secret_tool');
  });

  it('logs no model or provider id for a private provider route', async () => {
    const privateModel = 'private-a1b2c3d4e5/muse-ember-private';
    const request = makeMuseRequest(privateModel);
    request.body.tool_choice = 'none';

    const lines = await normalizeLogLines(() => apply(request, OPENROUTER, privateModel));

    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ toolChoice: 'none', normalized: true });
    expect(JSON.stringify(lines[0])).not.toContain('private-a1b2c3d4e5');
    expect(JSON.stringify(lines[0])).not.toContain('muse-ember-private');
  });

  it('leaves a none choice unchanged for a model that is not Muse', async () => {
    const request = makeMuseRequest('openai/gpt-5.6-sol');
    request.body.tool_choice = 'none';

    const body = await apply(request, OPENROUTER, 'openai/gpt-5.6-sol');

    expect(body).toMatchObject({ model: 'openai/gpt-5.6-sol', tool_choice: 'none', tools });
    expect(body.messages).toEqual(toolHistory);
  });

  it.each([
    { name: 'Vercel', provider: VERCEL_AI_GATEWAY },
    { name: 'a direct provider', provider: { ...makeProvider(null), type: 'custom' as const } },
  ])('drops a none choice for Muse on $name', async ({ provider }) => {
    const request = makeMuseRequest();
    request.body.tool_choice = 'none';

    const body = await apply(request, provider);

    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
    expect(body.messages).toEqual(toolHistory);
  });

  it('leaves Muse Responses and Messages requests unchanged', async () => {
    const responsesRequest: Extract<GatewayRequest, { kind: 'responses' }> = {
      kind: 'responses',
      body: {
        model,
        input: 'hello',
        tools: [
          {
            type: 'function',
            name: 'read',
            description: 'Read a file.',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
            strict: false,
          },
        ],
        tool_choice: 'none',
      },
    };
    const messagesRequest = makeMessagesRequest(model);
    messagesRequest.body.tool_choice = { type: 'none' };
    messagesRequest.body.tools = [
      {
        name: 'read',
        description: 'Read a file.',
        input_schema: { type: 'object', properties: {} },
      },
    ];

    const responsesBody = await apply(responsesRequest);
    const messagesBody = await apply(messagesRequest);

    expect(responsesBody).toMatchObject({ tool_choice: 'none' });
    expect(messagesBody).toMatchObject({ tool_choice: { type: 'none' } });
    expect(messagesBody).toHaveProperty('tools');
  });
});

describe('withIgnoredProviders', () => {
  it('returns the provider unchanged when nothing is ignored', () => {
    const provider = { order: ['openai'] };

    expect(withIgnoredProviders(provider, [])).toBe(provider);
    expect(withIgnoredProviders(undefined, [])).toBeUndefined();
  });

  it('merges ignored providers without duplicates', () => {
    expect(withIgnoredProviders({ zdr: true, ignore: ['anthropic'] }, ['anthropic'])).toEqual({
      zdr: true,
      ignore: ['anthropic'],
    });
    expect(withIgnoredProviders(undefined, ['anthropic'])).toEqual({ ignore: ['anthropic'] });
  });
});

describe('remainingOnlyProviders', () => {
  it.each([
    ['no only list', undefined, ['amazon-bedrock'], null],
    ['an empty only list', [], ['amazon-bedrock'], null],
    ['an only list of ignored providers', ['amazon-bedrock'], ['amazon-bedrock'], []],
    ['a non-canonical ignored slug', ['Amazon-Bedrock/fp8'], ['amazon-bedrock'], []],
    ['an OpenRouter alias and case spelling', ['together'], ['Togetherai'], []],
    ['an endpoint-scoped ignore', ['openai'], ['openai/turbo'], ['openai']],
    ['another provider', ['amazon-bedrock', 'azure'], ['amazon-bedrock'], ['azure']],
    ['nothing ignored', ['amazon-bedrock'], [], ['amazon-bedrock']],
  ] as const)('with %s', (_name, only, ignored, expected) => {
    expect(remainingOnlyProviders(only, ignored)).toEqual(expected);
  });
});

describe('applyProviderSpecificLogic tracking session ids', () => {
  const userId = 'user-1';
  const model = 'vendor/model';

  async function applyWithTrackingIds(
    sessionId: string | null,
    taskId: string | null
  ): Promise<Extract<GatewayRequest, { kind: 'chat_completions' }>> {
    const request = makeRequest(model);
    await applyProviderSpecificLogic({
      provider: makeProvider(null),
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId,
      organizationId: null,
      sessionId,
      taskId,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    return request;
  }

  it('uses sessionId ahead of taskId for prompt_cache_key', async () => {
    const request = await applyWithTrackingIds('session-1', 'task-1');

    expect(request.body.prompt_cache_key).toBe(
      generateProviderSpecificSessionHash(userId, 'session-1', makeProvider(null))
    );
  });

  it('falls back to taskId when sessionId is absent', async () => {
    const request = await applyWithTrackingIds(null, 'task-1');

    expect(request.body.prompt_cache_key).toBe(
      generateProviderSpecificSessionHash(userId, 'task-1', makeProvider(null))
    );
  });

  it('sets the Vercel messages session_id from sessionId ahead of taskId', async () => {
    const request: Extract<GatewayRequest, { kind: 'messages' }> = {
      kind: 'messages',
      body: { model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 100 },
    };
    const provider = createUserVercelAiGatewayProvider('user-key');

    await applyProviderSpecificLogic({
      provider,
      requestedModel: model,
      requestToMutate: request,
      extraHeaders: {},
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId,
      organizationId: null,
      sessionId: 'session-1',
      taskId: 'task-1',
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    expect(request.body.session_id).toBe(
      generateProviderSpecificSessionHash(userId, 'session-1', provider)
    );
  });
});

describe('applyProviderSpecificLogic cold-default fail-closed', () => {
  it('throws GatewayRoutingConfigUnavailableError for Kilo-paid gateway requests when preferredProviderOrderConfig failed cold, while allowing user BYOK', async () => {
    jest.resetModules();
    // Module boundary test: isolate a fresh cold-default createCachedFetch instance.
    const { createCachedFetch } = await import('@kilocode/web-shared/lib/cached-fetch');
    const coldPreferredOrder = createCachedFetch(
      async () => {
        throw new Error('STS unavailable');
      },
      60_000,
      EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG,
      { name: 'preferredProviderOrderConfig' }
    );
    jest.doMock(
      '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config',
      () => ({ getPreferredProviderOrderConfig: coldPreferredOrder })
    );
    jest.doMock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
      getByokOnlyProvidersConfig: jest.fn(async () => ({ rules: [] })),
    }));
    const { applyProviderSpecificLogic: applyIsolated } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic');
    const { GatewayRoutingConfigUnavailableError } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/routing-config');

    const makeInput = (userByok: BYOKResult[] | null) => ({
      provider: OPENROUTER,
      requestedModel: 'anthropic/claude-opus-5.5',
      requestToMutate: {
        kind: 'chat_completions' as const,
        body: {
          model: 'anthropic/claude-opus-5.5',
          messages: [{ role: 'user', content: 'hi' }],
        },
      } as GatewayRequest,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    await expect(applyIsolated(makeInput(null))).rejects.toBeInstanceOf(
      GatewayRoutingConfigUnavailableError
    );
    await expect(
      applyIsolated(makeInput([{ decryptedAPIKey: 'sk-byok', providerId: 'anthropic' }]))
    ).resolves.toBeUndefined();
  });

  it('throws GatewayRoutingConfigUnavailableError for Kilo-paid gateway requests when byokOnlyProvidersConfig failed cold, while allowing user BYOK', async () => {
    jest.resetModules();
    // Module boundary test: isolate a fresh cold-default createCachedFetch instance.
    const { createCachedFetch } = await import('@kilocode/web-shared/lib/cached-fetch');
    const coldByokOnly = createCachedFetch(
      async () => {
        throw new Error('STS unavailable');
      },
      60_000,
      { rules: [] },
      { name: 'byokOnlyProvidersConfig' }
    );
    jest.doMock(
      '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config',
      () => ({
        getPreferredProviderOrderConfig: jest.fn(async () => EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG),
      })
    );
    jest.doMock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
      getByokOnlyProvidersConfig: coldByokOnly,
    }));
    const { applyProviderSpecificLogic: applyIsolated } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic');
    const { GatewayRoutingConfigUnavailableError } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/routing-config');

    const makeInput = (userByok: BYOKResult[] | null) => ({
      provider: OPENROUTER,
      requestedModel: 'anthropic/claude-opus-5.5',
      requestToMutate: {
        kind: 'chat_completions' as const,
        body: {
          model: 'anthropic/claude-opus-5.5',
          messages: [{ role: 'user', content: 'hi' }],
        },
      } as GatewayRequest,
      extraHeaders: {},
      userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });

    await expect(applyIsolated(makeInput(null))).rejects.toBeInstanceOf(
      GatewayRoutingConfigUnavailableError
    );
    await expect(
      applyIsolated(makeInput([{ decryptedAPIKey: 'sk-byok', providerId: 'anthropic' }]))
    ).resolves.toBeUndefined();
  });

  test('forwards hashed x-session-affinity header to Vercel when sessionId is set', async () => {
    jest.mocked(applyVercelSettings).mockImplementationOnce(async (_model, req) => {
      if (req.kind !== 'generate_content' && req.kind !== 'messages') {
        req.body.providerOptions = {
          gateway: { sessionId: req.body.prompt_cache_key ?? undefined, sessionAffinity: true },
        };
      }
    });
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'google/gemini-4-neon',
        messages: [{ role: 'user', content: 'hi' }],
      },
    };
    const extraHeaders: Record<string, string> = {};
    await applyProviderSpecificLogic({
      provider: VERCEL_AI_GATEWAY,
      requestedModel: 'google/gemini-4-neon',
      requestToMutate: request,
      extraHeaders,
      userByok: null,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: 'user-1',
      organizationId: null,
      sessionId: 'claude-code-session-123',
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
    const gatewaySessionId = request.body.providerOptions?.gateway?.sessionId;
    expect(typeof gatewaySessionId).toBe('string');
    expect(gatewaySessionId).not.toBe('claude-code-session-123');
    expect(extraHeaders['x-session-affinity']).toBe(gatewaySessionId);
  });
});
