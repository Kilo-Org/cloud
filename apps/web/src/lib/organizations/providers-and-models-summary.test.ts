import { describe, test, expect } from '@jest/globals';
import {
  computeProviderSelectionsForSummaryCard,
  summarizeProvidersAndModels,
} from './providers-and-models-summary';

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

describe('summarizeProvidersAndModels', () => {
  test('builds compact provider counts with first-name-wins display names', () => {
    const summary = summarizeProvidersAndModels({
      snapshot: {
        providers: [
          { slug: 'OpenAI', displayName: 'OpenAI Preferred', models: [] },
          {
            slug: 'openai',
            displayName: 'OpenAI Legacy',
            models: [
              { slug: 'openai/gpt-4', endpoint: 'chat' },
              { slug: 'openai/disabled', endpoint: null },
            ],
          },
          {
            slug: 'anthropic',
            displayName: 'Anthropic',
            models: [{ slug: 'anthropic/claude-3-opus', endpoint: 'chat' }],
          },
        ],
      },
      availableModels: [
        { id: 'openai/gpt-4', inference_provider_ids: ['OpenAI'] },
        { id: 'openai/disabled', inference_provider_ids: ['openai'] },
        { id: 'anthropic/claude-3-opus:free', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(summary).toEqual({
      modelCount: 3,
      providers: [
        { slug: 'openai', displayName: 'OpenAI Preferred', modelCount: 1 },
        { slug: 'anthropic', displayName: 'Anthropic', modelCount: 1 },
      ],
      providersAvailable: true,
    });
  });

  test('returns the model count and unavailable providers when the snapshot is absent', () => {
    const summary = summarizeProvidersAndModels({
      snapshot: null,
      availableModels: [
        { id: 'openai/gpt-4', inference_provider_ids: ['openai'] },
        { id: 'anthropic/claude-3-opus', inference_provider_ids: ['anthropic'] },
      ],
    });

    expect(summary).toEqual({
      modelCount: 2,
      providers: [],
      providersAvailable: false,
    });
  });

  test('visits each snapshot model and available model a bounded number of times', () => {
    let endpointReads = 0;
    let snapshotModelSlugReads = 0;
    let availableModelIdReads = 0;
    let availableProviderReads = 0;

    const snapshot = {
      providers: [
        {
          slug: 'openai',
          displayName: 'OpenAI',
          models: [
            {
              get slug() {
                snapshotModelSlugReads += 1;
                return 'openai/gpt-4';
              },
              get endpoint() {
                endpointReads += 1;
                return 'chat';
              },
            },
            {
              get slug() {
                snapshotModelSlugReads += 1;
                return 'openai/gpt-4.1';
              },
              get endpoint() {
                endpointReads += 1;
                return 'chat';
              },
            },
          ],
        },
      ],
    };
    const availableModels = [
      {
        get id() {
          availableModelIdReads += 1;
          return 'openai/gpt-4';
        },
        get inference_provider_ids() {
          availableProviderReads += 1;
          return ['openai'];
        },
      },
      {
        get id() {
          availableModelIdReads += 1;
          return 'openai/gpt-4.1';
        },
        get inference_provider_ids() {
          availableProviderReads += 1;
          return ['openai'];
        },
      },
    ];

    const summary = summarizeProvidersAndModels({ snapshot, availableModels });

    expect(summary.providers).toEqual([{ slug: 'openai', displayName: 'OpenAI', modelCount: 2 }]);
    expect(endpointReads).toBe(2);
    expect(snapshotModelSlugReads).toBe(2);
    expect(availableProviderReads).toBe(2);
    expect(availableModelIdReads).toBe(2);
  });

  test('keeps an empty provider list available when the snapshot has no eligible rows', () => {
    const summary = summarizeProvidersAndModels({
      snapshot: {
        providers: [{ slug: 'openai', displayName: 'OpenAI', models: [{ slug: 'openai/gpt-4' }] }],
      },
      availableModels: [{ id: 'openai/gpt-4', inference_provider_ids: ['openai'] }],
    });

    expect(summary).toEqual({
      modelCount: 1,
      providers: [],
      providersAvailable: true,
    });
  });
});
