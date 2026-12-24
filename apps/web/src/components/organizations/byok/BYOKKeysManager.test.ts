import { afterAll, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { BYOKApiKeyResponse } from '@/lib/byok/types';
import { VERCEL_BYOK_PROVIDER_NAMES } from '@/lib/byok/provider-names';
import { BYOKKeysManager, getStructuredCredentialKind } from './BYOKKeysManager';
import { showKeyTestResult } from './ByokKeyTest';

type ListInput = { organizationId?: string };
type ReorderInput = ListInput & { keyIds: string[] };

const listKey = (input: ListInput) => ['byok', 'list', input];
const selectorListKey = ['model-selector-list'] as const;
let mockKeys: BYOKApiKeyResponse[] = [];
let mockByokPrivateProvidersEnabled = false;
let mockModelDetailQueries: boolean[] = [];
let mockPrivateProvidersEnabledQueries = 0;
let mockListError: unknown = undefined;
let mockListPending = false;
const mockReorder = jest.fn(async ({ keyIds }: ReorderInput) => {
  mockKeys = keyIds.map(id => {
    const key = mockKeys.find(key => key.id === id);
    if (!key) throw new Error(`Unknown key: ${id}`);
    return key;
  });
  return mockKeys;
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => {
    const mutation = {
      mutationOptions: (options: object) => ({ ...options, mutationFn: jest.fn() }),
    };
    return {
      byok: {
        list: {
          queryKey: listKey,
          queryOptions: (input: ListInput) => ({
            queryKey: listKey(input),
            queryFn: async () => {
              if (mockListPending) return await new Promise<BYOKApiKeyResponse[]>(() => {});
              if (mockListError) throw mockListError;
              return mockKeys;
            },
          }),
        },
        listModelDetails: {
          queryOptions: (input: { catalogMode?: boolean }) => ({
            queryKey: ['byok', 'models', input],
            queryFn: async () => {
              mockModelDetailQueries.push(!!input.catalogMode);
              return {};
            },
          }),
        },
        listPrivateProviderCatalogModelIds: {
          queryOptions: (input: object) => ({
            queryKey: ['byok', 'private-provider-catalog-models', input],
            queryFn: async () => [],
          }),
        },
        privateProvidersEnabled: {
          queryOptions: (input: ListInput) => ({
            queryKey: ['byok', 'private providers-enabled', input],
            queryFn: async () => {
              mockPrivateProvidersEnabledQueries += 1;
              return mockByokPrivateProvidersEnabled;
            },
          }),
        },
        previewRouting: { pathFilter: () => ({ queryKey: ['byok', 'previewRouting'] }) },
        create: mutation,
        update: mutation,
        delete: mutation,
        setEnabled: mutation,
        setCatalogMode: mutation,
        reorder: {
          mutationOptions: (options: object) => ({ ...options, mutationFn: mockReorder }),
        },
        testApiKey: mutation,
        testUnsavedApiKey: mutation,
        createPrivateProvider: mutation,
        updatePrivateProvider: mutation,
        listModelsFromPrivateProvider: mutation,
      },
      models: {
        selectorList: { pathKey: () => selectorListKey },
      },
    };
  },
}));

jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('@/components/ui/switch', () => ({ Switch: () => null }));
jest.mock('./BYOKRoutingPreview', () => ({ BYOKRoutingPreview: () => null }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

/**
 * How to put each installed DOM global back. React attributes an update with a
 * timer that reads `window`, and that timer can still be queued when a test
 * ends, so the DOM globals outlive every test of this file and are restored
 * once, after the last one.
 */
const domRestores: (() => void)[] = [];

afterAll(() => {
  for (const restore of domRestores.splice(0).reverse()) {
    restore();
  }
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (
    requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
    }
  ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  domRestores.push(() => previous.forEach((value, name) => (globals[name] = value)));
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return { container };
}

// The personal BYOK page renders the "Sign in with ChatGPT" connection card
// above this key list, and the Add Key dialog offers these entries. The pasted
// OpenAI key therefore names the credential it holds; nothing here may read as
// the same 'OpenAI' as the ChatGPT connection card.
describe('BYOKKeysManager provider names', () => {
  it('offers Cohere as a Vercel BYOK provider', () => {
    expect(VERCEL_BYOK_PROVIDER_NAMES.cohere).toBe('Cohere');
  });

  it('uses the current Novita AI and SpaceXSI provider names', () => {
    expect(VERCEL_BYOK_PROVIDER_NAMES.novita).toBe('Novita AI');
    expect(VERCEL_BYOK_PROVIDER_NAMES.xai).toBe('SpaceXSI');
  });

  it('names the pasted OpenAI entry for the credential it holds', () => {
    expect(VERCEL_BYOK_PROVIDER_NAMES.openai).toBe('OpenAI API key');
  });

  it('leaves no entry named exactly "OpenAI"', () => {
    expect(Object.values(VERCEL_BYOK_PROVIDER_NAMES)).not.toContain('OpenAI');
  });
});

describe('getStructuredCredentialKind', () => {
  it.each([
    ['azure', 'azure'],
    ['bedrock', 'bedrock'],
    ['vertex', 'vertex'],
  ] as const)('maps %s to %s JSON credentials', (providerId, kind) => {
    expect(getStructuredCredentialKind(providerId)).toBe(kind);
  });

  it.each(['anthropic', 'cohere', 'openai', 'mistral', ''])(
    'uses a single API key for %j',
    providerId => {
      expect(getStructuredCredentialKind(providerId)).toBeNull();
    }
  );
});

describe('BYOK key priorities', () => {
  let root: Root | undefined;
  let queryClient: QueryClient | undefined;

  afterEach(async () => {
    await act(async () => new Promise(resolve => setTimeout(resolve)));
    await act(async () => root?.unmount());
    root = undefined;
    queryClient?.clear();
    queryClient = undefined;
    mockReorder.mockClear();
    jest.mocked(toast.error).mockClear();
    mockByokPrivateProvidersEnabled = false;
    mockListError = undefined;
    mockListPending = false;
  });

  async function mount(organizationId?: string, providers = ['anthropic', 'openrouter']) {
    mockKeys = providers.map(provider_id => ({
      id: `${provider_id}-key`,
      provider_id,
      provider_name: provider_id,
      management_source: 'user',
      is_enabled: true,
      serve_catalog_models: false,
      supports_catalog_mode: false,
      can_change_catalog_mode: false,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      created_by: 'test-user',
      private_provider: null,
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient = client;
    client.setQueryData(listKey(organizationId ? { organizationId } : {}), mockKeys);
    client.setQueryData(
      ['byok', 'private providers-enabled', organizationId ? { organizationId } : {}],
      mockByokPrivateProvidersEnabled
    );
    const dom = installDom();
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BYOKKeysManager, { organizationId })
        )
      );
    });
    return dom.container;
  }

  it.each([undefined, 'test-org'])('shows priority controls for scope %s', async organizationId => {
    const container = await mount(organizationId);
    const up = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move Anthropic API key up"]'
    );
    const down = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move Anthropic API key down"]'
    );
    expect(up?.disabled).toBe(true);
    expect(down?.disabled).toBe(false);
    expect(up?.className).toContain('pointer-coarse:min-h-11');
    expect(up?.className).toContain('pointer-coarse:min-w-11');
    expect(up?.className).not.toContain('pointer-coarse:size-11');
    expect(container.textContent).toContain('1/1/2026');
    expect(
      container.textContent?.includes('This key order applies to all organization members.')
    ).toBe(!!organizationId);
  });

  it.each([undefined, 'test-org'])(
    'hides priority controls for one listed key in scope %s',
    async organizationId => {
      const container = await mount(organizationId, ['anthropic', 'openai-chatgpt']);
      expect(container.querySelector('button[aria-label^="Move "]')).toBeNull();
    }
  );

  it.each([undefined, 'test-org'])('saves reordered keys in scope %s', async organizationId => {
    const container = await mount(organizationId);
    const otherScope = listKey(organizationId ? {} : { organizationId: 'other-org' });
    const otherKeys = [{ id: 'untouched-key' }];
    queryClient?.setQueryData(otherScope, otherKeys);
    const down = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move Anthropic API key down"]'
    );
    if (!down) throw new Error('Priority control missing');

    await act(async () => down.click());

    expect(mockReorder.mock.calls[0]?.[0]).toEqual({
      ...(organizationId ? { organizationId } : {}),
      keyIds: ['openrouter-key', 'anthropic-key'],
    });
    expect(queryClient?.getQueryData(listKey(organizationId ? { organizationId } : {}))).toEqual(
      mockKeys
    );
    expect(queryClient?.getQueryData(otherScope)).toEqual(otherKeys);
  });

  it('invalidates the cached model selector list when saving key priority', async () => {
    const container = await mount('test-org');
    queryClient?.setQueryData(selectorListKey, { data: [] });
    expect(queryClient?.getQueryState(selectorListKey)?.isInvalidated).toBe(false);
    const down = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move Anthropic API key down"]'
    );
    if (!down) throw new Error('Priority control missing');

    await act(async () => down.click());
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(queryClient?.getQueryState(selectorListKey)?.isInvalidated).toBe(true);
  });

  it('restores the organization order when saving fails', async () => {
    const container = await mount('test-org');
    const previousKeys = [...mockKeys];
    mockReorder.mockRejectedValueOnce(new Error('Permission denied'));
    const down = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move Anthropic API key down"]'
    );
    if (!down) throw new Error('Priority control missing');

    await act(async () => down.click());

    expect(queryClient?.getQueryData(listKey({ organizationId: 'test-org' }))).toEqual(
      previousKeys
    );
    expect(toast.error).toHaveBeenCalledWith('Failed to save key priority: Permission denied');
  });

  it('lists a private provider whose saved settings do not read, with its actions', async () => {
    mockByokPrivateProvidersEnabled = true;
    const container = await mount('test-org', ['anthropic', 'private-a1b2c3d4e5']);
    expect(container.textContent).toContain('Private provider');
    const label = 'private-a1b2c3d4e5 private provider';
    expect(container.querySelector(`button[aria-label="Update ${label}"]`)).not.toBeNull();
    expect(container.querySelector(`button[aria-label="Delete ${label}"]`)).not.toBeNull();
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    'with BYOK private providers enabled %s, shows the Add private provider button: %s',
    async (enabled, shown) => {
      mockByokPrivateProvidersEnabled = enabled;
      const container = await mount('test-org');
      const buttons = [...container.querySelectorAll('button')];
      expect(buttons.some(button => button.textContent?.includes('Add private provider'))).toBe(
        shown
      );
    }
  );
});

describe('BYOK key test toasts', () => {
  const failed = { success: false, message: 'legacy sentence' };

  afterEach(() => {
    jest.mocked(toast.error).mockClear();
    jest.mocked(toast.success).mockClear();
  });

  it.each([
    [
      'names the provider that rejected the key',
      { ...failed, outcome: 'rejected' },
      'API key test failed: Anthropic rejected this API key. Check that the key is correct and has not been revoked.',
    ],
    [
      'keeps the provider sentence for a failure that has no other reason',
      { ...failed, outcome: 'failed', detail: 'upstream said 401' },
      'API key test failed: upstream said 401',
    ],
    [
      'drops the terminal colour codes a provider SDK puts in its sentence',
      {
        ...failed,
        outcome: 'failed',
        detail: '\u001b[1m\u001b[31mUnauthenticated request.\u001b[0m Check the key.',
      },
      'API key test failed: Unauthenticated request. Check the key.',
    ],
    [
      'names the provider whose id is gone from the catalog',
      { ...failed, outcome: 'unsupported-provider' },
      'Provider anthropic is no longer supported.',
    ],
  ] as const)('%s', (_behavior, result, message) => {
    showKeyTestResult(result, 'anthropic');
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it('reports a successful test with the provider and model that answered', () => {
    showKeyTestResult(
      {
        outcome: 'ok',
        provider: 'Anthropic',
        model: 'claude-sonnet-4',
        success: true,
        message: 'legacy',
      },
      'anthropic'
    );
    expect(toast.success).toHaveBeenCalledWith(
      'API key test success. Provider: Anthropic. Model: claude-sonnet-4.'
    );
  });
});

describe('BYOK key list states', () => {
  let root: Root | undefined;
  let queryClient: QueryClient | undefined;

  const flush = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

  beforeEach(() => {
    mockModelDetailQueries = [];
    mockPrivateProvidersEnabledQueries = 0;
  });

  afterEach(async () => {
    await flush();
    await act(async () => root?.unmount());
    root = undefined;
    queryClient?.clear();
    queryClient = undefined;
    mockKeys = [];
    mockListError = undefined;
    mockListPending = false;
    mockByokPrivateProvidersEnabled = false;
    mockModelDetailQueries = [];
    mockPrivateProvidersEnabledQueries = 0;
  });

  function sampleKey(provider_id = 'anthropic'): BYOKApiKeyResponse {
    return {
      id: `${provider_id}-key`,
      provider_id,
      provider_name: provider_id,
      management_source: 'user',
      is_enabled: true,
      serve_catalog_models: false,
      supports_catalog_mode: false,
      can_change_catalog_mode: false,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      created_by: 'test-user',
      private_provider: null,
    };
  }

  async function mount(useCache = true, props: { organizationId?: string } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient = client;
    const listInput = props.organizationId ? { organizationId: props.organizationId } : {};
    if (useCache) {
      client.setQueryData(listKey(listInput), mockKeys);
    }
    const dom = installDom();
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager, props))
      );
    });
    return dom.container;
  }

  function findButton(container: HTMLElement, label: string) {
    return [...container.querySelectorAll('button')].find(
      button => button.textContent?.trim() === label
    );
  }

  it('does not query model catalogs or private-provider state without consumers', async () => {
    mockKeys = [];
    const container = await mount();
    await flush();

    expect(mockModelDetailQueries).toEqual([]);
    expect(mockPrivateProvidersEnabledQueries).toBe(0);
    expect(container.textContent).toContain('No BYOK keys configured');
  });

  it.each<[string, Partial<BYOKApiKeyResponse>, boolean[]]>([
    ['provider-mode key', { provider_id: 'anthropic' }, [false]],
    ['catalog-mode key', { provider_id: 'anthropic', serve_catalog_models: true }, [true]],
    ['private provider key', { provider_id: 'private-a1b2c3d4e5' }, []],
    ['unsupported provider key', { provider_id: 'gmicloud' }, []],
  ])('queries only the model catalog consumed by a %s', async (_name, fields, expected) => {
    mockKeys = [{ ...sampleKey(), ...fields }];
    await mount();
    await flush();

    expect(mockModelDetailQueries).toEqual(expected);
    expect(mockPrivateProvidersEnabledQueries).toBe(0);
  });

  it('loads the private-provider state for an organization so managers keep private providers', async () => {
    mockByokPrivateProvidersEnabled = true;
    mockKeys = [];
    const container = await mount(true, {
      organizationId: '00000000-0000-4000-8000-000000000008',
    });
    await flush();

    expect(mockPrivateProvidersEnabledQueries).toBe(1);
    expect(findButton(container, 'Add private provider')).toBeDefined();
  });

  it('shows skeleton placeholders while the key list loads', async () => {
    mockListPending = true;
    const container = await mount(false);

    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('No BYOK keys configured');
  });

  it('shows a single Add Key primary action in the empty state', async () => {
    mockKeys = [];
    const container = await mount();

    expect(container.textContent).toContain('No BYOK keys configured');
    expect(container.textContent).not.toContain('Add Your First Key');
    expect(findButton(container, 'Add Key')).toBeDefined();
    expect(
      [...container.querySelectorAll('button')].filter(
        button => button.textContent?.trim() === 'Add Key'
      )
    ).toHaveLength(1);
  });

  it('retries a retryable load error and renders the keys after refetch succeeds', async () => {
    mockListError = new Error('Network request failed');
    const container = await mount(false);
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('We could not load your API keys.');
    const retry = findButton(container, 'Try again');
    if (!retry) throw new Error('Retry action missing');

    mockListError = undefined;
    mockKeys = [sampleKey()];
    await act(async () => {
      retry.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await flush();
    await flush();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Anthropic');
  });

  it.each([
    ['UNAUTHORIZED', 'Sign in again to view and manage your API keys.'],
    ['FORBIDDEN', 'You do not have permission to view and manage these API keys.'],
  ])('shows a non-retryable %s error without a retry action', async (code, message) => {
    mockListError = Object.assign(new Error('Request rejected'), { data: { code } });
    const container = await mount(false);
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(message);
    expect(findButton(container, 'Try again')).toBeUndefined();
  });

  it('gives key row actions a 44px touch target on coarse pointers', async () => {
    mockKeys = [sampleKey()];
    const container = await mount();

    for (const label of [
      'Test Anthropic API key',
      'Update Anthropic API key',
      'Delete Anthropic API key',
    ]) {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button?.className).toContain('pointer-coarse:min-h-11');
      expect(button?.className).toContain('pointer-coarse:min-w-11');
    }
  });
});
