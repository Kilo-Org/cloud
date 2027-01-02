import { afterEach, beforeAll, beforeEach, describe, test, expect, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type * as OrganizationProvidersAndModelsConfigurationCardModule from './OrganizationProvidersAndModelsConfigurationCard';
import { computeProvidersAndModelsSummary } from '@/lib/organizations/providers-and-models-summary';

const mockSummaryState = {
  data: undefined as
    | { providers?: unknown[]; modelCount?: number; providersUnavailable?: boolean }
    | undefined,
  isLoading: false,
  isError: true,
  isFetching: false,
  refetch: jest.fn<() => Promise<unknown>>(async () => ({})),
};
const mockOrganizationState = {
  data: { settings: { default_model: 'openai/gpt-5.2' } },
  isLoading: false,
  error: null,
  refetch: jest.fn<() => Promise<unknown>>(async () => ({})),
};

let computeProviderSelectionsForSummaryCard: typeof OrganizationProvidersAndModelsConfigurationCardModule.computeProviderSelectionsForSummaryCard;
let OrganizationProvidersAndModelsConfigurationCard: typeof OrganizationProvidersAndModelsConfigurationCardModule.OrganizationProvidersAndModelsConfigurationCard;

beforeAll(async () => {
  ({ computeProviderSelectionsForSummaryCard, OrganizationProvidersAndModelsConfigurationCard } =
    await import('./OrganizationProvidersAndModelsConfigurationCard'));
});

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => mockOrganizationState,
  useOrganizationProvidersAndModelsSummary: () => mockSummaryState,
}));
jest.mock('@/components/ui/card', () => {
  const block = (tag: string) =>
    function Block({ children, ...props }: Record<string, unknown> & { children?: unknown }) {
      return createElement(tag, props, children as React.ReactNode);
    };
  return {
    Card: block('div'),
    CardContent: block('div'),
    CardDescription: block('p'),
    CardHeader: block('div'),
    CardTitle: block('div'),
  };
});
jest.mock('@/components/ui/card.client', () => ({
  CardLinkFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));
jest.mock('@/components/LoadingCard', () => ({
  LoadingCard: ({ title, description }: { title: string; description?: string }) =>
    createElement(
      'div',
      { 'data-testid': 'loading-card', 'data-title': title },
      createElement('h3', null, title),
      description ? createElement('p', null, description) : null
    ),
}));
jest.mock('@/components/ErrorCard', () => ({ ErrorCard: () => null }));
jest.mock('@/components/models/CondensedProviderAndModelsList', () => ({
  CondensedProviderAndModelsList: () => null,
}));
jest.mock('./providers-and-models/DefaultModelDialog', () => ({
  DefaultModelDialog: () => null,
}));
jest.mock('./providers-and-models/AvailableModelsDialog', () => ({
  AvailableModelsDialog: () => null,
}));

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

function withDom(
  run: (container: HTMLElement, root: ReturnType<typeof createRoot>) => Promise<void>
) {
  const { parseHTML } = createRequire(import.meta.url)('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as { window: unknown }).window = win;
  (globalThis as { document: unknown }).document = doc;
  (globalThis as { React?: typeof React }).React = React;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container);
  return Promise.resolve()
    .then(() => run(container, root))
    .finally(async () => {
      await act(async () => {
        root.unmount();
      });
      (globalThis as { window: unknown }).window = prevWindow;
      (globalThis as { document: unknown }).document = prevDocument;
    });
}

describe('OrganizationProvidersAndModelsConfigurationCard error recovery', () => {
  beforeEach(() => {
    mockSummaryState.data = undefined;
    mockSummaryState.isLoading = false;
    mockSummaryState.isError = true;
    mockSummaryState.isFetching = false;
    mockSummaryState.refetch.mockReset();
    mockSummaryState.refetch.mockResolvedValue({});
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('renders a Retry button when the summary fails and refetches it on click', async () => {
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(
          createElement(OrganizationProvidersAndModelsConfigurationCard, {
            organizationId: '00000000-0000-4000-8000-000000000001',
            readonly: false,
          })
        );
      });
      expect(container.textContent).toContain('Could not load available models');
      const retry = [...container.querySelectorAll('button')].find(button =>
        button.textContent?.includes('Retry')
      );
      expect(retry).toBeDefined();
      await act(async () => {
        retry?.click();
      });
      expect(mockSummaryState.refetch).toHaveBeenCalledTimes(1);
    });
  });

  test('disables Retry while the summary is refetching', async () => {
    mockSummaryState.isFetching = true;
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(
          createElement(OrganizationProvidersAndModelsConfigurationCard, {
            organizationId: '00000000-0000-4000-8000-000000000001',
            readonly: false,
          })
        );
      });
      const retry = [...container.querySelectorAll('button')].find(button =>
        button.textContent?.includes('Retry')
      ) as HTMLButtonElement | undefined;
      expect(retry?.disabled).toBe(true);
    });
  });

  test('renders provider and model counts when the summary loads', async () => {
    mockSummaryState.isError = false;
    mockSummaryState.data = {
      providers: [{ slug: 'anthropic', displayName: 'Anthropic', modelCount: 2 }],
      modelCount: 2,
      providersUnavailable: false,
    };
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(
          createElement(OrganizationProvidersAndModelsConfigurationCard, {
            organizationId: '00000000-0000-4000-8000-000000000001',
            readonly: true,
          })
        );
      });
      expect(container.textContent).toContain('1 provider and');
      expect(container.textContent).toContain('2 models');
      expect(container.textContent).not.toContain('Could not load available models');
    });
  });

  test('renders the Providers and models heading while loading', async () => {
    mockSummaryState.isLoading = true;
    mockSummaryState.isError = false;
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(
          createElement(OrganizationProvidersAndModelsConfigurationCard, {
            organizationId: '00000000-0000-4000-8000-000000000001',
            readonly: false,
          })
        );
      });
      const loadingCard = container.querySelector('[data-testid="loading-card"]');
      expect(loadingCard?.getAttribute('data-title')).toBe('Providers and models');
      expect(container.textContent).toContain('Providers and models');
      expect(container.textContent).toContain('Loading providers and models...');
    });
  });
});
