import { describe, test, expect } from '@jest/globals';
import { computeProviderSelectionsForSummaryCard } from './OrganizationProvidersAndModelsConfigurationCard';
import { computeProvidersAndModelsSummary } from '@/lib/organizations/providers-and-models-summary';

describe('computeProviderSelectionsForSummaryCard', () => {
  test('shows available models even when no provider allowlist has been saved', () => {
    const openRouterProviders = [
      {
        slug: 'anthropic',
        models: [
          { slug: 'anthropic/claude-3-opus', endpoint: 'chat' },
          { slug: 'anthropic/claude-3-sonnet', endpoint: 'chat' },
        ],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'anthropic/claude-3-opus', inference_provider_ids: ['anthropic'] },
        { id: 'anthropic/claude-3-sonnet', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(selections).toEqual([
      { slug: 'anthropic', models: ['anthropic/claude-3-opus', 'anthropic/claude-3-sonnet'] },
    ]);
  });

  test('shows no providers when the member has no available models', () => {
    const openRouterProviders = [
      {
        slug: 'anthropic',
        models: [{ slug: 'anthropic/claude-3-opus', endpoint: 'chat' }],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [],
    });

    expect(selections).toEqual([]);
  });

  test('a group provider grant does not admit other providers serving the same model', () => {
    const openRouterProviders = [
      {
        slug: 'anthropic',
        models: [{ slug: 'anthropic/claude', endpoint: 'chat' }],
      },
      {
        slug: 'amazon-bedrock',
        models: [{ slug: 'anthropic/claude', endpoint: 'chat' }],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [{ id: 'anthropic/claude', inference_provider_ids: ['anthropic'] }],
    });

    expect(selections).toEqual([
      {
        slug: 'anthropic',
        models: ['anthropic/claude'],
      },
    ]);
  });

  test('matches a mixed-case eligible provider slug to the catalog slug', () => {
    const openRouterProviders = [
      {
        slug: 'openai',
        models: [{ slug: 'openai/gpt-4', endpoint: 'chat' }],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [{ id: 'openai/gpt-4', inference_provider_ids: ['OpenAI'] }],
    });

    expect(selections).toEqual([
      {
        slug: 'openai',
        models: ['openai/gpt-4'],
      },
    ]);
  });

  test('applies provider eligibility per model rather than across the whole catalog', () => {
    const openRouterProviders = [
      {
        slug: 'anthropic',
        models: [
          { slug: 'anthropic/claude-3-opus', endpoint: 'chat' },
          { slug: 'anthropic/claude-3-sonnet', endpoint: 'chat' },
        ],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'anthropic/claude-3-opus', inference_provider_ids: ['amazon-bedrock'] },
        { id: 'anthropic/claude-3-sonnet', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(selections).toEqual([
      {
        slug: 'anthropic',
        models: ['anthropic/claude-3-sonnet'],
      },
    ]);
  });

  test('snapshot models Kilo does not offer are not listed under an allowed provider', () => {
    const openRouterProviders = [
      {
        slug: 'elevenlabs',
        models: [{ slug: 'elevenlabs/eleven-v3', endpoint: 'speech' }],
      },
      {
        slug: 'openai',
        models: [
          { slug: 'openai/gpt-4', endpoint: 'chat' },
          { slug: 'openai/text-embedding-3-small', endpoint: 'embeddings' },
        ],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'openai/gpt-4', inference_provider_ids: ['openai'] },
        { id: 'kilo-auto/balanced' },
      ],
    });

    expect(selections).toEqual([{ slug: 'openai', models: ['openai/gpt-4'] }]);
  });

  test('merges snapshot providers that normalize to the same slug', () => {
    const openRouterProviders = [
      {
        slug: 'deepinfra',
        models: [
          { slug: 'anthropic/claude', endpoint: 'chat' },
          { slug: 'openai/gpt-4', endpoint: 'chat' },
        ],
      },
      {
        slug: 'DeepInfra/turbo',
        models: [
          { slug: 'anthropic/claude', endpoint: 'chat' },
          { slug: 'meta/llama', endpoint: 'chat' },
        ],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'anthropic/claude', inference_provider_ids: ['deepinfra'] },
        { id: 'openai/gpt-4', inference_provider_ids: ['deepinfra'] },
        { id: 'meta/llama', inference_provider_ids: ['deepinfra'] },
      ],
    });

    expect(selections).toEqual([
      {
        slug: 'deepinfra',
        models: ['anthropic/claude', 'openai/gpt-4', 'meta/llama'],
      },
    ]);
  });

  test('lists an available model under every allowed provider that serves it', () => {
    const openRouterProviders = [
      { slug: 'anthropic', models: [{ slug: 'anthropic/claude-3-opus', endpoint: 'chat' }] },
      { slug: 'amazon-bedrock', models: [{ slug: 'anthropic/claude-3-opus', endpoint: 'chat' }] },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'anthropic/claude-3-opus', inference_provider_ids: ['anthropic', 'amazon-bedrock'] },
      ],
    });

    expect(selections).toEqual([
      { slug: 'anthropic', models: ['anthropic/claude-3-opus'] },
      { slug: 'amazon-bedrock', models: ['anthropic/claude-3-opus'] },
    ]);
  });

  test('matches available variant ids to the unsuffixed snapshot slug', () => {
    const openRouterProviders = [
      { slug: 'nvidia', models: [{ slug: 'nvidia/nemotron', endpoint: 'chat' }] },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [{ id: 'nvidia/nemotron:free', inference_provider_ids: ['nvidia'] }],
    });

    expect(selections).toEqual([{ slug: 'nvidia', models: ['nvidia/nemotron'] }]);
  });

  test('a model available only through a private key adds no public provider rows', () => {
    const openRouterProviders = [
      {
        slug: 'openai',
        models: [{ slug: 'openai/gpt-4', endpoint: 'chat' }],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [{ id: 'openai/gpt-4', inference_provider_ids: [] }],
    });

    expect(selections).toEqual([]);
  });

  test('models without endpoint are excluded', () => {
    const openRouterProviders = [
      {
        slug: 'anthropic',
        models: [
          { slug: 'anthropic/claude-3-opus', endpoint: 'chat' },
          { slug: 'anthropic/disabled-model' },
        ],
      },
    ];

    const selections = computeProviderSelectionsForSummaryCard({
      openRouterProviders,
      availableModels: [
        { id: 'anthropic/claude-3-opus', inference_provider_ids: ['anthropic'] },
        { id: 'anthropic/disabled-model', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(selections).toEqual([
      {
        slug: 'anthropic',
        models: ['anthropic/claude-3-opus'],
      },
    ]);
  });
});

describe('computeProvidersAndModelsSummary', () => {
  test('preserves modelCount and reports unavailable providers when the snapshot is absent', () => {
    const summary = computeProvidersAndModelsSummary({
      snapshot: null,
      availableModels: [
        { id: 'openai/gpt-4', inference_provider_ids: ['openai'] },
        { id: 'anthropic/claude', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(summary).toEqual({
      modelCount: 2,
      providersUnavailable: true,
      providers: [],
    });
  });

  test('returns compact provider summaries with endpoint filtering, normalization, and alphabetical display names', () => {
    const summary = computeProvidersAndModelsSummary({
      snapshot: {
        providers: [
          {
            slug: 'OpenAI',
            displayName: 'OpenAI',
            models: [
              { slug: 'openai/gpt-4', endpoint: 'chat' },
              { slug: 'openai/disabled', endpoint: null },
            ],
          },
          {
            slug: 'anthropic',
            displayName: 'Anthropic',
            models: [
              { slug: 'anthropic/claude', endpoint: 'chat' },
              { slug: 'anthropic/claude-3-haiku', endpoint: 'chat' },
            ],
          },
        ],
      },
      availableModels: [
        { id: 'openai/gpt-4:free', inference_provider_ids: ['OpenAI'] },
        { id: 'openai/disabled', inference_provider_ids: ['openai'] },
        { id: 'anthropic/claude', inference_provider_ids: ['anthropic'] },
        { id: 'private/model', inference_provider_ids: [] },
      ],
    });

    expect(summary).toEqual({
      modelCount: 4,
      providersUnavailable: false,
      providers: [
        { slug: 'anthropic', displayName: 'Anthropic', modelCount: 1 },
        { slug: 'openai', displayName: 'OpenAI', modelCount: 1 },
      ],
    });
  });

  test('emits each normalized provider slug once and unions its eligible models', () => {
    const summary = computeProvidersAndModelsSummary({
      snapshot: {
        providers: [
          {
            slug: 'deepinfra',
            displayName: 'DeepInfra',
            models: [{ slug: 'meta/llama', endpoint: 'chat' }],
          },
          {
            slug: 'DeepInfra/turbo',
            displayName: 'DeepInfra Turbo',
            models: [
              { slug: 'meta/llama', endpoint: 'chat' },
              { slug: 'openai/gpt-4', endpoint: 'chat' },
            ],
          },
        ],
      },
      availableModels: [
        { id: 'meta/llama', inference_provider_ids: ['deepinfra'] },
        { id: 'openai/gpt-4', inference_provider_ids: ['deepinfra'] },
      ],
    });

    expect(summary).toEqual({
      modelCount: 2,
      providersUnavailable: false,
      providers: [{ slug: 'deepinfra', displayName: 'DeepInfra', modelCount: 2 }],
    });
  });
});
