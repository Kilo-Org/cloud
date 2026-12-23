import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BYOKKeysManager } from './BYOKKeysManager';

type Children = { children?: ReactNode };

let mockSelectProvider: (providerId: string) => void;
let mockInput: { value: string; type: string; onChange: (event: unknown) => void };
let mockSupportedModels: () => Promise<Record<string, unknown[]>>;
let mockCatalogModels: () => Promise<Record<string, unknown[]>>;
let mockListKeys: Record<string, unknown>[] = [];
let mockModelDetailsCalls: { catalogMode?: boolean }[] = [];
let mockPrivateProvidersEnabledCalls = 0;
const mockCreate = jest.fn(async (_input: object) => ({}));
const mockTestUnsaved = jest.fn(async (_input: object): Promise<object> => ({}));

jest.mock('@/lib/trpc/utils', () => {
  const query = (name: string, queryFn: (input: { catalogMode?: boolean }) => unknown) => ({
    queryKey: (input: object) => [name, input],
    queryOptions: (input: object) => ({
      queryKey: [name, input],
      queryFn: async () => queryFn(input),
    }),
  });
  const mutation = (mutationFn: (input: object) => Promise<unknown> = async () => ({})) => ({
    mutationOptions: (options?: object) => ({ ...options, mutationFn }),
  });
  const trpc = {
    byok: {
      list: query('list', () => mockListKeys),
      listModelDetails: {
        queryKey: (input: object) => ['models', input],
        queryOptions: (input: { catalogMode?: boolean }) => ({
          queryKey: ['models', input],
          queryFn: async () => {
            mockModelDetailsCalls.push(input);
            return input.catalogMode ? mockCatalogModels() : mockSupportedModels();
          },
        }),
      },
      listPrivateProviderCatalogModelIds: query('private-models', () => []),
      privateProvidersEnabled: {
        queryKey: (input: object) => ['private-enabled', input],
        queryOptions: (input: object) => ({
          queryKey: ['private-enabled', input],
          queryFn: async () => {
            mockPrivateProvidersEnabledCalls++;
            return false;
          },
        }),
      },
      previewRouting: { pathFilter: () => ({ queryKey: ['preview'] }) },
      create: mutation(input => mockCreate(input)),
      update: mutation(),
      delete: mutation(),
      setEnabled: mutation(),
      setCatalogMode: mutation(),
      reorder: mutation(),
      testApiKey: mutation(),
      testUnsavedApiKey: mutation(input => mockTestUnsaved(input)),
    },
  };
  return { useTRPC: () => trpc };
});

jest.mock('@/components/ui/dialog', () => {
  const { createElement: h } = jest.requireActual<typeof React>('react');
  const Pass = ({ children }: Children) => h('div', null, children);
  return {
    Dialog: ({ open, children }: Children & { open?: boolean }) =>
      open ? h('div', null, children) : null,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    DialogTrigger: Pass,
  };
});
jest.mock('@/components/ui/select', () => ({
  Select: ({ onValueChange }: { onValueChange: typeof mockSelectProvider }) => {
    mockSelectProvider = onValueChange;
    return null;
  },
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: typeof mockInput) => {
    mockInput = props;
    return null;
  },
}));
jest.mock('@/components/ui/switch', () => ({ Switch: () => null }));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('@/components/shared/usePreferredModels', () => ({ usePreferredModels: () => [] }));
jest.mock('./BYOKRoutingPreview', () => ({ BYOKRoutingPreview: () => null }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const TEST_OK = { outcome: 'ok', provider: 'p', model: 'm', success: true, message: '' };
const CATALOG_MODELS = {
  'opencode-go': [{ id: 'z-ai/glm', name: 'GLM', costTracking: false }],
};

describe('BYOK key dialog', () => {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;

  const flush = () => act(async () => new Promise(resolve => setTimeout(resolve, 5)));
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(el => el.textContent?.trim() === label);
  async function click(label: string) {
    const target = button(label);
    if (!target) throw new Error(`Button missing: ${label}`);
    await act(async () => target.click());
    await flush();
  }
  const selectProvider = (id: string) => act(async () => mockSelectProvider(id));
  const enterKey = (value: string) => act(async () => mockInput.onChange({ target: { value } }));

  beforeEach(async () => {
    mockSupportedModels = async () => ({
      'opencode-go': [{ id: 'opencode-go/glm', name: 'GLM', costTracking: false }],
    });
    mockCatalogModels = async () => CATALOG_MODELS;
    mockListKeys = [];
    mockModelDetailsCalls = [];
    mockPrivateProvidersEnabledCalls = 0;
    mockCreate.mockClear();
    mockTestUnsaved.mockReset().mockResolvedValue(TEST_OK);
    jest.mocked(toast.success).mockClear();
    const requireFromNext = createRequire(createRequire(__filename).resolve('next/package.json'));
    const { window, document } = (
      requireFromNext('linkedom') as {
        parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
      }
    ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.assign(globalThis, {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const element = document.getElementById('root');
    if (!element) throw new Error('React root missing');
    container = element;
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
  });

  async function openDialog() {
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    await click('Add Key');
  }

  it('loads no model catalogs on initial render and both when the Add Key dialog opens', async () => {
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    expect(mockModelDetailsCalls).toEqual([]);
    expect(mockPrivateProvidersEnabledCalls).toBe(0);
    await click('Add Key');
    expect(mockModelDetailsCalls.map(call => call.catalogMode).sort()).toEqual([false, true]);
    expect(mockPrivateProvidersEnabledCalls).toBe(0);
  });

  it('editing a catalog-mode key does not load provider-mode model details', async () => {
    mockListKeys = [
      {
        id: 'catalog-key',
        provider_id: 'opencode-go',
        provider_name: 'OpenCode Go',
        management_source: 'user',
        is_enabled: true,
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        created_by: 'user-1',
        private_provider: null,
      },
    ];
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    mockModelDetailsCalls = [];
    const update = container.querySelector<HTMLButtonElement>('button[aria-label^="Update "]');
    if (!update) throw new Error('Update button missing');
    await act(async () => update.click());
    await flush();
    expect(mockModelDetailsCalls.filter(call => call.catalogMode === false)).toEqual([]);
  });

  it('keeps Update and Test enabled when editing a catalog-mode key without provider models', async () => {
    mockListKeys = [
      {
        id: 'catalog-key',
        provider_id: 'opencode-go',
        provider_name: 'OpenCode Go',
        management_source: 'user',
        is_enabled: true,
        serve_catalog_models: true,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        created_by: 'user-1',
        private_provider: null,
      },
    ];
    mockSupportedModels = () => new Promise(() => {});
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    const update = container.querySelector<HTMLButtonElement>('button[aria-label^="Update "]');
    if (!update) throw new Error('Update button missing');
    await act(async () => update.click());
    await flush();
    await enterKey('secret');

    expect(mockModelDetailsCalls.filter(call => call.catalogMode === false)).toEqual([]);
    expect(container.textContent).not.toContain('Loading models…');
    expect(container.textContent).toContain('z-ai/glm');
    expect(button('Update')?.disabled).toBe(false);
    expect(button('Test key')?.disabled).toBe(false);
  });

  it('editing a provider-mode key whose provider does not support catalog mode skips catalog-mode model details', async () => {
    mockListKeys = [
      {
        id: 'provider-key',
        provider_id: 'opencode-go',
        provider_name: 'OpenCode Go',
        management_source: 'user',
        is_enabled: true,
        serve_catalog_models: false,
        supports_catalog_mode: false,
        can_change_catalog_mode: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        created_by: 'user-1',
        private_provider: null,
      },
    ];
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    expect(mockModelDetailsCalls).toEqual([{ catalogMode: false }]);
    mockModelDetailsCalls = [];
    const update = container.querySelector<HTMLButtonElement>('button[aria-label^="Update "]');
    if (!update) throw new Error('Update button missing');
    await act(async () => update.click());
    await flush();
    expect(mockModelDetailsCalls).toEqual([]);
  });

  it('editing a provider-mode key still loads catalog-mode model details', async () => {
    mockListKeys = [
      {
        id: 'provider-key',
        provider_id: 'opencode-go',
        provider_name: 'OpenCode Go',
        management_source: 'user',
        is_enabled: true,
        serve_catalog_models: false,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        created_by: 'user-1',
        private_provider: null,
      },
    ];
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
    expect(mockModelDetailsCalls).toEqual([{ catalogMode: false }]);
    mockModelDetailsCalls = [];
    const update = container.querySelector<HTMLButtonElement>('button[aria-label^="Update "]');
    if (!update) throw new Error('Update button missing');
    await act(async () => update.click());
    await flush();
    expect(mockModelDetailsCalls).toContainEqual({ catalogMode: true });
  });

  it('creates keys in catalog mode by default', async () => {
    await openDialog();
    await selectProvider('opencode-go');
    expect(container.textContent).toContain('z-ai/glm');
    await enterKey('secret');
    await click('Save');
    expect(mockCreate).toHaveBeenCalledWith({
      provider_id: 'opencode-go',
      api_key: 'secret',
      serve_catalog_models: true,
    });
  });

  it('clears the key when the provider changes', async () => {
    await openDialog();
    await selectProvider('openai');
    await enterKey('openai-secret');
    await click('Test key');
    expect(mockTestUnsaved).toHaveBeenCalledTimes(1);
    await selectProvider('openrouter');
    expect(mockInput).toMatchObject({ value: '', type: 'password' });
    expect(button('Test key')?.disabled).toBe(true);
  });

  it('drops the test result of a key that was replaced', async () => {
    let finish: (result: object) => void = () => {};
    mockTestUnsaved.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await openDialog();
    await selectProvider('openai');
    await enterKey('key-a');
    await click('Test key');
    await enterKey('key-b');
    await act(async () => finish(TEST_OK));
    await flush();
    expect(toast.success).not.toHaveBeenCalled();
    await click('Test key');
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('asks before saving outside catalog mode when the catalog models do not load', async () => {
    mockCatalogModels = async () => {
      throw new Error('unavailable');
    };
    await openDialog();
    await selectProvider('opencode-go');
    await enterKey('secret');
    expect(container.textContent).toContain('We could not load the Kilo catalog models');
    expect(button('Save')?.disabled).toBe(true);
    await click('Use provider model IDs');
    await click('Save');
    expect(mockCreate).toHaveBeenCalledWith({ provider_id: 'opencode-go', api_key: 'secret' });
  });

  it('uses catalog mode once a retry loads the catalog models', async () => {
    mockCatalogModels = async () => {
      throw new Error('unavailable');
    };
    await openDialog();
    await selectProvider('opencode-go');
    await enterKey('secret');
    mockCatalogModels = async () => CATALOG_MODELS;
    await click('Try again');
    await click('Save');
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ serve_catalog_models: true })
    );
  });

  it('saves keys of providers without catalog mode when the catalog models do not load', async () => {
    mockCatalogModels = async () => {
      throw new Error('unavailable');
    };
    await openDialog();
    await selectProvider('openai');
    await enterKey('secret');
    expect(button('Save')?.disabled).toBe(false);
  });

  it('shows a loading state and keeps Save and Test disabled while provider models load', async () => {
    let resolveModels: (models: Record<string, unknown[]>) => void = () => {};
    mockSupportedModels = () =>
      new Promise(resolve => {
        resolveModels = resolve;
      });
    await openDialog();
    await selectProvider('openai');
    await enterKey('secret');

    expect(container.textContent).toContain('Loading models…');
    expect(button('Save')?.disabled).toBe(true);
    expect(button('Test key')?.disabled).toBe(true);

    await act(async () =>
      resolveModels({
        openai: [{ id: 'openai/gpt-4o', name: 'GPT-4o', costTracking: false }],
      })
    );
    await flush();

    expect(container.textContent).not.toContain('Loading models…');
    expect(container.textContent).toContain('openai/gpt-4o');
    expect(button('Save')?.disabled).toBe(false);
    expect(button('Test key')?.disabled).toBe(false);
  });

  it('shows a retry state when provider models fail to load', async () => {
    mockSupportedModels = async () => {
      throw new Error('unavailable');
    };
    await openDialog();
    await selectProvider('openai');
    await enterKey('secret');

    expect(container.textContent).toContain('We could not load the provider models');
    expect(button('Save')?.disabled).toBe(true);
    expect(button('Test key')?.disabled).toBe(true);

    mockSupportedModels = async () => ({
      openai: [{ id: 'openai/gpt-4o', name: 'GPT-4o', costTracking: false }],
    });
    await click('Try again');

    expect(container.textContent).not.toContain('We could not load the provider models');
    expect(container.textContent).toContain('openai/gpt-4o');
    expect(button('Save')?.disabled).toBe(false);
  });
});
