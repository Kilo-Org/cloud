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
let mockSwitch: { onCheckedChange: (checked: boolean) => void };
let mockPicker: {
  models: { id: string }[];
  value?: string;
  isLoading?: boolean;
  onValueChange: (modelId: string) => void;
} | null = null;
let mockKeys: object[] = [];
let mockCatalogModels: () => Promise<Record<string, unknown[]>>;
let mockProviderModels: () => Promise<Record<string, unknown[]>>;
let mockModelDetailQueries: boolean[] = [];
let mockRoutingPreviewRenders = 0;
let mockListedKeyRowRenders = 0;
let mockModelsTableRenders = 0;
const mockCreate = jest.fn(async (_input: object) => ({}));
const mockTestUnsaved = jest.fn(async (_input: object): Promise<object> => ({}));
const mockTestStored = jest.fn(async (_input: object): Promise<object> => ({}));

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
      listModelDetails: {
        queryKey: (input: object) => ['models', input],
        queryOptions: (input: { catalogMode?: boolean }) => ({
          queryKey: ['models', input],
          queryFn: async () => {
            mockModelDetailQueries.push(!!input.catalogMode);
            return input.catalogMode ? mockCatalogModels() : mockProviderModels();
          },
        }),
      },
      listPrivateProviderCatalogModelIds: query('private-models', () => []),
      privateProvidersEnabled: query('private-enabled', () => false),
      previewRouting: { pathFilter: () => ({ queryKey: ['preview'] }) },
      create: mutation(input => mockCreate(input)),
      update: mutation(),
      delete: mutation(),
      setEnabled: mutation(),
      setCatalogMode: mutation(),
      reorder: mutation(),
      testApiKey: mutation(input => mockTestStored(input)),
      testUnsavedApiKey: mutation(input => mockTestUnsaved(input)),
    },
  };
  return { useTRPC: () => trpc };
});

jest.mock('@/components/ui/dialog', () => {
  const { createElement: h, createContext, useContext } = jest.requireActual<typeof React>('react');
  type DialogState = { open?: boolean; onOpenChange?: (open: boolean) => void };
  const State = createContext<DialogState>({});
  const Pass = ({ children }: Children) => h('div', null, children);
  return {
    Dialog: ({ children, ...state }: Children & DialogState) =>
      h(State.Provider, { value: state }, children),
    DialogContent: ({ children }: Children) =>
      useContext(State).open ? h('div', null, children) : null,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    DialogTrigger: ({ children }: Children) => {
      const { onOpenChange } = useContext(State);
      return h('div', { onClick: () => onOpenChange?.(true) }, children);
    },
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
jest.mock('@/components/ui/switch', () => ({
  Switch: (props: typeof mockSwitch) => {
    mockSwitch = props;
    return null;
  },
}));
jest.mock('@/components/shared/ModelCombobox', () => {
  const { useEffect } = jest.requireActual<typeof React>('react');
  return {
    ModelCombobox: (props: NonNullable<typeof mockPicker>) => {
      mockPicker = props;
      useEffect(() => () => void (mockPicker = null), []);
      return null;
    },
  };
});
jest.mock('./BYOKRoutingPreview', () => ({
  BYOKRoutingPreview: () => {
    mockRoutingPreviewRenders += 1;
    return null;
  },
}));
jest.mock('./ByokModels', () => {
  const { createElement: h, memo } = jest.requireActual<typeof React>('react');
  return {
    ByokModelsTable: memo(function MockByokModelsTable({ models }: { models: { id: string }[] }) {
      mockModelsTableRenders += 1;
      return h('div', null, models.map(model => model.id).join(' '));
    }),
    KeyModelsDialog: () => {
      mockListedKeyRowRenders += 1;
      return null;
    },
  };
});
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('@/components/shared/usePreferredModels', () => ({ usePreferredModels: () => [] }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const TEST_OK = { outcome: 'ok', provider: 'p', model: 'm', success: true, message: '' };
const model = (id: string, keyTest?: 'default' | 'supported') => ({
  id,
  name: id,
  costTracking: false,
  keyTest,
});
const CATALOG_MODELS = {
  'opencode-go': [model('z-ai/glm', 'default'), model('z-ai/glm-air', 'supported')],
};
const PROVIDER_MODELS = {
  'opencode-go': [model('opencode-go/glm', 'default')],
  openai: [
    model('openai/gpt', 'supported'),
    model('openai/gpt-nano', 'default'),
    model('openai/embedding'),
  ],
  openrouter: [model('openai/gpt-nano', 'default')],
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
  const selectProvider = async (id: string) => {
    await act(async () => mockSelectProvider(id));
    await flush();
  };
  const enterKey = (value: string) => act(async () => mockInput.onChange({ target: { value } }));

  beforeEach(async () => {
    mockKeys = [];
    mockPicker = null;
    mockCatalogModels = async () => CATALOG_MODELS;
    mockProviderModels = async () => PROVIDER_MODELS;
    mockModelDetailQueries = [];
    mockRoutingPreviewRenders = 0;
    mockListedKeyRowRenders = 0;
    mockModelsTableRenders = 0;
    mockCreate.mockClear();
    mockTestUnsaved.mockReset().mockResolvedValue(TEST_OK);
    mockTestStored.mockReset().mockResolvedValue(TEST_OK);
    jest.mocked(toast.success).mockClear();
    jest.mocked(toast.error).mockClear();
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

  async function render() {
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(BYOKKeysManager)))
    );
    await flush();
  }
  async function openDialog() {
    await render();
    await click('Add Key');
  }
  const pickModel = (id: string) => act(async () => mockPicker?.onValueChange(id));

  it('does not query model catalogs until a listed key or the dialog consumes them', async () => {
    await render();
    await flush();
    expect(mockModelDetailQueries).toEqual([]);

    await click('Add Key');
    await flush();
    expect(mockModelDetailQueries).toEqual([]);

    await selectProvider('openai');
    await flush();
    expect(mockModelDetailQueries).toEqual([false]);

    await selectProvider('opencode-go');
    await flush();
    expect(mockModelDetailQueries).toEqual([false, true]);

    await act(async () => mockSwitch.onCheckedChange(false));
    await flush();
    expect(mockModelDetailQueries).toEqual([false, true, false]);
    expect(mockPicker?.value).toBe('opencode-go/glm');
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

  it('does not rerender the manager, listed rows, routing preview, or model table on credential keystrokes', async () => {
    mockKeys = [
      {
        id: 'key-1',
        provider_id: 'openai',
        provider_name: 'OpenAI API key',
        management_source: 'user',
        is_enabled: true,
        serve_catalog_models: false,
        supports_catalog_mode: false,
        can_change_catalog_mode: false,
        created_at: '2026-01-01T00:00:00.000Z',
        private_provider: null,
      },
    ];
    await openDialog();
    await selectProvider('opencode-go');
    expect(mockRoutingPreviewRenders).toBeGreaterThan(0);
    expect(mockListedKeyRowRenders).toBeGreaterThan(0);
    expect(mockModelsTableRenders).toBeGreaterThan(0);
    const renders = {
      routingPreview: mockRoutingPreviewRenders,
      listedKeyRows: mockListedKeyRowRenders,
      modelsTable: mockModelsTableRenders,
    };
    await enterKey('s');
    await enterKey('se');
    await enterKey('secret');
    expect(mockInput.value).toBe('secret');
    expect({
      routingPreview: mockRoutingPreviewRenders,
      listedKeyRows: mockListedKeyRowRenders,
      modelsTable: mockModelsTableRenders,
    }).toEqual(renders);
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
    expect(mockPicker).toBeNull();
    await click('Use provider model IDs');
    expect(mockPicker?.isLoading).toBe(false);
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

  it('tests with the default model until the user picks one, without untestable models', async () => {
    await openDialog();
    await selectProvider('openai');
    await enterKey('secret');
    expect(mockPicker?.value).toBe('openai/gpt-nano');
    expect(mockPicker?.models.map(({ id }) => id)).toEqual(['openai/gpt', 'openai/gpt-nano']);
    await click('Test key');
    await pickModel('openai/gpt');
    await click('Test key');
    expect(mockTestUnsaved.mock.calls).toEqual([
      [{ provider_id: 'openai', api_key: 'secret', modelId: 'openai/gpt-nano' }],
      [{ provider_id: 'openai', api_key: 'secret', modelId: 'openai/gpt' }],
    ]);
    await selectProvider('openrouter');
    expect(mockPicker?.value).toBe('openai/gpt-nano');
  });

  it.each([
    ['another model is picked', () => pickModel('z-ai/glm-air')],
    ['the catalog mode changes', () => act(async () => mockSwitch.onCheckedChange(false))],
  ])('drops the test result when %s', async (_change, change) => {
    let finish: (result: object) => void = () => {};
    mockTestUnsaved.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await openDialog();
    await selectProvider('opencode-go');
    await enterKey('secret');
    await click('Test key');
    await change();
    await act(async () => finish(TEST_OK));
    await flush();
    expect(toast.success).not.toHaveBeenCalled();
    expect(button('Test key')?.disabled).toBe(false);
  });

  it('offers the models of the chosen catalog mode', async () => {
    await openDialog();
    await selectProvider('opencode-go');
    await pickModel('z-ai/glm-air');
    await act(async () => mockSwitch.onCheckedChange(false));
    await flush();
    expect(mockPicker?.value).toBe('opencode-go/glm');
  });

  it('explains why a key cannot be tested when its provider lists no models', async () => {
    await openDialog();
    await selectProvider('cohere');
    await enterKey('secret');
    expect(container.textContent).toContain('No models are listed for this provider');
    expect(mockPicker).toBeNull();
    expect(button('Test key')?.disabled).toBe(true);
    expect(button('Save')?.disabled).toBe(false);
  });

  it('offers a retry when the models do not load', async () => {
    mockProviderModels = async () => {
      throw new Error('unavailable');
    };
    await openDialog();
    await selectProvider('openai');
    await enterKey('secret');
    expect(container.textContent).toContain('We could not load the models of this provider.');
    expect(button('Test key')?.disabled).toBe(true);
    mockProviderModels = async () => PROVIDER_MODELS;
    await click('Try again');
    expect(mockPicker?.value).toBe('openai/gpt-nano');
    expect(button('Test key')?.disabled).toBe(false);
  });

  describe('stored keys', () => {
    const key = {
      id: 'key-1',
      provider_id: 'openai',
      provider_name: 'OpenAI API key',
      management_source: 'user',
      is_enabled: true,
      serve_catalog_models: false,
      supports_catalog_mode: false,
      can_change_catalog_mode: false,
      created_at: '2026-01-01T00:00:00.000Z',
      private_provider: null,
    };

    async function openTest(fields: object = {}) {
      mockKeys = [{ ...key, ...fields }];
      await render();
      const trigger = container.querySelector<HTMLButtonElement>('button[title="Test API key"]');
      if (!trigger) throw new Error('Test button missing');
      await act(async () => trigger.click());
    }

    it('tests with the picked model and closes once the key works', async () => {
      mockTestStored.mockResolvedValueOnce({ outcome: 'incomplete', success: false, message: '' });
      await openTest();
      expect(mockPicker?.value).toBe('openai/gpt-nano');
      await click('Test key');
      expect(toast.error).toHaveBeenCalledTimes(1);
      await pickModel('openai/gpt');
      await click('Test key');
      expect(mockTestStored.mock.calls).toEqual([
        [{ id: 'key-1', modelId: 'openai/gpt-nano' }],
        [{ id: 'key-1', modelId: 'openai/gpt' }],
      ]);
      expect(toast.success).toHaveBeenCalledTimes(1);
      expect(button('Test key')).toBeUndefined();
    });

    it('drops the result of a test with a model that is no longer picked', async () => {
      let finish: (result: object) => void = () => {};
      mockTestStored.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      await openTest();
      await click('Test key');
      await pickModel('openai/gpt');
      await act(async () => finish(TEST_OK));
      await flush();
      expect(toast.success).not.toHaveBeenCalled();
      expect(button('Test key')?.disabled).toBe(false);
    });

    it('offers catalog ids for a key in catalog mode', async () => {
      await openTest({ provider_id: 'opencode-go', serve_catalog_models: true });
      expect(mockPicker?.value).toBe('z-ai/glm');
    });

    it('does not query catalog models when updating a provider-mode key', async () => {
      mockKeys = [{ ...key, supports_catalog_mode: true }];
      await render();
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Update OpenAI API key"]'
      );
      if (!trigger) throw new Error('Update button missing');
      await act(async () => trigger.click());
      await flush();

      expect(mockModelDetailQueries).toEqual([false]);
    });

    it('tests a private provider with the model ids of its definition', async () => {
      const privateModel = { id: 'own-model', internal_id: 'x', name: 'Own model' };
      await openTest({
        provider_id: 'private-a1b2c3d4e5',
        private_provider: {
          name: 'Acme',
          type: 'standard',
          models: [privateModel, { ...privateModel, id: 'second' }],
        },
      });
      expect(mockPicker?.models.map(({ id }) => id)).toEqual(['own-model', 'second']);
      await click('Test key');
      expect(mockTestStored).toHaveBeenCalledWith({ id: 'key-1', modelId: 'own-model' });
    });

    it.each([
      ['gmicloud', 'This provider is no longer supported'],
      ['private-a1b2c3d4e5', 'The configuration of this private provider is not available'],
    ])('explains why a %s key cannot be tested, even without models', async (provider_id, text) => {
      mockProviderModels = async () => {
        throw new Error('unavailable');
      };
      await openTest({ provider_id });
      expect(container.textContent).toContain(text);
      expect(button('Try again')).toBeUndefined();
      expect(button('Test key')?.disabled).toBe(true);
    });
  });
});
