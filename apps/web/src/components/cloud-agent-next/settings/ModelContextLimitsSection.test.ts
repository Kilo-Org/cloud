import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';

const MODEL = 'example/model';
const LARGE_MODEL = 'example/large';
const SMALL_MODEL = 'example/small';

const mockMutate =
  jest.fn<
    (
      input: { limits: Record<string, number> },
      options: { onError: (error: Error) => void }
    ) => void
  >();
const mockToastError = jest.fn();

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useSetModelContextLimitsMutation: () => ({ isPending: false, mutate: mockMutate }),
}));

type CatalogResponse =
  | { data: Array<{ id: string; name: string; context_length: number }> }
  | undefined;
let mockCatalog: CatalogResponse;
let mockCatalogFetching: boolean;
let mockCatalogError: Error | null;
const mockCatalogRefetch = jest.fn<() => Promise<void>>();
const mockModelSelectorListCalls: Array<{
  organizationId?: string;
  enabled?: boolean;
  audience?: string;
  cacheOptions?: { staleTime: number; gcTime: number };
}> = [];

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (
    organizationId: string | undefined,
    enabled = true,
    audience = 'member',
    cacheOptions?: { staleTime: number; gcTime: number }
  ) => {
    mockModelSelectorListCalls.push({ organizationId, enabled, audience, cacheOptions });
    return {
      data: mockCatalog,
      isLoading: false,
      isFetching: mockCatalogFetching,
      error: mockCatalogError,
      refetch: mockCatalogRefetch,
    };
  },
}));

jest.mock('@/components/shared/model-option', () => ({
  catalogModelToOption: jest.fn((model: { id: string; name: string }) => ({
    id: model.id,
    name: model.name,
  })),
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    models,
    onValueChange,
    onLoadModels,
    triggerAriaLabel,
    isLoading,
    error,
  }: {
    models: ModelOption[];
    onValueChange: (id: string) => void;
    onLoadModels?: () => void;
    triggerAriaLabel: string;
    isLoading?: boolean;
    error?: string;
  }) =>
    React.createElement(
      'div',
      {
        role: 'group',
        'aria-label': triggerAriaLabel,
        'data-loading': String(isLoading === true),
        'data-error': error ?? '',
      },
      onLoadModels
        ? React.createElement(
            'button',
            {
              type: 'button',
              'aria-label': `${triggerAriaLabel} load`,
              onClick: onLoadModels,
            },
            'Load models'
          )
        : null,
      models.map(({ id }) =>
        React.createElement(
          'button',
          { key: id, 'aria-label': `Add ${id}`, onClick: () => onValueChange(id) },
          id
        )
      )
    ),
}));

jest.mock('sonner', () => ({ toast: { error: mockToastError } }));

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('ModelContextLimitsSection', () => {
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCatalog = {
      data: [
        { id: MODEL, name: 'Example', context_length: 32_000 },
        { id: LARGE_MODEL, name: 'Large', context_length: 12_000_000 },
        { id: SMALL_MODEL, name: 'Small', context_length: 512 },
      ],
    };
    mockCatalogFetching = false;
    mockCatalogError = null;
    mockModelSelectorListCalls.length = 0;
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    restoreGlobals = () => void Object.assign(globalThis, previous);
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    React.act(() => root.unmount());
    restoreGlobals();
  });

  async function render(limits: Record<string, number> = {}) {
    const { ModelContextLimitsSection } = await import('./ModelContextLimitsSection');
    const settings: CloudAgentSettingsData = {
      canManage: true,
      contextAllocation: null,
      builtinAgents: {},
      modelContextLimits: limits,
      autoGit: { autoCommit: true, autoBranch: true },
      repositories: [],
      capabilities: null,
      capabilitiesByPlatform: { github: null, gitlab: null },
    };
    React.act(() => root.render(React.createElement(ModelContextLimitsSection, { settings })));
  }

  function input(): HTMLInputElement {
    const field = container.querySelector('input');
    if (!field) throw new Error('Model context limit input missing');
    return field;
  }

  function edit(value: string) {
    const field = input();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setValue) throw new Error('Input value setter missing');
    React.act(() => {
      setValue.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    React.act(() => {
      field.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
  }

  function click(selector: string) {
    const button = container.querySelector(selector);
    if (!button) throw new Error(`Control not found: ${selector}`);
    React.act(() => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  it('defers the model catalog until the add-model picker signals load intent', async () => {
    await render();

    expect(mockModelSelectorListCalls.at(-1)).toEqual({
      organizationId: undefined,
      enabled: false,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });

    click('[aria-label="Add a model context limit load"]');

    expect(mockModelSelectorListCalls.at(-1)).toEqual({
      organizationId: undefined,
      enabled: true,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });
  });

  it('enables the model catalog immediately when saved limits exist', async () => {
    await render({ [MODEL]: 30_000 });

    expect(mockModelSelectorListCalls.at(-1)).toEqual({
      organizationId: undefined,
      enabled: true,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });
  });

  it('maps the eligible catalog once when limits are edited', async () => {
    const { catalogModelToOption } = jest.requireMock('@/components/shared/model-option') as {
      catalogModelToOption: jest.Mock<(model: { id: string; name: string }) => ModelOption>;
    };
    const mapModel = jest.mocked(catalogModelToOption);
    await render({ [MODEL]: 30_000 });
    expect(mapModel).toHaveBeenCalledTimes(2);

    edit('31999');
    expect(mockMutate).toHaveBeenCalledTimes(1);

    click(`[aria-label="Remove context limit for ${MODEL}"]`);
    expect(mockMutate).toHaveBeenCalledTimes(2);
    expect(mapModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    [MODEL, 32_000],
    [LARGE_MODEL, 10_000_000],
  ])(
    'adds %s at the smaller of its context window and the global maximum',
    async (model, limit) => {
      await render();
      const picker = container.querySelector('[aria-label="Add a model context limit"]');
      expect(picker?.textContent).not.toContain(SMALL_MODEL);
      click(`[aria-label="Add ${model}"]`);
      expect(mockMutate).toHaveBeenCalledWith({ limits: { [model]: limit } }, expect.anything());
    }
  );

  it('keeps an invalid draft, describes the allowed range, and saves only the corrected value', async () => {
    await render({ [MODEL]: 30_000 });
    const field = input();
    const hintId = field.getAttribute('aria-describedby');
    expect(field.getAttribute('max')).toBe('32000');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId ?? '')?.textContent).toBe('1,000–32,000 tokens');

    edit('32001');
    expect(field.value).toBe('32001');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(hintId ?? '')?.textContent).toContain('Enter a whole number');
    expect(mockMutate).not.toHaveBeenCalled();

    edit('31999');
    expect(field.getAttribute('aria-invalid')).toBe('false');
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate).toHaveBeenCalledWith({ limits: { [MODEL]: 31_999 } }, expect.anything());
  });

  it('uses the global upper bound for a model no longer in the catalog', async () => {
    await render({ 'example/retired': 30_000 });
    expect(input().getAttribute('max')).toBe('10000000');
  });

  it('removes only the selected cap when the canonical settings prop updates', async () => {
    await render({ [MODEL]: 30_000, [LARGE_MODEL]: 100_000 });
    click(`[aria-label="Remove context limit for ${MODEL}"]`);
    expect(mockMutate).toHaveBeenCalledWith(
      { limits: { [LARGE_MODEL]: 100_000 } },
      expect.anything()
    );
    expect(container.querySelector(`[aria-label="Context limit for ${MODEL}"]`)).not.toBeNull();

    await render({ [LARGE_MODEL]: 100_000 });
    expect(container.querySelector(`[aria-label="Context limit for ${MODEL}"]`)).toBeNull();
  });

  it('adds a row only when the canonical settings prop updates', async () => {
    await render();
    click(`[aria-label="Add ${MODEL}"]`);
    expect(mockMutate).toHaveBeenCalledWith({ limits: { [MODEL]: 32_000 } }, expect.anything());
    expect(container.querySelector(`[aria-label="Context limit for ${MODEL}"]`)).toBeNull();

    await render({ [MODEL]: 32_000 });
    expect(container.querySelector(`[aria-label="Context limit for ${MODEL}"]`)).not.toBeNull();
  });

  it('hides the picker when all 50 slots are in use', async () => {
    await render(
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`example/model-${i}`, 1000]))
    );
    expect(container.querySelectorAll('input')).toHaveLength(50);
    expect(container.querySelector('[aria-label="Add a model context limit"]')).toBeNull();
  });

  it('shows loading immediately after picker intent and ignores cached catalog errors', async () => {
    const cachedError = new Error('cached catalog failure');
    mockCatalog = undefined;
    mockCatalogError = cachedError;
    await render();

    const picker = () => {
      const element = container.querySelector('[aria-label="Add a model context limit"]');
      if (!element) throw new Error('Picker missing');
      return element;
    };
    expect(picker().getAttribute('data-loading')).toBe('false');
    expect(picker().getAttribute('data-error')).toBe('');

    click('[aria-label="Add a model context limit load"]');

    expect(mockModelSelectorListCalls.at(-1)?.enabled).toBe(true);
    expect(mockCatalogRefetch).not.toHaveBeenCalled();
    expect(picker().getAttribute('data-loading')).toBe('true');
    expect(picker().getAttribute('data-error')).toBe('');

    mockCatalogError = new Error('catalog failed after intent');
    await render();

    expect(picker().getAttribute('data-loading')).toBe('false');
    expect(picker().getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );

    click('[aria-label="Add a model context limit load"]');
    await render();

    expect(mockCatalogRefetch).toHaveBeenCalledTimes(1);
    expect(picker().getAttribute('data-loading')).toBe('true');
    expect(picker().getAttribute('data-error')).toBe('');

    mockCatalogFetching = false;
    mockCatalogError = new Error('catalog failed after retry');
    await render();

    expect(picker().getAttribute('data-loading')).toBe('false');
    expect(picker().getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );
  });

  it('retries a failed mount-time catalog for saved limits after picker intent', async () => {
    mockCatalog = undefined;
    mockCatalogError = new Error('mount catalog failure');
    await render({ [MODEL]: 30_000 });

    const picker = () => {
      const element = container.querySelector('[aria-label="Add a model context limit"]');
      if (!element) throw new Error('Picker missing');
      return element;
    };
    expect(mockModelSelectorListCalls.at(-1)?.enabled).toBe(true);
    expect(picker().getAttribute('data-loading')).toBe('false');
    expect(picker().getAttribute('data-error')).toBe('');

    click('[aria-label="Add a model context limit load"]');

    expect(mockCatalogRefetch).toHaveBeenCalledTimes(1);
    expect(picker().getAttribute('data-loading')).toBe('true');
    expect(picker().getAttribute('data-error')).toBe('');

    mockCatalogFetching = false;
    mockCatalogError = new Error('mount catalog retry failure');
    await render({ [MODEL]: 30_000 });

    expect(picker().getAttribute('data-loading')).toBe('false');
    expect(picker().getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );
  });

  it('follows canonical settings updates and reports a rejected mutation', async () => {
    await render({ [MODEL]: 30_000 });
    edit('20000');
    expect(input().value).toBe('20000');
    const call = mockMutate.mock.calls[0];
    if (!call) throw new Error('No save attempted');

    await render({ [MODEL]: 20_000 });
    expect(input().value).toBe('20000');

    await render({ [MODEL]: 30_000 });
    React.act(() => {
      call[1].onError(new Error('Unable to save the limit'));
    });
    expect(input().value).toBe('30000');
    expect(mockToastError).toHaveBeenCalledWith('Unable to save the limit');
  });
});
