// @jest-needs-db
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import { getProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import { onlyRoute } from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import { applyProviderSpecificLogic } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { createAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import { resetCustomLlmCacheForTest } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { User } from '@kilocode/db/schema';
import type { ModelPricing } from '@kilocode/db/schema-types';
import { useFakeByokKms } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  publicCustomLlmDefinition,
  testCustomLlmCredentialsEnvelope,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000002';
const user = { id: 'user-id' } as User;
const pricing: ModelPricing = [
  {
    start_context_length: 0,
    input: 1,
    output: 2,
  },
];
const encryptedApiKey = testCustomLlmCredentialsEnvelope({
  type: 'api_key',
  api_key: 'sk-upstream',
});

function providerInput(
  requestedModel: string,
  caller: User | ReturnType<typeof createAnonymousContext>,
  organizationId: string | undefined
) {
  return {
    requestedModel,
    request: {
      kind: 'chat_completions',
      body: { model: requestedModel, messages: [] },
    } satisfies GatewayRequest,
    user: caller,
    organizationId,
  };
}

useFakeByokKms();

describe('getProvider with public custom LLMs', () => {
  beforeAll(async () => {
    await insertCustomLlmForTest(
      'acme/public-model-free',
      publicCustomLlmDefinition(['acme'], { api_kinds: ['chat_completions', 'generate_content'] }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/public-web-model-free',
      publicCustomLlmDefinition(['acme'], {
        extra_body: { plugins: [{ id: 'web', max_results: 3 }] },
      }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/multi-api-model',
      publicCustomLlmDefinition(['acme'], { api_kinds: ['chat_completions', 'responses'] }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/private-model-free',
      customLlmDefinition({ organization_ids: [ORG_ID] }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/authenticated-public-model-free',
      publicCustomLlmDefinition(['acme'], {
        public: {
          inference_providers: ['acme'],
          description: 'A public custom LLM',
          require_authentication: true,
        },
      }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/unpriced-public-model',
      publicCustomLlmDefinition(['acme']),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/unpriced-private-model',
      customLlmDefinition({ organization_ids: [ORG_ID] }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/priced-public-model',
      publicCustomLlmDefinition(['acme'], {
        pricing,
        api_kinds: ['chat_completions', 'generate_content'],
      }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/priced-private-model',
      customLlmDefinition({ organization_ids: [ORG_ID], pricing }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/country-denied-public-model-free',
      publicCustomLlmDefinition(['acme'], { country_deny_list: ['CU', 'KP'] }),
      encryptedApiKey
    );
    await insertCustomLlmForTest(
      'acme/country-denied-private-model',
      customLlmDefinition({ organization_ids: [ORG_ID], country_deny_list: ['CU'] }),
      encryptedApiKey
    );
  });

  afterAll(async () => {
    await deleteCustomLlmForTest('acme/public-model-free');
    await deleteCustomLlmForTest('acme/public-web-model-free');
    await deleteCustomLlmForTest('acme/private-model-free');
    await deleteCustomLlmForTest('acme/multi-api-model');
    await deleteCustomLlmForTest('acme/authenticated-public-model-free');
    await deleteCustomLlmForTest('acme/unpriced-public-model');
    await deleteCustomLlmForTest('acme/unpriced-private-model');
    await deleteCustomLlmForTest('acme/priced-public-model');
    await deleteCustomLlmForTest('acme/priced-private-model');
    await deleteCustomLlmForTest('acme/country-denied-public-model-free');
    await deleteCustomLlmForTest('acme/country-denied-private-model');
  });

  test.each([
    ['acme/country-denied-public-model-free', createAnonymousContext('127.0.0.1'), undefined],
    ['acme/country-denied-private-model', user, ORG_ID],
  ])('refuses %s for a caller from a denied country', async (model, caller, organizationId) => {
    await expect(
      getProvider(
        getProviderInput({ ...providerInput(model, caller, organizationId), countryCode: 'CU' })
      )
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  test.each([
    ['acme/country-denied-public-model-free', createAnonymousContext('127.0.0.1'), undefined],
    ['acme/country-denied-private-model', user, ORG_ID],
  ])('refuses %s when the country is unknown', async (model, caller, organizationId) => {
    await expect(
      getProvider(
        getProviderInput({ ...providerInput(model, caller, organizationId), countryCode: null })
      )
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  test('serves a country-restricted custom LLM to another country', async () => {
    const countryCode = 'US';
    for (const [model, caller, organizationId, providerId] of [
      [
        'acme/country-denied-public-model-free',
        createAnonymousContext('127.0.0.1'),
        undefined,
        'custom-public',
      ],
      ['acme/country-denied-private-model', user, ORG_ID, 'custom'],
    ] as const) {
      expect(
        await onlyRoute(
          await getProvider(
            getProviderInput({ ...providerInput(model, caller, organizationId), countryCode })
          )
        )
      ).toMatchObject({ provider: { type: providerId } });
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetCustomLlmCacheForTest();
  });

  test('routes a public custom LLM for an anonymous caller through policy checks', async () => {
    const result = await getProvider(
      getProviderInput(
        providerInput('acme/public-model-free', createAnonymousContext('127.0.0.1'), undefined)
      )
    );

    expect(await onlyRoute(result)).toMatchObject({
      provider: {
        type: 'custom-public',
        apiUrl: 'https://upstream.example.com/v1',
        apiKey: 'sk-upstream',
      },
      bypassAccessCheck: false,
    });
  });

  test('serves the APIs a custom LLM lists, or the one its AI SDK provider implies', async () => {
    const multi = await getProvider(
      getProviderInput(providerInput('acme/multi-api-model', user, undefined))
    );
    const single = await getProvider(
      getProviderInput(providerInput('acme/unpriced-public-model', user, undefined))
    );

    expect(await onlyRoute(multi)).toMatchObject({
      provider: { supportedChatApis: ['chat_completions', 'responses'] },
    });
    expect(await onlyRoute(single)).toMatchObject({
      provider: { supportedChatApis: ['chat_completions'] },
    });
  });

  test('keeps a private custom LLM to its grantees, exempt from policy checks', async () => {
    expect(
      await onlyRoute(
        await getProvider(getProviderInput(providerInput('acme/private-model-free', user, ORG_ID)))
      )
    ).toMatchObject({
      provider: { type: 'custom' },
      bypassAccessCheck: true,
    });
    await expect(
      getProvider(getProviderInput(providerInput('acme/private-model-free', user, OTHER_ORG_ID)))
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  test.each([
    [
      'public',
      'an anonymous caller',
      'acme/public-model-free',
      createAnonymousContext('127.0.0.1'),
      undefined,
    ],
    ['public', 'a signed-in user', 'acme/public-model-free', user, undefined],
    ['private', 'a grantee', 'acme/private-model-free', user, ORG_ID],
  ])(
    'serves a %s custom LLM with a free id for free to %s',
    async (_visibility, _caller, model, caller, organizationId) => {
      expect(
        await onlyRoute(
          await getProvider(getProviderInput(providerInput(model, caller, organizationId)))
        )
      ).toMatchObject({ isFree: true });
    }
  );

  test.each([
    ['public', 'a signed-in user', 'acme/unpriced-public-model', undefined],
    ['private', 'a grantee', 'acme/unpriced-private-model', ORG_ID],
  ])(
    'does not serve an unpriced %s custom LLM without a free id for free to %s',
    async (_visibility, _caller, model, organizationId) => {
      expect(
        await onlyRoute(
          await getProvider(getProviderInput(providerInput(model, user, organizationId)))
        )
      ).toMatchObject({
        isFree: false,
      });
    }
  );

  test('serves a free public custom LLM that requires authentication only to signed-in callers', async () => {
    expect(
      await onlyRoute(
        await getProvider(
          getProviderInput(providerInput('acme/authenticated-public-model-free', user, undefined))
        )
      )
    ).toMatchObject({ provider: { type: 'custom-public' }, isFree: true });
    await expect(
      getProvider(
        getProviderInput(
          providerInput(
            'acme/authenticated-public-model-free',
            createAnonymousContext('127.0.0.1'),
            undefined
          )
        )
      )
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  test('refuses an unpriced public custom LLM without a free id to an anonymous caller', async () => {
    await expect(
      getProvider(
        getProviderInput(
          providerInput(
            'acme/unpriced-public-model',
            createAnonymousContext('127.0.0.1'),
            undefined
          )
        )
      )
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  test('charges for a private custom LLM with pricing, still exempt from policy checks', async () => {
    expect(
      await onlyRoute(
        await getProvider(
          getProviderInput(providerInput('acme/priced-private-model', user, ORG_ID))
        )
      )
    ).toMatchObject({
      provider: { type: 'custom' },
      isFree: false,
      bypassAccessCheck: true,
    });
  });

  test('charges a signed-in user for a public custom LLM with pricing', async () => {
    expect(
      await onlyRoute(
        await getProvider(
          getProviderInput(providerInput('acme/priced-public-model', user, undefined))
        )
      )
    ).toMatchObject({
      provider: { type: 'custom-public' },
      isFree: false,
      bypassAccessCheck: false,
    });
  });

  test('refuses a public custom LLM with pricing to an anonymous caller', async () => {
    await expect(
      getProvider(
        getProviderInput(
          providerInput('acme/priced-public-model', createAnonymousContext('127.0.0.1'), undefined)
        )
      )
    ).resolves.toEqual({ kind: 'custom-llm-unavailable' });
  });

  async function transform(
    request: Extract<GatewayRequest, { kind: 'chat_completions' | 'generate_content' }>,
    caller: User | ReturnType<typeof createAnonymousContext>,
    organizationId: string | undefined
  ) {
    const requestedModel = request.body.model;
    const result = await onlyRoute(
      await getProvider(getProviderInput({ requestedModel, user: caller, organizationId, request }))
    );
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await applyProviderSpecificLogic({
      provider: result.provider,
      requestedModel,
      requestToMutate: request,
      extraHeaders: {},
      userByok: result.userByok,
      originalHeaders: EmptyFraudDetectionHeaders,
      userId: caller.id,
      organizationId: organizationId ?? null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      dataRegion: null,
    });
  }

  async function upstreamBody(
    requestedModel: string,
    caller: User | ReturnType<typeof createAnonymousContext>,
    organizationId: string | undefined
  ) {
    const request: GatewayRequest = providerInput(requestedModel, caller, organizationId).request;
    // Server tool types are not part of the declared request types.
    Object.assign(request.body, {
      web_search_options: {},
      plugins: [{ id: 'web' }],
      tools: [
        { type: 'openrouter:web_search' },
        { type: 'function', function: { name: 'read_file', parameters: {} } },
      ],
    });
    await transform(request, caller, organizationId);
    return request.body;
  }

  test.each([
    ['acme/public-model-free', createAnonymousContext('127.0.0.1'), undefined],
    ['acme/private-model-free', user, ORG_ID],
  ])(
    'strips paid features but keeps client functions on %s',
    async (model, caller, organizationId) => {
      const body = await upstreamBody(model, caller, organizationId);

      expect(body).not.toHaveProperty('web_search_options');
      expect(body).not.toHaveProperty('plugins');
      expect(body.tools).toEqual([
        { type: 'function', function: { name: 'read_file', parameters: {} } },
      ]);
    }
  );

  test.each([
    ['acme/priced-public-model', user, undefined],
    ['acme/unpriced-public-model', user, undefined],
    ['acme/unpriced-private-model', user, ORG_ID],
  ])('keeps paid features on non-free %s by default', async (model, caller, organizationId) => {
    const body = await upstreamBody(model, caller, organizationId);

    expect(body).toHaveProperty('web_search_options', {});
    expect(body.plugins).toEqual([{ id: 'web' }]);
    expect(body.tools).toEqual([
      { type: 'openrouter:web_search' },
      { type: 'function', function: { name: 'read_file', parameters: {} } },
    ]);
  });

  test.each([
    { model: 'acme/public-model-free', keepSearch: false },
    { model: 'acme/priced-public-model', keepSearch: true },
  ])(
    'filters Gemini built-ins only on free models and keeps client declarations on $model',
    async ({ model, keepSearch }) => {
      const clientTool = { functionDeclarations: [{ name: 'lookup' }] };
      const tools = [{ googleSearch: {} }, clientTool];
      const request: GatewayRequest = {
        kind: 'generate_content',
        body: { model, contents: [], tools: structuredClone(tools) },
      };

      await transform(request, user, undefined);

      expect(request.body.tools).toEqual(keepSearch ? tools : [clientTool]);
    }
  );

  test('applies admin-defined plugins after filtering a free public model', async () => {
    const body = await upstreamBody(
      'acme/public-web-model-free',
      createAnonymousContext('127.0.0.1'),
      undefined
    );

    expect(body).not.toHaveProperty('web_search_options');
    expect(body.plugins).toEqual([{ id: 'web', max_results: 3 }]);
    expect(body.tools).toHaveLength(1);
  });
});
