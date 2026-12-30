// @jest-needs-db
import { beforeEach, describe, expect, test } from '@jest/globals';
import type {
  GatewayModelMap,
  GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getVercelModelsMetadataFromDatabase: jest.fn(),
  getVercelLanguageModelIdsFromDatabase: jest.fn(),
  getVercelLanguageModelIds: jest.fn((models: Record<string, { id: string; type?: string }>) =>
    Object.values(models)
      .filter(model => model.type === 'language')
      .map(model => model.id)
  ),
  extractVercelInferenceProviderIdsFromModel: jest.fn(
    (model: { endpoints: Array<{ provider_name?: string }> }) => [
      ...new Set(
        model.endpoints
          .map(endpoint => endpoint.provider_name)
          .filter((providerName): providerName is string => providerName !== undefined)
      ),
    ]
  ),
  isValidOpenRouterModelId: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(async (modelId: string) => modelId),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  mapModelIdToVercel: jest.fn(),
  getVercelModelIdOverrides: jest.fn(async () => new Map()),
  mapResolvedModelIdToVercel: jest.fn(
    (modelId: string, overrides: ReadonlyMap<string, string>) => overrides.get(modelId) ?? modelId
  ),
  resolveVercelModelId: jest.fn(),
}));

import {
  extractVercelInferenceProviderIdsFromModel,
  getVercelLanguageModelIds,
  getVercelLanguageModelIdsFromDatabase,
  getVercelModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getVercelModelIdOverrides,
  mapModelIdToVercel,
  mapResolvedModelIdToVercel,
  resolveVercelModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { GEMMA_4_26B_A4B_IT_FREE_ID } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getModelInferenceUserByokProviders,
  getModelUserByokProviders,
  hasInferenceProviderUserByokForModel,
  isInferenceProviderUserByok,
  type DirectByokCatalogServingKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { normalizeAllowedVercelProviders } from '@kilocode/web-shared/lib/ai-gateway/byok/availability';

const mockedGetVercelModelsMetadata = jest.mocked(getVercelModelsMetadataFromDatabase);
const mockedMapModelIdToVercel = jest.mocked(mapModelIdToVercel);

const servedOverChatCompletions = new Map([
  ['moonshotai/kimi-k2.6', [{ chatApis: ['chat_completions'], clientApi: 'chat_completions' }]],
] satisfies Array<[string, DirectByokCatalogServingKey[]]>);

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
  };
}

function storedModel(id: string, providerNames: string[]): GatewayModelWithEndpoints {
  return {
    id,
    name: id,
    type: 'language',
    endpoints: providerNames.map(provider_name => ({ provider_name })),
  };
}

const metadata: GatewayModelMap = {
  'anthropic/claude-fixture': storedModel('anthropic/claude-fixture', ['anthropic', 'bedrock']),
  'openai/gpt-fixture': storedModel('openai/gpt-fixture', ['openai']),
  'mistral/mistral-fixture': storedModel('mistral/mistral-fixture', ['mistral']),
  [GEMMA_4_26B_A4B_IT_FREE_ID]: storedModel(GEMMA_4_26B_A4B_IT_FREE_ID, ['anthropic']),
};

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getVercelLanguageModelIds).mockImplementation(models =>
    Object.values(models)
      .filter(model => model.type === 'language')
      .map(model => model.id)
  );
  jest
    .mocked(extractVercelInferenceProviderIdsFromModel)
    .mockImplementation(model => [
      ...new Set(
        model.endpoints
          .map(endpoint => endpoint.provider_name)
          .filter((providerName): providerName is string => providerName !== undefined)
      ),
    ]);
  mockedMapModelIdToVercel.mockImplementation(async modelId => modelId);
  jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
  jest
    .mocked(mapResolvedModelIdToVercel)
    .mockImplementation((modelId, overrides) => overrides.get(modelId) ?? modelId);
  jest.mocked(resolveVercelModelId).mockImplementation(async (modelId, overrides) => {
    const resolvedOverrides = await (overrides ?? new Map<string, string>());
    return {
      vercelModelId: resolvedOverrides.get(modelId) ?? modelId,
      overrides: resolvedOverrides,
    };
  });
  jest.mocked(resolveOpenRouterModelAlias).mockImplementation(async modelId => modelId);
  // Gateway keys are covered in model-providers.test.ts; keep them out of these cases.
  jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set());
  jest.mocked(isValidOpenRouterModelId).mockResolvedValue(false);
});

describe('addUserByokAvailability', () => {
  test('reads the Vercel metadata once and derives every model from it', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    const models = [
      makeModel('anthropic/claude-fixture'),
      makeModel('openai/gpt-fixture'),
      makeModel('mistral/mistral-fixture'),
      makeModel('absent/model'),
    ];

    const result = await addUserByokAvailability(models, ['anthropic', 'mistral']);

    expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(1);
    expect(result.map(model => [model.id, model.hasUserByokAvailable])).toEqual([
      ['anthropic/claude-fixture', true],
      ['openai/gpt-fixture', false],
      ['mistral/mistral-fixture', true],
      ['absent/model', false],
    ]);
    expect(result.map(model => model.name)).toEqual(models.map(model => model.name));
    expect(models[0]).not.toHaveProperty('hasUserByokAvailable');
  });

  test('ignores provider keys outside the organization provider allow-list', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    const models = [makeModel('anthropic/claude-fixture')];

    const [denied] = await addUserByokAvailability(
      models,
      ['bedrock'],
      () => new Set(['anthropic'])
    );
    const [allowed] = await addUserByokAvailability(
      models,
      ['bedrock'],
      () => new Set(['amazon-bedrock'])
    );

    expect(denied?.hasUserByokAvailable).toBe(false);
    expect(allowed?.hasUserByokAvailable).toBe(true);
  });

  test('only clears the free flag for models served by an enabled BYOK key', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    const models = [
      { ...makeModel('anthropic/claude-fixture'), isFree: true },
      { ...makeModel('openai/gpt-fixture'), isFree: true },
      { ...makeModel('mistral/mistral-fixture'), isFree: false },
    ];

    const result = await addUserByokAvailability(models, ['anthropic', 'mistral']);

    expect(result.map(model => [model.hasUserByokAvailable, model.isFree])).toEqual([
      [true, false],
      [false, true],
      [true, false],
    ]);
    expect(models[0].isFree).toBe(true);
    expect(result[0].pricing).toEqual(models[0].pricing);
  });

  test('preserves free models when no BYOK keys are enabled', async () => {
    const model = { ...makeModel('anthropic/claude-fixture'), isFree: true };

    await expect(addUserByokAvailability([model], [])).resolves.toEqual([
      { ...model, hasUserByokAvailable: false },
    ]);
  });

  test('reports no availability when the Vercel metadata is empty', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue({});
    const models = [makeModel('anthropic/claude-fixture'), makeModel('openai/gpt-fixture')];

    const result = await addUserByokAvailability(models, ['anthropic', 'openai']);

    expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(1);
    expect(result.map(model => model.hasUserByokAvailable)).toEqual([false, false]);
  });

  test.each(['vercel-ai-gateway', 'openrouter', 'anthropic'] as const)(
    'does not mark an id a custom LLM owns for a %s key, since routing serves the custom LLM',
    async providerId => {
      mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
      jest
        .mocked(getVercelLanguageModelIdsFromDatabase)
        .mockResolvedValue(new Set(['anthropic/claude-fixture']));
      jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
      const models = [makeModel('anthropic/claude-fixture')];
      const [beforeCustomLlm] = await addUserByokAvailability(models, [providerId]);
      expect(beforeCustomLlm?.hasUserByokAvailable).toBe(true);

      await insertCustomLlmForTest(
        'anthropic/claude-fixture',
        publicCustomLlmDefinition(['custom-provider'])
      );
      try {
        const [owned] = await addUserByokAvailability(models, [providerId]);
        expect(owned?.hasUserByokAvailable).toBe(false);
      } finally {
        await deleteCustomLlmForTest('anthropic/claude-fixture');
      }
    }
  );

  test('logs one aggregated record per pass instead of one per model', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await addUserByokAvailability(
        [
          makeModel('anthropic/claude-fixture'),
          makeModel('openai/gpt-fixture'),
          makeModel('absent/model'),
          makeModel('absent/second-model'),
        ],
        ['anthropic']
      );

      expect(debug).toHaveBeenCalledTimes(1);
      expect(debug.mock.calls[0]?.[0]).toContain('2 of 4 models');
    } finally {
      debug.mockRestore();
    }
  });

  test('marks catalog models served by a catalog-mode direct BYOK key', async () => {
    const models = [makeModel('moonshotai/kimi-k2.6'), makeModel('openai/gpt-fixture')].map(
      model => ({ ...model, hasUserByokAvailable: false })
    );

    const result = addDirectByokCatalogAvailability(models, servedOverChatCompletions);

    expect(result.map(model => [model.id, model.hasUserByokAvailable])).toEqual([
      ['moonshotai/kimi-k2.6', true],
      ['openai/gpt-fixture', false],
    ]);
  });

  describe('the client API a model only catalog-mode keys serve advertises', () => {
    const reasoningOptions = [
      { type: 'effort' as const, values: ['low' as const, 'high' as const] },
    ];
    const gpt: OpenRouterCatalogModel = {
      ...makeModel('openai/gpt-fixture'),
      hasUserByokAvailable: false,
      opencode: { ai_sdk_provider: 'openai', reasoning_options: reasoningOptions },
    };
    const chatCompletionsKey: DirectByokCatalogServingKey = {
      chatApis: ['chat_completions'],
      clientApi: 'chat_completions',
    };
    const messagesKey: DirectByokCatalogServingKey = {
      chatApis: ['messages'],
      clientApi: 'messages',
    };
    const responsesKey: DirectByokCatalogServingKey = {
      chatApis: ['chat_completions', 'responses'],
      clientApi: 'chat_completions',
    };

    test.each([
      {
        name: 'the catalog API when a key serves it',
        keys: [chatCompletionsKey, responsesKey],
        expected: 'openai',
      },
      {
        name: "the first key's client API when none serves the catalog API",
        keys: [messagesKey, chatCompletionsKey],
        expected: 'anthropic',
      },
      {
        name: 'Chat Completions for a Chat Completions-only key',
        keys: [chatCompletionsKey],
        expected: undefined,
      },
    ] satisfies Array<{
      name: string;
      keys: DirectByokCatalogServingKey[];
      expected: 'openai' | 'anthropic' | undefined;
    }>)('is $name', ({ keys, expected }) => {
      const [result] = addDirectByokCatalogAvailability([gpt], new Map([[gpt.id, keys]]));

      expect(result.hasUserByokAvailable).toBe(true);
      expect(result.opencode?.ai_sdk_provider).toBe(expected);
      expect(result.opencode?.reasoning_options).toEqual(reasoningOptions);
    });

    test('keeps the catalog API when another BYOK key serves the model', () => {
      const servedElsewhere = { ...gpt, hasUserByokAvailable: true };

      const [result] = addDirectByokCatalogAvailability(
        [servedElsewhere],
        new Map([[gpt.id, [chatCompletionsKey]]])
      );

      expect(result.opencode).toEqual(gpt.opencode);
    });
  });

  test('does not mark direct BYOK catalog models as free', () => {
    const models = [
      { ...makeModel('moonshotai/kimi-k2.6'), isFree: true },
      { ...makeModel('openai/gpt-fixture'), isFree: true },
    ];

    const result = addDirectByokCatalogAvailability(models, servedOverChatCompletions);

    expect(result[0]).toEqual({ ...models[0], hasUserByokAvailable: true, isFree: false });
    expect(result[1]).toBe(models[1]);
    expect(models[0].isFree).toBe(true);
  });

  describe('Vercel AI Gateway routing metadata preloading', () => {
    const gatewayMetadata: GatewayModelMap = {
      'anthropic/claude-fixture': storedModel('anthropic/claude-fixture', ['anthropic']),
      'openai/gpt-fixture': storedModel('openai/gpt-fixture', ['openai']),
      'empty/model': storedModel('empty/model', []),
      'vertex/model': storedModel('vertex/model', ['vertexAnthropic']),
    };

    test('reads one routing metadata snapshot per catalog pass', async () => {
      mockedGetVercelModelsMetadata.mockResolvedValue(gatewayMetadata);
      const models = [
        makeModel('anthropic/claude-fixture'),
        makeModel('openai/gpt-fixture'),
        makeModel('vertex/model'),
      ];

      const result = await addUserByokAvailability(
        models,
        ['anthropic', 'vercel-ai-gateway'],
        () => new Set(['anthropic'])
      );

      expect(result.map(model => model.hasUserByokAvailable)).toEqual([true, false, false]);
      expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
      expect(getVercelModelIdOverrides).toHaveBeenCalledTimes(1);
      expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(1);
    });

    test('does not load Vercel routing metadata for an OpenRouter-only pass', async () => {
      jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
      const models = [makeModel('anthropic/claude-fixture'), makeModel('openai/gpt-fixture')];

      const result = await addUserByokAvailability(models, ['openrouter']);

      expect(result.map(model => model.hasUserByokAvailable)).toEqual([true, true]);
      expect(mockedGetVercelModelsMetadata).not.toHaveBeenCalled();
      expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
      expect(getVercelModelIdOverrides).not.toHaveBeenCalled();
    });

    test('derives language model ids from one metadata snapshot for an unrestricted Vercel AI Gateway pass', async () => {
      mockedGetVercelModelsMetadata.mockResolvedValue(gatewayMetadata);
      const models = [makeModel('anthropic/claude-fixture'), makeModel('openai/gpt-fixture')];

      const result = await addUserByokAvailability(models, ['vercel-ai-gateway']);

      expect(result.map(model => model.hasUserByokAvailable)).toEqual([true, true]);
      expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(1);
      expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
      expect(getVercelModelIdOverrides).toHaveBeenCalledTimes(1);
    });

    test('rejects a model absent from the Vercel metadata snapshot', async () => {
      mockedGetVercelModelsMetadata.mockResolvedValue(gatewayMetadata);

      const [result] = await addUserByokAvailability(
        [makeModel('missing/model')],
        ['vercel-ai-gateway'],
        () => new Set(['groq'])
      );

      expect(result.hasUserByokAvailable).toBe(false);
    });

    test.each([
      ['empty endpoints', new Set(['groq'])],
      ['a virtual-only allow-list', new Set(['virtual'])],
    ] satisfies Array<[string, Set<string>]>)(
      'rejects a listed model with %s',
      async (_name, allowed) => {
        mockedGetVercelModelsMetadata.mockResolvedValue(gatewayMetadata);

        const [result] = await addUserByokAvailability(
          [makeModel('empty/model')],
          ['vercel-ai-gateway'],
          () => allowed
        );

        expect(result.hasUserByokAvailable).toBe(false);
      }
    );

    test('normalizes vertexAnthropic endpoints to vertex for the allow-list', async () => {
      mockedGetVercelModelsMetadata.mockResolvedValue(gatewayMetadata);

      const [allowed] = await addUserByokAvailability(
        [makeModel('vertex/model')],
        ['vercel-ai-gateway'],
        () => new Set(['google-vertex'])
      );
      const [denied] = await addUserByokAvailability(
        [makeModel('vertex/model')],
        ['vercel-ai-gateway'],
        () => new Set(['groq'])
      );

      expect(allowed.hasUserByokAvailable).toBe(true);
      expect(denied.hasUserByokAvailable).toBe(false);
    });

    test('resolves ~ aliases and admin overrides once per pass', async () => {
      const overrideMetadata: GatewayModelMap = {
        ...gatewayMetadata,
        'override/model': storedModel('override/model', ['anthropic']),
      };
      const overrides = new Map([['anthropic/claude-fixture', 'override/model']]);
      mockedGetVercelModelsMetadata.mockResolvedValue(overrideMetadata);
      jest.mocked(getVercelModelIdOverrides).mockResolvedValue(overrides);
      jest.mocked(resolveVercelModelId).mockImplementationOnce(async (_modelId, preloaded) => {
        expect(await preloaded).toBe(overrides);
        return { vercelModelId: 'override/model', overrides };
      });

      const [result] = await addUserByokAvailability(
        [makeModel('~latest')],
        ['vercel-ai-gateway'],
        () => new Set(['anthropic'])
      );

      expect(result.hasUserByokAvailable).toBe(true);
      expect(resolveVercelModelId).toHaveBeenCalledTimes(1);
      expect(resolveVercelModelId).toHaveBeenCalledWith('~latest', expect.anything());
      expect(getVercelModelIdOverrides).toHaveBeenCalledTimes(1);
    });
  });
});

describe('normalizeAllowedVercelProviders', () => {
  test('drops the virtual provider and maps provider slugs to Vercel ids', () => {
    const normalized = normalizeAllowedVercelProviders(
      new Set(['virtual', 'amazon-bedrock', 'google-vertex', 'z-ai', 'mistral'])
    );

    expect([...normalized].sort()).toEqual(['bedrock', 'mistral', 'vertex', 'zai']);
  });
});

describe('hasInferenceProviderUserByokForModel', () => {
  test('does not count a provider key sent through Vercel, which the allow-list can name', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);

    await expect(
      hasInferenceProviderUserByokForModel('anthropic/claude-fixture', ['bedrock'])
    ).resolves.toBe(false);
    await expect(
      hasInferenceProviderUserByokForModel('mistral/mistral-fixture', ['mistral'])
    ).resolves.toBe(false);
  });

  test('does not count gateway keys', async () => {
    await expect(
      hasInferenceProviderUserByokForModel('anthropic/claude-fixture', [
        'openrouter',
        'vercel-ai-gateway',
      ])
    ).resolves.toBe(false);
    expect(mockedGetVercelModelsMetadata).not.toHaveBeenCalled();
  });

  test('keeps the auto small free model on Kilo accounts', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);

    await expect(
      hasInferenceProviderUserByokForModel(GEMMA_4_26B_A4B_IT_FREE_ID, ['anthropic'])
    ).resolves.toBe(false);
    expect(mockedGetVercelModelsMetadata).not.toHaveBeenCalled();
  });

  test('does not count keys for an id a custom LLM owns, which routing serves first', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    await insertCustomLlmForTest(
      'anthropic/claude-fixture',
      publicCustomLlmDefinition(['custom-provider'])
    );
    try {
      await expect(
        hasInferenceProviderUserByokForModel('anthropic/claude-fixture', ['anthropic'])
      ).resolves.toBe(false);
    } finally {
      await deleteCustomLlmForTest('anthropic/claude-fixture');
    }
  });
});

describe('isInferenceProviderUserByok', () => {
  test.each([
    [
      'a provider key sent through Vercel',
      [{ decryptedAPIKey: 'key', providerId: 'anthropic' }],
      true,
    ],
    ['a direct BYOK key', [{ decryptedAPIKey: 'key', providerId: 'synthetic' }], true],
    ['an OpenRouter key', [{ decryptedAPIKey: 'key', providerId: 'openrouter' }], false],
    [
      'a Vercel AI Gateway key',
      [{ decryptedAPIKey: 'key', providerId: 'vercel-ai-gateway' }],
      false,
    ],
    ['no key', null, false],
  ] as const)('classifies %s', (_name, userByok, expected) => {
    expect(isInferenceProviderUserByok(userByok)).toBe(expected);
  });
});

describe('getModelUserByokProviders', () => {
  test('returns the deduped providers', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);

    await expect(getModelUserByokProviders('mistral/mistral-fixture')).resolves.toEqual([
      'mistral',
    ]);
    await expect(getModelUserByokProviders('anthropic/claude-fixture')).resolves.toEqual([
      'anthropic',
      'bedrock',
    ]);
    await expect(getModelUserByokProviders('absent/model')).resolves.toEqual([]);
    expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(3);
  });

  test('returns no providers when the Vercel metadata is empty', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue({});

    await expect(getModelUserByokProviders('anthropic/claude-fixture')).resolves.toEqual([]);
  });

  test('logs one record per lookup when a model has no Vercel provider', async () => {
    mockedGetVercelModelsMetadata.mockResolvedValue(metadata);
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await getModelInferenceUserByokProviders('absent/model');
      expect(debug).toHaveBeenCalledTimes(1);

      debug.mockClear();
      await getModelInferenceUserByokProviders('anthropic/claude-fixture');
      expect(debug).not.toHaveBeenCalled();

      debug.mockClear();
      await getModelUserByokProviders('absent/model');
      expect(debug).toHaveBeenCalledTimes(1);

      debug.mockClear();
      await getModelUserByokProviders('anthropic/claude-fixture');
      expect(debug).not.toHaveBeenCalled();
    } finally {
      debug.mockRestore();
    }
  });
});
