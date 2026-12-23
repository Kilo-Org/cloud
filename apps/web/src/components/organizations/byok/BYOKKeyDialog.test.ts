import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { BYOKApiKeyResponse } from '@/lib/byok/types';
import type * as ByokKeyNotesModule from './ByokKeyNotes';
import type * as ByokModelsModule from './ByokModels';
import { BYOKKeysManager } from './BYOKKeysManager';

type Children = { children?: ReactNode };

let mockSelectProvider: (providerId: string) => void;
let mockInput: { value: string; type: string; onChange: (event: unknown) => void };
let mockCatalogModels: () => Promise<Record<string, unknown[]>>;
const mockCreate = jest.fn(async (_input: object) => ({}));
const mockTestUnsaved = jest.fn(async (_input: object): Promise<object> => ({}));
let mockKeys: BYOKApiKeyResponse[] = [];

type RenderCounts = {
  routingPreview: number;
  byokModelsTable: number;
  keyModelsDialog: number;
  byokKeyNotes: number;
};

function readRenderCounts(): RenderCounts {
  const globals = globalThis as typeof globalThis & { __byokRenderCounts?: RenderCounts };
  return (globals.__byokRenderCounts ??= {
    routingPreview: 0,
    byokModelsTable: 0,
    keyModelsDialog: 0,
    byokKeyNotes: 0,
  });
}

jest.mock('./BYOKRoutingPreview', () => ({
  BYOKRoutingPreview: () => {
    const globals = globalThis as typeof globalThis & {
      __byokRenderCounts?: Record<string, number>;
    };
    const counts = (globals.__byokRenderCounts ??= {});
    counts.routingPreview = (counts.routingPreview ?? 0) + 1;
    return null;
  },
}));

jest.mock('./ByokKeyNotes', () => {
  const actual = jest.requireActual<typeof ByokKeyNotesModule>('./ByokKeyNotes');
  return {
    ...actual,
    ByokKeyNotes: (props: Parameters<typeof actual.ByokKeyNotes>[0]) => {
      const globals = globalThis as typeof globalThis & {
        __byokRenderCounts?: Record<string, number>;
      };
      const counts = (globals.__byokRenderCounts ??= {});
      counts.byokKeyNotes = (counts.byokKeyNotes ?? 0) + 1;
      return actual.ByokKeyNotes(props);
    },
  };
});

jest.mock('./ByokModels', () => {
  const actual = jest.requireActual<typeof ByokModelsModule>('./ByokModels');
  const bump = (name: keyof RenderCounts) => {
    const globals = globalThis as typeof globalThis & {
      __byokRenderCounts?: Record<string, number>;
    };
    const counts = (globals.__byokRenderCounts ??= {});
    counts[name] = (counts[name] ?? 0) + 1;
  };
  return {
    ...actual,
    ByokModelsTable: (props: Parameters<typeof actual.ByokModelsTable>[0]) => {
      bump('byokModelsTable');
      return actual.ByokModelsTable(props);
    },
    KeyModelsDialog: (props: Parameters<typeof actual.KeyModelsDialog>[0]) => {
      bump('keyModelsDialog');
      return actual.KeyModelsDialog(props);
    },
  };
});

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
      list: query('list', () => mockKeys),
      listModelDetails: query('models', ({ catalogMode }) =>
        catalogMode
          ? mockCatalogModels()
          : { 'opencode-go': [{ id: 'opencode-go/glm', name: 'GLM', costTracking: false }] }
      ),
      listPrivateProviderCatalogModelIds: query('private-models', () => []),
      privateProvidersEnabled: query('private-enabled', () => false),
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

  const sampleKey = (providerId: string): BYOKApiKeyResponse => ({
    id: `${providerId}-key`,
    provider_id: providerId,
    provider_name: providerId,
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: false,
    can_change_catalog_mode: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: 'test-user',
    private_provider: null,
  });

  beforeEach(async () => {
    mockKeys = [];
    const globals = globalThis as typeof globalThis & { __byokRenderCounts?: RenderCounts };
    globals.__byokRenderCounts = {
      routingPreview: 0,
      byokModelsTable: 0,
      keyModelsDialog: 0,
      byokKeyNotes: 0,
    };
    mockCatalogModels = async () => CATALOG_MODELS;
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

  it('keeps credential keystrokes from rerendering unrelated BYOK sections', async () => {
    mockKeys = [sampleKey('anthropic')];
    await openDialog();
    await selectProvider('opencode-go');
    await flush();

    const before = { ...readRenderCounts() };
    expect(before.routingPreview).toBeGreaterThan(0);
    expect(before.keyModelsDialog).toBeGreaterThan(0);
    expect(before.byokKeyNotes).toBeGreaterThan(0);
    expect(before.byokModelsTable).toBeGreaterThan(0);

    await enterKey('s');
    await enterKey('se');
    await enterKey('secret');

    const reveal = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reveal API key value"]'
    );
    expect(reveal).not.toBeNull();
    await act(async () => reveal?.click());

    expect(readRenderCounts()).toEqual(before);
  });
});
