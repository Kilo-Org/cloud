import { afterEach, beforeEach, describe, expect, it, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  useOrganizationProvidersAndModelsSummary,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import type * as OrganizationsHooks from '@/app/api/organizations/hooks';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';
import {
  OrganizationProvidersAndModelsConfigurationCard,
  computeProviderSelectionsForSummaryCard,
} from './OrganizationProvidersAndModelsConfigurationCard';
import { computeProvidersAndModelsSummary } from '@/lib/organizations/providers-and-models-summary';

const mockUseQuery = jest.fn();
const mockUseTRPC = jest.fn();

jest.mock('@/app/api/organizations/hooks');
jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: jest.fn(),
  useQueryClient: jest.fn(),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockUseTRPC(),
}));
jest.mock('./providers-and-models/DefaultModelDialog', () => ({
  DefaultModelDialog: () => null,
}));
jest.mock('./providers-and-models/AvailableModelsDialog', () => ({
  AvailableModelsDialog: () => null,
}));
jest.mock('@/components/ui/card.client', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    CardLinkFooter: ({ href, children }: { href: string; children?: React.ReactNode }) =>
      ReactActual.createElement('a', { href }, children),
  };
});
jest.mock('@/components/models/CondensedProviderAndModelsList', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    CondensedProviderAndModelsList: ({ defaultModel }: { defaultModel?: string }) =>
      defaultModel
        ? ReactActual.createElement('div', null, `Default model: ${defaultModel}`)
        : null,
  };
});

Object.assign(globalThis, { React });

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

describe('OrganizationProvidersAndModelsConfigurationCard retry recovery', () => {
  const mockOrganizationQuery = jest.mocked(useOrganizationWithMembers);
  const mockSummaryQuery = jest.mocked(useOrganizationProvidersAndModelsSummary);
  let mounted: { root: Root; cleanup: () => void } | undefined;

  function organizationResult() {
    return {
      data: { settings: { default_model: 'openai/gpt-5.2' } },
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    } as never;
  }

  function summaryResult(overrides: Record<string, unknown> = {}) {
    return {
      data: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: jest.fn(),
      ...overrides,
    } as never;
  }

  function renderCard() {
    return renderToStaticMarkup(
      createElement(OrganizationProvidersAndModelsConfigurationCard, {
        organizationId: 'org_123',
        readonly: false,
      })
    );
  }

  type LinkedomModule = {
    parseHTML: (html: string) => { window: Record<string, any>; document: Document };
  };

  function installDom(): { container: HTMLElement; cleanup: () => void } {
    const requireFromHere = createRequire(__filename);
    let linkedom: LinkedomModule;
    try {
      linkedom = requireFromHere('linkedom') as LinkedomModule;
    } catch {
      linkedom = requireFromHere(
        '../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as LinkedomModule;
    }

    const { window, document } = linkedom.parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const installed = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Text: window.Text,
      Comment: window.Comment,
      DocumentFragment: window.DocumentFragment,
      Document: window.Document,
      SVGElement: window.SVGElement,
      Event: window.Event,
      CustomEvent: window.CustomEvent,
      navigator: window.navigator,
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const saved = Object.keys(installed).map(
      name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
    );
    Object.assign(globalThis, installed);

    const container = document.getElementById('root');
    if (!container) throw new Error('linkedom root missing');
    return {
      container: container as HTMLElement,
      cleanup: () => {
        for (const [name, descriptor] of saved) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor);
          else Reflect.deleteProperty(globalThis, name);
        }
      },
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockOrganizationQuery.mockReturnValue(organizationResult());
  });

  afterEach(() => {
    if (mounted) {
      const { root, cleanup } = mounted;
      mounted = undefined;
      act(() => root.unmount());
      cleanup();
    }
  });

  it('shows a retry action when the summary fails to load and refetches on click', () => {
    const refetch = jest.fn();
    mockSummaryQuery.mockReturnValue(summaryResult({ isError: true, refetch }));

    const html = renderCard();

    expect(html).toContain('Could not load available models');
    expect(html).toContain('Retry');
    expect(html).toContain('Default model: openai/gpt-5.2');
    expect(html).toContain('href="/organizations/org_123/providers-and-models"');

    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => {
      root.render(
        createElement(OrganizationProvidersAndModelsConfigurationCard, {
          organizationId: 'org_123',
          readonly: false,
        })
      );
    });

    const retryButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Retry')
    );
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton?.dispatchEvent(
        new (globalThis as { Event: typeof Event }).Event('click', { bubbles: true })
      );
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('disables the retry action and shows retrying while a refetch is in flight', () => {
    mockSummaryQuery.mockReturnValue(summaryResult({ isError: true, isFetching: true }));

    const html = renderCard();

    expect(html).toContain('Could not load available models');
    expect(html).toContain('Retrying…');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*Retrying….*<\/button>/);
  });

  it('offers a retry action when the available models count loads but providers fail', () => {
    const refetch = jest.fn();
    mockSummaryQuery.mockReturnValue(
      summaryResult({
        data: { modelCount: 3, providers: [], providersUnavailable: true },
        isError: true,
        refetch,
      })
    );

    const html = renderCard();

    expect(html).toContain('Could not load providers.');
    expect(html).toContain('3 models');
    expect(html).toContain('Retry');
  });

  it('isolates the summary query from batching and retries only transient failures', () => {
    const queryOptions = jest.fn((input: unknown, options: unknown) => ({ input, options }));
    mockUseTRPC.mockReturnValue({
      organizations: {
        settings: {
          getProvidersAndModelsSummary: { queryOptions },
        },
      },
    });
    mockUseQuery.mockReturnValue({});

    const actualHook = jest.requireActual<typeof OrganizationsHooks>(
      '@/app/api/organizations/hooks'
    ).useOrganizationProvidersAndModelsSummary;
    actualHook('org_123', { enabled: false });

    expect(queryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      expect.objectContaining({
        enabled: false,
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      })
    );
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
  });
});
