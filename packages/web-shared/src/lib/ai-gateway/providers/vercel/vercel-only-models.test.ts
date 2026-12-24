import { beforeEach, describe, expect, it } from '@jest/globals';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { findVercelOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import {
  getVercelOnlyCatalogModels,
  getVercelOnlyNonChatModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models';
import { VercelModelSchema } from '@kilocode/db/schema-types';
import type * as GatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(),
}));

/** A Vercel `/v1/models` entry. */
function catalogEntry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    object: 'model',
    type: 'language',
    owned_by: id.slice(0, id.indexOf('/')),
    name: id.slice(id.indexOf('/') + 1),
    description: 'A Vercel model',
    created: 1_755_815_280,
    released: 1_790_000_000,
    context_window: 256_000,
    max_tokens: 32_000,
    modalities: { input: ['text', 'image'], output: ['text'] },
    supported_parameters: ['max_tokens', 'tools', 'reasoning'],
    pricing: { input: '0.0000004', output: '0.0000024', input_cache_read: '0.00000004' },
    ...overrides,
  };
}

/** A stored Vercel model: its list entry, parsed as the metadata cache reader does, with endpoints. */
function storedModel(
  id: string,
  overrides: Record<string, unknown> = {},
  endpoints: GatewayModelWithEndpoints['endpoints'] = [
    { provider_name: id.slice(0, id.indexOf('/')) },
  ]
): GatewayModelWithEndpoints {
  return { ...VercelModelSchema.parse(catalogEntry(id, overrides)), endpoints };
}

function openRouterModel(id: string, name: string): OpenRouterCatalogModel {
  return {
    id,
    name,
    created: 1_700_000_000,
    description: '',
    architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'Other' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.000001', completion: '0.000002' },
    context_length: 128_000,
  };
}

const vercelMetadata: Record<string, GatewayModelWithEndpoints> = Object.fromEntries(
  [
    storedModel('alibaba/qwen3-max'),
    storedModel(
      'alibaba/qwen3.5-flash',
      {
        name: 'Qwen3.5 Flash',
        released: 1_790_000_100,
        reasoning_options: [
          { type: 'budget_tokens', min: 1, max: 81_920 },
          { type: 'effort', values: ['instant', 'low', 'high'] },
        ],
      },
      [{ provider_name: 'alibaba' }, { provider_name: 'bedrock' }]
    ),
    storedModel('openai/gpt-5-fast', {
      name: 'GPT-5 (Fast)',
      released: undefined,
      pricing: { input: '0.0000025', output: '0.00002', input_cache_write: '0.000003' },
      deprecated_at: Date.UTC(2027, 0, 15),
      reasoning_options: [{ type: 'unknown' }],
    }),
    storedModel('reflection/beam-free', {
      name: 'Beam (Free)',
      released: 1_780_000_000,
      pricing: { input: '0', output: '0' },
    }),
    storedModel('openai/gpt-5-codex'),
    storedModel('anthropic/claude-opus-5-fast'),
    storedModel('openai/text-embedding-3-small', { type: 'embedding' }),
    storedModel('quiverai/arrow-2-video', { modalities: { input: ['text'], output: ['video'] } }),
    storedModel('vendor/no-pricing', { pricing: undefined }),
    storedModel('vendor/no-context', { context_window: undefined }),
  ].map(model => [model.id, model])
);

const openRouterModels = [
  openRouterModel('qwen/qwen3-max', 'Qwen: Qwen3 Max'),
  openRouterModel('openai/gpt-5', 'OpenAI: GPT-5'),
];

function ids(models: { id: string }[]) {
  return models.map(model => model.id);
}

describe('findVercelOnlyModels', () => {
  it('keeps described Vercel chat models that no OpenRouter id maps to, under their reversed ids', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: ['qwen/qwen3-max', 'openai/gpt-5'],
      openRouterModels,
      vercelMetadata,
      overrides: new Map(),
    });

    expect(ids(models)).toEqual([
      'qwen/qwen3.5-flash',
      'openai/gpt-5-fast',
      'reflection/beam-free',
      'openai/gpt-5-codex',
      'anthropic/claude-opus-5-fast',
    ]);
    expect(models[0]).toEqual({
      id: 'qwen/qwen3.5-flash',
      // `qwen/qwen3-max` supplies the `qwen` vendor name, so the listing name carries it.
      name: 'Qwen: Qwen3.5 Flash',
      storedModel: vercelMetadata['alibaba/qwen3.5-flash'],
      contextWindow: 256_000,
      modalities: { input: ['text', 'image'], output: ['text'] },
      pricing: { input: '0.0000004', output: '0.0000024', input_cache_read: '0.00000004' },
    });
  });

  it('treats a Vercel model an override points to as covered', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: ['openai/gpt-5-priority'],
      vercelMetadata,
      overrides: new Map([['openai/gpt-5-priority', 'openai/gpt-5-fast']]),
    });

    expect(ids(models)).not.toContain('openai/gpt-5-fast');
    expect(ids(models)).not.toContain('openai/gpt-5-priority');
  });

  it('lists a Vercel model under its override id when OpenRouter dropped that id', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: [],
      vercelMetadata,
      overrides: new Map([['openai/gpt-5-priority', 'openai/gpt-5-fast']]),
    });

    expect(ids(models)).toContain('openai/gpt-5-priority');
    expect(ids(models)).not.toContain('openai/gpt-5-fast');
  });

  it('treats a Vercel free model a free override points to as covered', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: ['reflection/beam:free'],
      vercelMetadata,
      overrides: new Map([['reflection/beam:free', 'reflection/beam-free']]),
    });

    expect(ids(models)).not.toContain('reflection/beam-free');
    expect(ids(models)).not.toContain('reflection/beam:free');
  });

  it('lists a Vercel free model under its free override id when OpenRouter dropped that id', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: [],
      vercelMetadata,
      overrides: new Map([['reflection/beam:free', 'reflection/beam-free']]),
    });

    expect(ids(models)).toContain('reflection/beam:free');
    expect(ids(models)).not.toContain('reflection/beam-free');
  });

  it('skips ids with uppercase letters, which the proxy cannot route', () => {
    const models = findVercelOnlyModels({
      openRouterModelIds: [],
      vercelMetadata: { 'vendor/Model-X': storedModel('vendor/Model-X') },
      overrides: new Map(),
    });

    expect(models).toEqual([]);
  });
});

describe('findVercelOnlyModels name matching', () => {
  const duplicateMetadata = {
    'alibaba/qwen3.5-flash': vercelMetadata['alibaba/qwen3.5-flash']!,
    'reflection/beam-free': vercelMetadata['reflection/beam-free']!,
  };

  function findWithOpenRouterNames(names: string[]) {
    const models = names.map((name, index) => ({ id: `qwen/other-${index}`, name }));
    return ids(
      findVercelOnlyModels({
        openRouterModelIds: models.map(model => model.id),
        openRouterModels: models,
        vercelMetadata: duplicateMetadata,
        overrides: new Map(),
      })
    );
  }

  it('omits a Vercel-only model whose listed name equals an OpenRouter model name', () => {
    expect(findWithOpenRouterNames(['Qwen: Qwen3.5 Flash', 'Qwen: Qwen3 Max'])).toEqual([
      'reflection/beam-free',
    ]);
  });

  it('drops a colliding model while a sibling keeps the same vendor-prefixed name form', () => {
    const colliding = storedModel('alibaba/qwen3.5-flash', { name: 'Qwen3.5 Flash' });
    const sibling = storedModel('alibaba/qwen3.5-flash-lite', { name: 'Qwen3.5 Flash Lite' });
    const openRouterModelsForNames = [
      { id: 'qwen/qwen3.5-flash-preview', name: 'Qwen: Qwen3.5 Flash' },
      { id: 'qwen/qwen3-max', name: 'Qwen: Qwen3 Max' },
    ];

    const models = findVercelOnlyModels({
      openRouterModelIds: openRouterModelsForNames.map(model => model.id),
      openRouterModels: openRouterModelsForNames,
      vercelMetadata: {
        'alibaba/qwen3.5-flash': colliding,
        'alibaba/qwen3.5-flash-lite': sibling,
      },
      overrides: new Map(),
    });

    expect(ids(models)).toEqual(['qwen/qwen3.5-flash-lite']);
    expect(models[0].name).toBe('Qwen: Qwen3.5 Flash Lite');
  });

  it('matches a model without a vendor prefix by its plain name', () => {
    expect(findWithOpenRouterNames(['Beam (Free)'])).toEqual(['qwen/qwen3.5-flash']);
  });

  it('keeps a Vercel-only model whose name differs', () => {
    expect(findWithOpenRouterNames(['Qwen: Qwen3 Max'])).toEqual([
      'qwen/qwen3.5-flash',
      'reflection/beam-free',
    ]);
  });

  it('matches names exactly, without normalizing case, punctuation or whitespace', () => {
    expect(
      findWithOpenRouterNames([
        'qwen: qwen3.5 flash',
        'Qwen: Qwen3.5-Flash',
        'Qwen: Qwen3.5 Flash ',
        'Qwen: Qwen 3.5 Flash',
        'Qwen3.5 Flash',
      ])
    ).toEqual(['qwen/qwen3.5-flash', 'reflection/beam-free']);
  });

  it('compares IDs only when no OpenRouter models are given', () => {
    expect(
      ids(
        findVercelOnlyModels({
          openRouterModelIds: [],
          vercelMetadata: duplicateMetadata,
          overrides: new Map(),
        })
      )
    ).toEqual(['qwen/qwen3.5-flash', 'reflection/beam-free']);
  });
});

describe('getVercelOnlyCatalogModels', () => {
  beforeEach(() => {
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(vercelMetadata);
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
  });

  it('builds catalog entries for Vercel-only chat models, newest first', async () => {
    const models = await getVercelOnlyCatalogModels({
      openRouterModels,
      openRouterMetadata: {},
    });

    expect(ids(models)).toEqual([
      'qwen/qwen3.5-flash',
      'openai/gpt-5-codex',
      'anthropic/claude-opus-5-fast',
      'reflection/beam-free',
      'openai/gpt-5-fast',
    ]);
    expect(models[0]).toEqual({
      id: 'qwen/qwen3.5-flash',
      name: 'Qwen: Qwen3.5 Flash',
      created: 1_790_000_100,
      description: 'A Vercel model',
      architecture: {
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        tokenizer: 'Other',
      },
      top_provider: {
        is_moderated: false,
        context_length: 256_000,
        max_completion_tokens: 32_000,
      },
      pricing: {
        prompt: '0.0000004',
        completion: '0.0000024',
        input_cache_read: '0.00000004',
      },
      context_length: 256_000,
      supported_parameters: ['max_tokens', 'tools', 'reasoning'],
      expiration_date: undefined,
    });
    expect(models[3]).toMatchObject({
      id: 'reflection/beam-free',
      name: 'Beam (Free)',
      pricing: { prompt: '0', completion: '0' },
    });
    expect(models[4]).toMatchObject({
      id: 'openai/gpt-5-fast',
      name: 'OpenAI: GPT-5 (Fast)',
      created: 1_755_815_280,
      pricing: { prompt: '0.0000025', completion: '0.00002', input_cache_write: '0.000003' },
      expiration_date: '2027-01-15',
    });
  });

  it('lists a model only BYOK-only providers serve, for callers with their own key', async () => {
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
      'anthropic/claude-opus-5-fast': storedModel('anthropic/claude-opus-5-fast', {}, [
        { provider_name: 'anthropic' },
      ]),
    });

    const models = await getVercelOnlyCatalogModels({ openRouterModels, openRouterMetadata: {} });

    expect(ids(models)).toEqual(['anthropic/claude-opus-5-fast']);
  });

  it('omits a Vercel-only model named like an OpenRouter catalog model', async () => {
    const models = await getVercelOnlyCatalogModels({
      openRouterModels: [
        ...openRouterModels,
        openRouterModel('qwen/qwen3.5-flash-preview', 'Qwen: Qwen3.5 Flash'),
      ],
      openRouterMetadata: {},
    });

    expect(ids(models)).toEqual([
      'openai/gpt-5-codex',
      'anthropic/claude-opus-5-fast',
      'reflection/beam-free',
      'openai/gpt-5-fast',
    ]);
  });

  it('keeps a Vercel-only model whose name only an unlisted OpenRouter model has', async () => {
    const models = await getVercelOnlyCatalogModels({
      openRouterModels: [
        ...openRouterModels,
        openRouterModel('qwen/qwen3.5-flash-preview', 'Qwen: Qwen3.5 Flash'),
      ],
      listedOpenRouterModels: openRouterModels,
      openRouterMetadata: {},
    });

    expect(ids(models)).toEqual([
      'qwen/qwen3.5-flash',
      'openai/gpt-5-codex',
      'anthropic/claude-opus-5-fast',
      'reflection/beam-free',
      'openai/gpt-5-fast',
    ]);
  });

  it('treats models in the stored OpenRouter metadata as covered', async () => {
    const models = await getVercelOnlyCatalogModels({
      openRouterModels,
      openRouterMetadata: {
        'qwen/qwen3.5-flash': { id: 'qwen/qwen3.5-flash', name: 'Qwen3.5 Flash', endpoints: [] },
      },
    });

    expect(ids(models)).toEqual([
      'openai/gpt-5-codex',
      'anthropic/claude-opus-5-fast',
      'reflection/beam-free',
      'openai/gpt-5-fast',
    ]);
  });
});

describe('routers', () => {
  it('lists a Vercel router without a fixed price as variably priced', async () => {
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
      'vercel/auto': storedModel('vercel/auto', {
        name: 'Auto',
        kind: 'router',
        pricing: undefined,
      }),
      'vercel/future': storedModel('vercel/future', { name: 'Vercel Future', pricing: undefined }),
      'vendor/no-pricing': storedModel('vendor/no-pricing', { pricing: undefined }),
    });

    const models = await getVercelOnlyCatalogModels({ openRouterModels, openRouterMetadata: {} });

    expect(models).toEqual([
      expect.objectContaining({
        id: 'vercel/auto',
        name: 'Vercel Auto',
        pricing: { prompt: '-1', completion: '-1' },
      }),
      expect.objectContaining({ id: 'vercel/future', name: 'Vercel Future' }),
    ]);
  });
});

describe('getVercelOnlyNonChatModels', () => {
  const openRouter = {
    'mongodb/voyage-4': {
      id: 'mongodb/voyage-4',
      name: 'VoyageAI by MongoDB: voyage-4',
      endpoints: [],
    },
    'mistralai/mistral-embed-2312': {
      id: 'mistralai/mistral-embed-2312',
      name: 'Mistral: Mistral Embed 2312',
      endpoints: [],
    },
  };

  beforeEach(() => {
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue(openRouter);
    jest
      .mocked(getVercelModelsMetadataFromDatabase)
      .mockResolvedValue(
        Object.fromEntries(
          [
            storedModel('voyage/voyage-4', { type: 'embedding' }),
            storedModel('voyage/voyage-code-3', { type: 'embedding', name: 'Voyage Code 3' }),
            storedModel('voyage/unserved', { type: 'embedding' }, []),
            storedModel('mistral/mistral-embed', { type: 'embedding' }),
            storedModel('modaic/mo', { type: 'evaluation', name: 'Mo' }),
            storedModel('vendor/chat'),
          ].map(model => [model.id, model])
        )
      );
  });

  it('finds the models of one type that OpenRouter does not serve', async () => {
    const embeddings = await getVercelOnlyNonChatModels('embedding');
    expect([...embeddings.values()].map(({ id, name }) => [id, name])).toEqual([
      ['mongodb/voyage-code-3', 'VoyageAI by MongoDB: Voyage Code 3'],
    ]);
    expect([...(await getVercelOnlyNonChatModels('evaluation')).keys()]).toEqual(['modaic/mo']);
  });

  it('reuses the result until a catalog changes', async () => {
    const first = await getVercelOnlyNonChatModels('embedding');
    expect(await getVercelOnlyNonChatModels('embedding')).toBe(first);

    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
    expect((await getVercelOnlyNonChatModels('embedding')).size).toBe(0);
  });

  it('finds nothing while the OpenRouter catalog is unavailable', async () => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
    expect((await getVercelOnlyNonChatModels('embedding')).size).toBe(0);
  });
});
