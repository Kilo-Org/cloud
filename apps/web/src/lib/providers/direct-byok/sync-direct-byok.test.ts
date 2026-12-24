import { DirectUserByokInferenceProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_sync_providers_state, direct_byok_model_lists } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import type { DirectByokModel } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { directByokProviderList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-definitions';
import {
  directByokMetadataSources,
  directByokProviderModelListUrl,
  indexCatalogModelIdsByCanonicalId,
  parseModelsDevProviderModels,
  parseOpenAICompatibleProviderModels,
  syncAndStoreDirectByokProviders,
  syncDirectByokModels,
} from './sync-direct-byok';

describe('directByokMetadataSources', () => {
  test('derives provider model-list URLs from canonical provider definitions', () => {
    const providerUrls = directByokMetadataSources
      .map(source => source.url)
      .filter(url => !url.startsWith('https://models.dev/'));

    const expectedUrls = new Map<string, string>([
      ['neuralwatt', 'https://api.neuralwatt.com/v1/models'],
      ['nvidia-byok', 'https://integrate.api.nvidia.com/v1/models'],
      ['chutes-byok', 'https://llm.chutes.ai/v1/models'],
      ['orcarouter', 'https://api.orcarouter.ai/v1/models'],
      ['inceptron-byok', 'https://api.inceptron.io/v1/models'],
      ['synthetic', 'https://api.synthetic.new/v1/models'],
      ['morph-byok', 'https://www.morphllm.com/api/models/json'],
      ['edenai', 'https://api.edenai.run/v3/models'],
      ['ollama-cloud', 'https://ollama.com/v1/models'],
      ['opencode-go', 'https://opencode.ai/zen/go/v1/models'],
    ]);

    expect(providerUrls.sort()).toEqual([...expectedUrls.values()].sort());

    for (const [providerId, expectedUrl] of expectedUrls) {
      const provider = directByokProviderList.find(entry => entry.id === providerId);
      if (!provider) throw new Error(`missing provider definition for ${providerId}`);
      expect(directByokProviderModelListUrl(provider)).toBe(expectedUrl);
    }
  });
});

describe('parseOpenAICompatibleProviderModels', () => {
  test('parses Morph OpenAI-compatible model metadata', () => {
    const models = parseOpenAICompatibleProviderModels({
      data: [
        {
          id: 'morph-qwen35-397b',
          name: 'Morph: Qwen 3.5 397B',
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
          context_length: 262144,
          max_output_length: 131072,
          supported_features: ['tools', 'json_mode'],
        },
        {
          id: 'morph-minimax3-428b',
          max_model_len: 256000,
        },
        {
          id: 'provider-with-null-context',
          context_length: null,
        },
      ],
    });

    expect(models).toEqual([
      {
        id: 'morph-qwen35-397b',
        name: 'Morph: Qwen 3.5 397B',
        context_length: 262144,
        max_completion_tokens: 131072,
        input_modalities: ['text', 'image'],
        flags: ['reasoning'],
      },
      {
        id: 'morph-minimax3-428b',
        name: undefined,
        context_length: 256000,
        max_completion_tokens: undefined,
        input_modalities: undefined,
        flags: ['reasoning'],
      },
      {
        id: 'provider-with-null-context',
        name: undefined,
        context_length: undefined,
        max_completion_tokens: undefined,
        input_modalities: undefined,
        flags: ['reasoning'],
      },
    ]);
  });

  test('excludes models with supported features that do not include tools', () => {
    const models = parseOpenAICompatibleProviderModels({
      data: [
        { id: 'without-supported-features' },
        { id: 'supports-tools', supported_features: ['tools', 'json_mode'] },
        { id: 'unsupported-tools', supported_features: ['json_mode'] },
        { id: 'empty-supported-features', supported_features: [] },
      ],
    });

    expect(models.map(model => model.id)).toEqual(['without-supported-features', 'supports-tools']);
  });
});

describe('parseModelsDevProviderModels', () => {
  test('keeps context thresholds and zero cache rates, ignoring the duplicate legacy tier', () => {
    const [model] = parseModelsDevProviderModels({
      models: {
        model: {
          id: 'model',
          cost: {
            input: 1,
            output: 3,
            cache_read: 0,
            tiers: [
              {
                tier: { type: 'context', size: 256_000 },
                input: 2,
                output: 6,
                cache_read: 0.2,
                cache_write: 2.5,
              },
            ],
            context_over_200k: { input: 2, output: 6 },
          },
        },
      },
    });
    expect(model.pricing).toEqual([
      {
        start_context_length: 0,
        input: 1,
        output: 3,
        cache_read: 0,
      },
      {
        start_context_length: 256_000,
        input: 2,
        output: 6,
        cache_read: 0.2,
        cache_write: 2.5,
      },
    ]);
  });

  test('keeps usable models even when a provider publishes invalid pricing', () => {
    const models = parseModelsDevProviderModels({
      models: {
        missing: { id: 'missing', cost: { input: 1 } },
        negative: { id: 'negative', cost: { input: -1, output: 4 } },
        legacy: {
          id: 'legacy',
          cost: { input: 1, output: 2, context_over_200k: { input: 2, output: 4 } },
        },
      },
    });
    expect(models.map(model => model.pricing?.map(tier => tier.start_context_length))).toEqual([
      undefined,
      undefined,
      [0, 200_001],
    ]);
  });

  test('excludes deprecated and non-text-output models while retaining other statuses', () => {
    const models = parseModelsDevProviderModels({
      models: {
        stable: {
          id: 'stable',
          name: 'provider/stable',
          reasoning: true,
          reasoning_options: [
            { type: 'toggle' },
            { type: 'effort', values: ['high', 'max', 'default', null] },
          ],
          limit: { context: 128_000, output: 32_000 },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
        alpha: {
          id: 'alpha',
          status: 'alpha',
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }],
        },
        beta: {
          id: 'claude-beta',
          status: 'beta',
          reasoning: false,
        },
        unknownStatus: {
          id: 'unknown-status',
          status: 'active',
        },
        deprecated: {
          id: 'mimo-v2-omni',
          name: 'MiMo V2 Omni',
          status: 'deprecated',
        },
        imageOnly: {
          id: 'wan2.7-image',
          name: 'Wan2.7 Image',
          modalities: { input: ['text'], output: ['image'] },
        },
      },
    });

    expect(models).toEqual([
      {
        id: 'stable',
        name: 'stable',
        context_length: 128_000,
        max_completion_tokens: 32_000,
        input_modalities: ['text', 'image'],
        flags: ['reasoning'],
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: ['high', 'max', 'default', null] },
        ],
      },
      {
        id: 'alpha',
        name: undefined,
        context_length: undefined,
        max_completion_tokens: undefined,
        input_modalities: undefined,
        flags: ['reasoning'],
        reasoning_options: [{ type: 'toggle' }],
      },
      {
        id: 'claude-beta',
        name: undefined,
        context_length: undefined,
        max_completion_tokens: undefined,
        input_modalities: undefined,
        flags: undefined,
        reasoning_options: undefined,
      },
      {
        id: 'unknown-status',
        name: undefined,
        context_length: undefined,
        max_completion_tokens: undefined,
        input_modalities: undefined,
        flags: undefined,
        reasoning_options: undefined,
      },
    ]);
  });

  test('ignores unsupported options but keeps the ones listed next to them', () => {
    const budget = { type: 'budget_tokens', min: 0, max: 32_000 };
    const efforts = { type: 'effort', values: ['low', 'high'] };
    const models = parseModelsDevProviderModels({
      models: {
        budgetOnly: { id: 'budget-only', reasoning: true, reasoning_options: [budget] },
        toggle: { id: 'toggle', reasoning: true, reasoning_options: [{ type: 'toggle' }, budget] },
        effort: { id: 'effort', reasoning: true, reasoning_options: [efforts, budget] },
        future: {
          id: 'future',
          reasoning: true,
          reasoning_options: [
            { type: 'toggle' },
            { type: 'future' },
            { type: 'effort', values: ['future'] },
          ],
        },
      },
    });

    expect(models.map(model => model.reasoning_options)).toEqual([
      undefined,
      [{ type: 'toggle' }],
      [efforts],
      [{ type: 'toggle' }],
    ]);
    expect(models.every(model => model.flags?.includes('reasoning'))).toBe(true);
  });

  test('drops reasoning options without sendable controls', () => {
    const models = parseModelsDevProviderModels({
      models: {
        alwaysOn: { id: 'always-on', reasoning: true, reasoning_options: [] },
        defaultOnly: {
          id: 'default-only',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['default', null] }],
        },
      },
    });

    expect(models.map(model => model.reasoning_options)).toEqual([undefined, undefined]);
    expect(models.map(model => model.flags)).toEqual([['reasoning'], ['reasoning']]);
  });

  test('uses the provider model list regardless of native SDK metadata', () => {
    const models = parseModelsDevProviderModels(
      {
        models: {
          argon: {
            id: 'gemini-4-argon',
            provider: { npm: '@ai-sdk/google' },
          },
          vertex: { id: 'vertex-gemini', provider: { npm: '@ai-sdk/google-vertex' } },
          neon: { id: 'gemini-4-neon', provider: { npm: '@ai-sdk/google' } },
        },
      },
      new Set(['gemini-4-argon', 'vertex-gemini', 'provider-only'])
    );

    expect(models.map(model => model.id)).toEqual(['gemini-4-argon', 'vertex-gemini']);
  });

  test('excludes explicit capability mismatches while accepting missing metadata', () => {
    const model = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      name: id,
      tool_call: true,
      modalities: { input: ['text'], output: ['text'] },
      ...overrides,
    });
    const models = parseModelsDevProviderModels(
      {
        models: {
          chat: model('nvidia/chat', {
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['none', 'high', 'max'] }],
            limit: { context: 128000 },
          }),
          vision: model('nvidia/vision', {
            modalities: { input: ['text', 'image'], output: ['text'] },
          }),
          unknownCapabilities: { id: 'nvidia/unknown' },
          unavailable: model('nvidia/unavailable'),
          noTools: model('nvidia/no-tools', { tool_call: false }),
          noTextInput: model('nvidia/no-text-input', {
            modalities: { input: ['image'], output: ['text'] },
          }),
        },
      },
      new Set([
        'nvidia/chat',
        'nvidia/vision',
        'nvidia/unknown',
        'nvidia/no-tools',
        'nvidia/no-text-input',
      ])
    );

    expect(models).toEqual([
      expect.objectContaining({
        id: 'nvidia/chat',
        context_length: 128000,
        flags: ['reasoning'],
        reasoning_options: [{ type: 'effort', values: ['none', 'high', 'max'] }],
      }),
      expect.objectContaining({
        id: 'nvidia/vision',
        input_modalities: ['text', 'image'],
      }),
      expect.objectContaining({ id: 'nvidia/unknown' }),
    ]);
  });
});

describe('indexCatalogModelIdsByCanonicalId', () => {
  test('maps canonical IDs to OpenRouter IDs, preferring the canonical ID and then the shortest', () => {
    const index = indexCatalogModelIdsByCanonicalId({
      openrouter: {
        models: {
          'deepseek/deepseek-v4.1-flash-1017': {
            id: 'deepseek/deepseek-v4.1-flash-1017',
            canonical_model_id: 'deepseek/deepseek-v4.1-flash',
          },
          'deepseek/deepseek-v4.1-flash': {
            id: 'deepseek/deepseek-v4.1-flash',
            canonical_model_id: 'deepseek/deepseek-v4.1-flash',
          },
          'z-ai/glm-5.2-0901': { id: 'z-ai/glm-5.2-0901', canonical_model_id: 'zhipuai/glm-5.2' },
          'z-ai/glm-5.2': { id: 'z-ai/glm-5.2', canonical_model_id: 'zhipuai/glm-5.2' },
          'minimax/minimax-m3.1-flash:free': {
            id: 'minimax/minimax-m3.1-flash:free',
            canonical_model_id: 'minimax/MiniMax-M3.1-Flash',
          },
          'openrouter/auto': { id: 'openrouter/auto' },
        },
      },
    });

    expect(Object.fromEntries(index)).toEqual({
      'deepseek/deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash',
      'zhipuai/glm-5.2': 'z-ai/glm-5.2',
    });
  });

  test('breaks equal-length ties lexicographically independent of catalog order', () => {
    const catalog = (ids: string[]) => ({
      openrouter: {
        models: Object.fromEntries(
          ids.map(id => [id, { id, canonical_model_id: 'zhipuai/glm-5.2' }])
        ),
      },
    });

    expect(
      Object.fromEntries(
        indexCatalogModelIdsByCanonicalId(catalog(['z-ai/glm-5.2-b', 'z-ai/glm-5.2-a']))
      )
    ).toEqual({ 'zhipuai/glm-5.2': 'z-ai/glm-5.2-a' });
    expect(
      Object.fromEntries(
        indexCatalogModelIdsByCanonicalId(catalog(['z-ai/glm-5.2-a', 'z-ai/glm-5.2-b']))
      )
    ).toEqual({ 'zhipuai/glm-5.2': 'z-ai/glm-5.2-a' });
  });

  test('returns an empty index when models.dev lacks the openrouter provider', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(indexCatalogModelIdsByCanonicalId({}).size).toBe(0);
    jest.restoreAllMocks();
  });

  test('reads only model ids and ignores other model fields', () => {
    const ignoredField = () => {
      throw new Error('canonical ID indexing must not read pricing or reasoning options');
    };
    const index = indexCatalogModelIdsByCanonicalId({
      openrouter: {
        models: {
          'z-ai/glm-5.2': {
            id: 'z-ai/glm-5.2',
            canonical_model_id: 'zhipuai/glm-5.2',
            get cost() {
              return ignoredField();
            },
            get reasoning_options() {
              return ignoredField();
            },
          },
        },
      },
    });

    expect(Object.fromEntries(index)).toEqual({ 'zhipuai/glm-5.2': 'z-ai/glm-5.2' });
  });
});

describe('syncDirectByokModels database snapshots', () => {
  const providerId = 'nvidia-byok';
  const oldSyncedAt = '2020-01-02T03:04:05.000Z';
  const downloadedModels = {
    reasoner: {
      id: 'nvidia/reasoner',
      name: 'NVIDIA / Vision Reasoner ',
      cost: { input: 0.25, output: 1 },
      reasoning: true,
      reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['high', 'max'] }],
      limit: { context: 16_000, output: 64_000 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      tool_call: true,
    },
    defaults: { id: 'nvidia/defaults' },
    unsupported: { id: 'nvidia/no-tools', tool_call: false },
  };
  const normalizedModels: DirectByokModel[] = [
    {
      id: 'nvidia/reasoner',
      name: 'Vision Reasoner',
      pricing: [
        {
          start_context_length: 0,
          input: 0.25,
          output: 1,
        },
      ],
      flags: ['reasoning', 'vision'],
      context_length: 16_000,
      max_completion_tokens: 16_000,
      reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['high', 'max'] }],
    },
    {
      id: 'nvidia/defaults',
      name: 'defaults',
      context_length: 200_000,
      max_completion_tokens: 32_000,
    },
  ];
  let providerModels: Record<string, { id: string } & Record<string, unknown>>;
  let openCodeGoModels: Record<string, { id: string } & Record<string, unknown>>;
  let availableOpenCodeGoModelIds: string[];
  let openRouterModels: Record<string, { id: string } & Record<string, unknown>>;
  let chutesModelsDevModels: Record<string, { id: string } & Record<string, unknown>>;
  let chutesModels: Array<{ id: string; pricing?: { prompt: string; completion: string } }>;
  let fetchAvailableModels: () => Promise<Response>;

  beforeEach(async () => {
    await db
      .delete(direct_byok_model_lists)
      .where(
        inArray(
          direct_byok_model_lists.provider_id,
          DirectUserByokInferenceProviderIdSchema.options
        )
      );
    providerModels = downloadedModels;
    openCodeGoModels = { placeholder: { id: 'placeholder/model' } };
    availableOpenCodeGoModelIds = ['placeholder/model'];
    openRouterModels = {};
    chutesModelsDevModels = {};
    chutesModels = [{ id: 'placeholder/model' }];
    fetchAvailableModels = async () =>
      Response.json({ data: Object.values(providerModels).map(({ id }) => ({ id })) });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (input === 'https://models.dev/api.json') {
        return Response.json({
          openrouter: { models: openRouterModels },
          chutes: { models: chutesModelsDevModels },
          nvidia: { models: providerModels },
          'alibaba-token-plan': { models: {} },
          edenai: { models: {} },
          'zai-coding-plan': { models: {} },
          'ollama-cloud': { models: {} },
          'opencode-go': { models: openCodeGoModels },
          'xiaomi-token-plan-ams': { models: {} },
          'xiaomi-token-plan-sgp': { models: {} },
        });
      }
      if (input === 'https://integrate.api.nvidia.com/v1/models') {
        return fetchAvailableModels();
      }
      if (input === 'https://opencode.ai/zen/go/v1/models') {
        return Response.json({ data: availableOpenCodeGoModelIds.map(id => ({ id })) });
      }
      if (input === 'https://llm.chutes.ai/v1/models') {
        return Response.json({ data: chutesModels });
      }
      return Response.json({ data: [{ id: 'placeholder/model' }] });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function readSnapshot() {
    const rows = await db
      .select()
      .from(direct_byok_model_lists)
      .where(eq(direct_byok_model_lists.provider_id, providerId));
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  async function backdateSnapshot() {
    await db
      .update(direct_byok_model_lists)
      .set({ synced_at: oldSyncedAt })
      .where(eq(direct_byok_model_lists.provider_id, providerId));
  }

  test('syncs exactly the direct BYOK providers that declare models_dev_id', async () => {
    const counts = await syncDirectByokModels();
    const expected = directByokProviderList
      .filter(provider => provider.models_dev_id)
      .map(provider => provider.id);

    expect(expected).toHaveLength(new Set(expected).size);
    expect(Object.keys(counts).sort()).toEqual(expected.sort());
  });

  test('persists the normalized download, defaults, and reasoning options in PostgreSQL', async () => {
    const startedAt = Date.now();
    const counts = await syncDirectByokModels();
    const snapshot = await readSnapshot();

    expect(snapshot.models).toStrictEqual(normalizedModels);
    expect(Date.parse(snapshot.synced_at)).toBeGreaterThanOrEqual(startedAt);
    expect(Date.parse(snapshot.synced_at)).toBeLessThanOrEqual(Date.now());
    expect(counts[providerId]).toBe(normalizedModels.length);
    const snapshots = await db.select().from(direct_byok_model_lists);
    expect(snapshots.map(row => row.provider_id).sort()).toEqual(Object.keys(counts).sort());
  });

  test('uses only models.dev rates and still lists unmatched provider models', async () => {
    const pricing = { prompt: '$0.000001', completion: '$0.000003' };
    chutesModels = [
      { id: 'provider-model', pricing },
      { id: 'unmatched', pricing },
    ];
    chutesModelsDevModels = { entry: { id: 'provider-model', cost: { input: 2, output: 8 } } };
    await syncDirectByokModels();
    const [row] = await db
      .select()
      .from(direct_byok_model_lists)
      .where(eq(direct_byok_model_lists.provider_id, 'chutes-byok'));
    expect(row.models.map(model => model.pricing?.[0].input)).toEqual([2, undefined]);
  });

  test("adds models.dev reasoning options to models from a provider's own list", async () => {
    chutesModels = [{ id: 'effort' }, { id: 'budget' }, { id: 'always-on' }, { id: 'unmatched' }];
    chutesModelsDevModels = {
      effort: { id: 'effort', reasoning_options: [{ type: 'effort', values: ['low', 'high'] }] },
      budget: {
        id: 'budget',
        reasoning_options: [{ type: 'toggle' }, { type: 'budget_tokens' }],
      },
      alwaysOn: { id: 'always-on', reasoning_options: [] },
    };
    await syncDirectByokModels();
    const [row] = await db
      .select()
      .from(direct_byok_model_lists)
      .where(eq(direct_byok_model_lists.provider_id, 'chutes-byok'));
    expect(
      Object.fromEntries(row.models.map(model => [model.id, model.reasoning_options]))
    ).toStrictEqual({
      effort: [{ type: 'effort', values: ['low', 'high'] }],
      budget: [{ type: 'toggle' }],
      'always-on': undefined,
      unmatched: undefined,
    });
  });

  test('persists the OpenRouter catalog model ID that models.dev identifies', async () => {
    openRouterModels = {
      'nvidia/reasoner-catalog': {
        id: 'nvidia/reasoner-catalog',
        canonical_model_id: 'nvidia/reasoner-canonical',
      },
      'moonshotai/kimi-k2.6': {
        id: 'moonshotai/kimi-k2.6',
        canonical_model_id: 'moonshotai/kimi-k2.6',
      },
    };
    providerModels = {
      reasoner: { id: 'nvidia/reasoner', canonical_model_id: 'nvidia/reasoner-canonical' },
      unknown: { id: 'nvidia/unknown', canonical_model_id: 'nvidia/not-on-openrouter' },
    };
    chutesModelsDevModels = {
      'moonshotai/Kimi-K2.6-TEE': {
        id: 'moonshotai/Kimi-K2.6-TEE',
        canonical_model_id: 'moonshotai/kimi-k2.6',
      },
    };
    chutesModels = [{ id: 'moonshotai/Kimi-K2.6-TEE' }, { id: 'chutes-only-model' }];

    await syncDirectByokModels();

    const catalogModelIds = async (providerId: 'nvidia-byok' | 'chutes-byok') => {
      const [row] = await db
        .select()
        .from(direct_byok_model_lists)
        .where(eq(direct_byok_model_lists.provider_id, providerId));
      return Object.fromEntries(row.models.map(model => [model.id, model.catalog_model_id]));
    };
    expect(await catalogModelIds('nvidia-byok')).toEqual({
      'nvidia/reasoner': 'nvidia/reasoner-catalog',
      'nvidia/unknown': undefined,
    });
    expect(await catalogModelIds('chutes-byok')).toEqual({
      'moonshotai/Kimi-K2.6-TEE': 'moonshotai/kimi-k2.6',
      'chutes-only-model': undefined,
    });
  });

  test('re-sync replaces models and metadata, removes stale models, and refreshes synced_at', async () => {
    await syncDirectByokModels();
    await backdateSnapshot();
    providerModels = {
      reasoner: {
        id: 'nvidia/reasoner',
        name: 'NVIDIA/Updated Reasoner',
        reasoning: false,
        limit: { context: 128_000, output: 64_000 },
      },
    };
    const startedAt = Date.now();

    const counts = await syncDirectByokModels();
    const snapshot = await readSnapshot();

    expect(snapshot.models).toStrictEqual([
      {
        id: 'nvidia/reasoner',
        name: 'Updated Reasoner',
        context_length: 128_000,
        max_completion_tokens: 64_000,
      },
    ]);
    expect(new Date(snapshot.synced_at).toISOString()).not.toBe(oldSyncedAt);
    expect(Date.parse(snapshot.synced_at)).toBeGreaterThanOrEqual(startedAt);
    expect(Date.parse(snapshot.synced_at)).toBeLessThanOrEqual(Date.now());
    expect(counts[providerId]).toBe(1);
  });

  test('rejects an empty upstream list without replacing the last successful snapshot', async () => {
    await syncDirectByokModels();
    await backdateSnapshot();
    const previousSnapshot = await readSnapshot();
    fetchAvailableModels = async () => Response.json({ data: [] });

    await expect(syncDirectByokModels()).rejects.toThrow(
      'Suspicious: https://integrate.api.nvidia.com/v1/models returned 0 entries, fewer than 1'
    );

    expect(await readSnapshot()).toStrictEqual(previousSnapshot);
  });

  test('re-sync persists Argon and excludes Gemini models missing from the OpenCode Go model list', async () => {
    const previouslySyncedModels = [
      {
        id: 'gemini-4-argon-contributor',
        name: 'Gemini 4 Argon Contributor',
        context_length: 1_048_576,
        max_completion_tokens: 65_536,
      },
    ];
    // `syncDirectByokModels` starts every provider at once, so a sync that rejects for one
    // provider can still write another provider's row after the test that started it ends.
    // This seed therefore overwrites whatever row exists instead of failing on it.
    await db
      .insert(direct_byok_model_lists)
      .values({
        provider_id: 'opencode-go',
        models: previouslySyncedModels,
        synced_at: oldSyncedAt,
      })
      .onConflictDoUpdate({
        target: direct_byok_model_lists.provider_id,
        set: { models: previouslySyncedModels, synced_at: oldSyncedAt },
      });
    const googleProvider = {
      npm: '@ai-sdk/google',
      api: 'https://opencode.ai/inference/go/google/v1beta',
    };
    openCodeGoModels = {
      'glm-5.3': { id: 'glm-5.3', name: 'GLM-5.3' },
      'gemini-4-argon': {
        id: 'gemini-4-argon',
        name: 'Gemini 4 Argon',
        canonical_model_id: 'google/gemini-4-argon',
        provider: googleProvider,
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
        limit: { context: 1_048_576, output: 65_536 },
        modalities: { input: ['text', 'image', 'video', 'audio', 'pdf'], output: ['text'] },
        tool_call: true,
      },
      'gemini-4-argon-contributor': {
        id: 'gemini-4-argon-contributor',
        name: 'Gemini 4 Argon Contributor',
        provider: googleProvider,
        status: 'deprecated',
      },
      // A models.dev entry alone must not make Neon available.
      'gemini-4-neon': {
        id: 'gemini-4-neon',
        provider: googleProvider,
      },
    };
    availableOpenCodeGoModelIds = ['glm-5.3', 'gemini-4-argon'];
    openRouterModels = {
      'google/gemini-4-argon': {
        id: 'google/gemini-4-argon',
        canonical_model_id: 'google/gemini-4-argon',
      },
    };

    const counts = await syncDirectByokModels();
    const [snapshot] = await db
      .select()
      .from(direct_byok_model_lists)
      .where(eq(direct_byok_model_lists.provider_id, 'opencode-go'));

    expect(snapshot.models).toStrictEqual([
      { id: 'glm-5.3', name: 'GLM-5.3', context_length: 200_000, max_completion_tokens: 32_000 },
      {
        id: 'gemini-4-argon',
        name: 'Gemini 4 Argon',
        catalog_model_id: 'google/gemini-4-argon',
        context_length: 1_048_576,
        max_completion_tokens: 65_536,
        flags: ['reasoning', 'vision'],
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
      },
    ]);
    expect(counts['opencode-go']).toBe(2);
  });

  test('rejects an upstream failure without replacing the last successful snapshot', async () => {
    await syncDirectByokModels();
    await backdateSnapshot();
    const previousSnapshot = await readSnapshot();
    fetchAvailableModels = async () => {
      return new Response(null, { status: 503, statusText: 'Service Unavailable' });
    };

    await expect(syncDirectByokModels()).rejects.toThrow(
      'Fetching https://integrate.api.nvidia.com/v1/models failed: 503 Service Unavailable'
    );

    expect(await readSnapshot()).toStrictEqual(previousSnapshot);
  });

  describe('syncAndStoreDirectByokProviders', () => {
    const providersCompletedAt = '2020-01-01T00:00:00.000Z';

    beforeEach(async () => {
      await db
        .delete(ai_gateway_sync_providers_state)
        .where(eq(ai_gateway_sync_providers_state.id, 1));
      await db
        .insert(ai_gateway_sync_providers_state)
        .values({ id: 1, last_completed_at: providersCompletedAt });
    });

    async function readSyncState() {
      const [row] = await db.select().from(ai_gateway_sync_providers_state);
      return row;
    }

    test('records direct BYOK completion separately from the full provider sync', async () => {
      const startedAt = Date.now();
      const summary = await syncAndStoreDirectByokProviders();
      const state = await readSyncState();

      expect(summary.direct_byok_model_counts[providerId]).toBe(normalizedModels.length);
      expect(summary.total_providers).toBe(Object.keys(summary.direct_byok_model_counts).length);
      expect(summary.total_models).toBe(
        Object.values(summary.direct_byok_model_counts).reduce((sum, count) => sum + count, 0)
      );
      expect(state.direct_byok_last_completed_at).not.toBeNull();
      expect(new Date(state.direct_byok_last_completed_at ?? '').toISOString()).toBe(
        summary.completed_at
      );
      expect(Date.parse(summary.completed_at)).toBeGreaterThanOrEqual(startedAt);
      expect(new Date(state.last_completed_at ?? '').toISOString()).toBe(providersCompletedAt);
    });

    test('does not record completion when a provider fetch fails', async () => {
      fetchAvailableModels = async () =>
        new Response(null, { status: 503, statusText: 'Service Unavailable' });

      await expect(syncAndStoreDirectByokProviders()).rejects.toThrow(
        'Fetching https://integrate.api.nvidia.com/v1/models failed: 503 Service Unavailable'
      );

      expect((await readSyncState()).direct_byok_last_completed_at).toBeNull();
    });
  });
});
