import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';

const AVAILABLE_MODEL = 'example/available-model';
const DATED_CLAUDE_MODEL = 'example/claude-sonnet-4-29991231';
const RETIRED_EXPLORE_MODEL = 'example/retired-explore-model';
const RETIRED_COMPACTION_MODEL = 'example/retired-compaction-model';

type AgentSettings = CloudAgentSettingsData['builtinAgents'];
type CatalogModel = {
  id: string;
  name: string;
  opencode?: { ai_sdk_provider?: string; reasoning_options?: unknown[] };
};
type CatalogResponse = { data: CatalogModel[] } | undefined;

let mockCatalog: CatalogResponse;
let mockCatalogLoading: boolean;
let mockCatalogFetching: boolean;
let mockCatalogError: Error | null;

const mockMutate = jest.fn<(input: { agents: AgentSettings }, options: unknown) => void>();
const mockCatalogRefetch = jest.fn<() => Promise<void>>();
const mockToastError = jest.fn();
const mockModelSelectorListCalls: Array<{
  organizationId?: string;
  enabled?: boolean;
  audience?: string;
  cacheOptions?: { staleTime: number; gcTime: number };
}> = [];

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useSetBuiltinAgentsMutation: () => ({ isPending: false, mutate: mockMutate }),
}));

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
      isLoading: mockCatalogLoading,
      isFetching: mockCatalogFetching,
      error: mockCatalogError,
      refetch: mockCatalogRefetch,
    };
  },
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    models,
    value,
    onValueChange,
    onLoadModels,
    triggerAriaLabel,
    isLoading,
    error,
  }: {
    models: ModelOption[];
    value?: string;
    onValueChange: (id: string) => void;
    onLoadModels?: () => void;
    triggerAriaLabel: string;
    isLoading?: boolean;
    error?: string;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': triggerAriaLabel,
        'data-value': value ?? '',
        'data-loading': String(isLoading === true),
        'data-error': error ?? '',
      },
      onLoadModels
        ? React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': `${triggerAriaLabel}-load`,
              onClick: onLoadModels,
            },
            'Load models'
          )
        : null,
      models.map(model =>
        React.createElement(
          'button',
          {
            key: model.id,
            type: 'button',
            'data-model': model.id,
            'data-unavailable': String(model.unavailable === true),
            onClick: () => onValueChange(model.id),
          },
          model.name
        )
      )
    ),
}));

jest.mock('@/components/shared/VariantCombobox', () => ({
  VariantCombobox: () => null,
}));

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
  TooltipContent: () => null,
}));

jest.mock('sonner', () => ({ toast: { error: mockToastError } }));

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('BuiltinAgentsSection background model availability', () => {
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockModelSelectorListCalls.length = 0;
    mockCatalog = { data: [{ id: AVAILABLE_MODEL, name: 'Available model' }] };
    mockCatalogLoading = false;
    mockCatalogFetching = false;
    mockCatalogError = null;
    mockCatalogRefetch.mockImplementation(() => {
      mockCatalogFetching = true;
      return Promise.resolve();
    });
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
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

  async function render(builtinAgents: AgentSettings) {
    const { BuiltinAgentsSection } = await import('./BuiltinAgentsSection');
    const settings: CloudAgentSettingsData = {
      canManage: true,
      contextAllocation: null,
      builtinAgents,
      modelContextLimits: {},
      autoGit: { autoCommit: true, autoBranch: true },
      repositories: [],
      capabilities: null,
      capabilitiesByPlatform: { github: null, gitlab: null },
    };
    React.act(() => root.render(React.createElement(BuiltinAgentsSection, { settings })));
  }

  function subagentRow(agentName: string): HTMLElement {
    const section = container.querySelector('section[aria-labelledby="background-models-heading"]');
    const list = section?.querySelector('.divide-y');
    const row = Array.from(list?.children ?? []).find(child =>
      child.textContent?.includes(agentName)
    );
    if (!(row instanceof HTMLElement)) throw new Error(`Missing ${agentName} row`);
    return row;
  }

  function combobox(agentName: string): HTMLElement {
    const element = subagentRow(agentName).querySelector(`[data-testid="Model for ${agentName}"]`);
    if (!(element instanceof HTMLElement)) throw new Error(`Missing ${agentName} model picker`);
    return element;
  }

  function unavailableBadge(agentName: string): Element | null {
    return subagentRow(agentName).querySelector('[data-slot="badge"]');
  }

  function click(selector: string) {
    const element = container.querySelector(selector);
    if (!element) throw new Error(`Control not found: ${selector}`);
    React.act(() => {
      element.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  function clickMode(name: string) {
    const button = Array.from(container.querySelectorAll('button')).find(
      element => element.textContent?.trim() === name
    );
    if (!button) throw new Error(`Mode not found: ${name}`);
    React.act(() => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  it('defers the model catalog until a background picker is used and bounds its cache', async () => {
    await render({});

    const initialCall = mockModelSelectorListCalls.at(-1);
    expect(initialCall).toEqual({
      organizationId: undefined,
      enabled: false,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });
    expect(combobox('Explore').querySelector(`[data-model="${AVAILABLE_MODEL}"]`)).toBeNull();

    click('[data-testid="Model for Explore-load"]');

    const requestedCall = mockModelSelectorListCalls.at(-1);
    expect(requestedCall).toEqual({
      organizationId: undefined,
      enabled: true,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });
    expect(combobox('Explore').querySelector(`[data-model="${AVAILABLE_MODEL}"]`)).not.toBeNull();
  });

  it('enables the model catalog immediately when a background model override is saved', async () => {
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(mockModelSelectorListCalls.at(-1)).toEqual({
      organizationId: undefined,
      enabled: true,
      audience: 'member',
      cacheOptions: {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      },
    });
    expect(unavailableBadge('Explore')?.textContent).toBe('Unavailable');
  });

  it('marks a saved model missing from the catalog as unavailable and resets it', async () => {
    await render({
      explore: { model: RETIRED_EXPLORE_MODEL, variant: 'high' },
      compaction: { model: RETIRED_COMPACTION_MODEL },
    });

    expect(unavailableBadge('Explore')?.textContent).toBe('Unavailable');
    expect(unavailableBadge('Compaction')?.textContent).toBe('Unavailable');
    expect(combobox('Explore').getAttribute('data-value')).toBe(RETIRED_EXPLORE_MODEL);
    expect(combobox('Compaction').getAttribute('data-value')).toBe(RETIRED_COMPACTION_MODEL);
    expect(
      combobox('Explore')
        .querySelector(`[data-model="${RETIRED_EXPLORE_MODEL}"]`)
        ?.getAttribute('data-unavailable')
    ).toBe('true');

    click('[aria-label="Use session model for Explore"]');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: { compaction: { model: RETIRED_COMPACTION_MODEL } },
    });
    expect(unavailableBadge('Explore')).toBeNull();
    expect(combobox('Explore').getAttribute('data-value')).toBe('');
    expect(unavailableBadge('Compaction')?.textContent).toBe('Unavailable');
  });

  it('keeps a stale saved model when an unrelated setting is saved', async () => {
    await render({
      explore: { model: RETIRED_EXPLORE_MODEL, variant: 'high' },
      compaction: { model: RETIRED_COMPACTION_MODEL },
    });

    clickMode('Plan');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: {
        compaction: { model: RETIRED_COMPACTION_MODEL },
        explore: { model: RETIRED_EXPLORE_MODEL, variant: 'high' },
        plan: { disable: true },
      },
    });
    expect(unavailableBadge('Explore')?.textContent).toBe('Unavailable');
  });

  it('migrates a stored v1 instant variant to none when the model offers it', async () => {
    mockCatalog = {
      data: [
        {
          id: AVAILABLE_MODEL,
          name: 'Available model',
          opencode: { ai_sdk_provider: 'openrouter', reasoning_options: [{ type: 'toggle' }] },
        },
      ],
    };
    await render({ explore: { model: AVAILABLE_MODEL, variant: 'instant' } });

    clickMode('Plan');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: { explore: { model: AVAILABLE_MODEL, variant: 'none' }, plan: { disable: true } },
    });
  });

  it('drops a stored variant the model does not list', async () => {
    mockCatalog = {
      data: [
        {
          id: AVAILABLE_MODEL,
          name: 'Available model',
          opencode: { ai_sdk_provider: 'anthropic', reasoning_options: [] },
        },
      ],
    };
    await render({ explore: { model: AVAILABLE_MODEL, variant: 'thinking' } });

    clickMode('Plan');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: { explore: { model: AVAILABLE_MODEL }, plan: { disable: true } },
    });
  });

  it('keeps a stored variant the model lists for a dated Claude id', async () => {
    mockCatalog = {
      data: [
        {
          id: DATED_CLAUDE_MODEL,
          name: 'Dated Claude model',
          opencode: {
            ai_sdk_provider: 'anthropic',
            reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
          },
        },
      ],
    };
    await render({ explore: { model: DATED_CLAUDE_MODEL, variant: 'low' } });

    clickMode('Plan');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: { explore: { model: DATED_CLAUDE_MODEL, variant: 'low' }, plan: { disable: true } },
    });
  });

  it('leaves rows unchanged for a saved model the catalog still lists', async () => {
    await render({ explore: { model: AVAILABLE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
    expect(combobox('Explore').getAttribute('data-value')).toBe(AVAILABLE_MODEL);
    expect(
      combobox('Explore')
        .querySelector(`[data-model="${AVAILABLE_MODEL}"]`)
        ?.getAttribute('data-unavailable')
    ).toBe('false');
    expect(container.querySelector('[aria-label="Use session model for Explore"]')).not.toBeNull();
  });

  it('does not mark a saved model unavailable while the catalog loads or fails', async () => {
    mockCatalog = undefined;
    mockCatalogLoading = true;
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
    expect(combobox('Explore').getAttribute('data-value')).toBe(RETIRED_EXPLORE_MODEL);
    const loadingOption = combobox('Explore').querySelector(
      `[data-model="${RETIRED_EXPLORE_MODEL}"]`
    );
    expect(loadingOption).not.toBeNull();
    expect(loadingOption?.getAttribute('data-unavailable')).toBe('false');

    mockCatalogLoading = false;
    mockCatalogError = new Error('Catalog request failed');
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
    const failedOption = combobox('Explore').querySelector(
      `[data-model="${RETIRED_EXPLORE_MODEL}"]`
    );
    expect(failedOption).not.toBeNull();
    expect(failedOption?.getAttribute('data-unavailable')).toBe('false');
  });

  it('does not mark a saved model unavailable when a refresh fails with a cached catalog', async () => {
    mockCatalog = { data: [{ id: AVAILABLE_MODEL, name: 'Available model' }] };
    mockCatalogError = new Error('Catalog refresh failed');
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
    expect(combobox('Explore').getAttribute('data-value')).toBe(RETIRED_EXPLORE_MODEL);
    const savedOption = combobox('Explore').querySelector(
      `[data-model="${RETIRED_EXPLORE_MODEL}"]`
    );
    expect(savedOption).not.toBeNull();
    expect(savedOption?.getAttribute('data-unavailable')).toBe('false');

    mockCatalogError = null;
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')?.textContent).toBe('Unavailable');
    expect(
      combobox('Explore')
        .querySelector(`[data-model="${RETIRED_EXPLORE_MODEL}"]`)
        ?.getAttribute('data-unavailable')
    ).toBe('true');
  });

  it('enables the catalog for a saved primary-agent override and normalizes its variant', async () => {
    mockCatalog = {
      data: [
        {
          id: AVAILABLE_MODEL,
          name: 'Available model',
          opencode: { ai_sdk_provider: 'openrouter', reasoning_options: [{ type: 'toggle' }] },
        },
      ],
    };
    await render({ plan: { model: AVAILABLE_MODEL, variant: 'instant' } });

    expect(mockModelSelectorListCalls.at(-1)?.enabled).toBe(true);

    clickMode('Plan');

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]?.[0]).toEqual({
      agents: { plan: { model: AVAILABLE_MODEL, variant: 'none', disable: true } },
    });
  });

  it('shows loading immediately after picker intent and ignores cached catalog errors', async () => {
    const cachedError = new Error('cached catalog failure');
    mockCatalog = undefined;
    mockCatalogError = cachedError;
    await render({});

    expect(combobox('Explore').getAttribute('data-loading')).toBe('false');
    expect(combobox('Explore').getAttribute('data-error')).toBe('');

    click('[data-testid="Model for Explore-load"]');

    expect(mockModelSelectorListCalls.at(-1)?.enabled).toBe(true);
    expect(mockCatalogRefetch).not.toHaveBeenCalled();
    expect(combobox('Explore').getAttribute('data-loading')).toBe('true');
    expect(combobox('Explore').getAttribute('data-error')).toBe('');

    mockCatalogError = new Error('catalog failed after intent');
    await render({});

    expect(combobox('Explore').getAttribute('data-loading')).toBe('false');
    expect(combobox('Explore').getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );

    click('[data-testid="Model for Explore-load"]');
    await render({});

    expect(mockCatalogRefetch).toHaveBeenCalledTimes(1);
    expect(combobox('Explore').getAttribute('data-loading')).toBe('true');
    expect(combobox('Explore').getAttribute('data-error')).toBe('');

    mockCatalogFetching = false;
    mockCatalogError = new Error('catalog failed after retry');
    await render({});

    expect(combobox('Explore').getAttribute('data-loading')).toBe('false');
    expect(combobox('Explore').getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );
  });

  it('retries a failed mount-time catalog for a saved override after picker intent', async () => {
    const mountError = new Error('mount catalog failure');
    mockCatalog = undefined;
    mockCatalogError = mountError;
    await render({ explore: { model: AVAILABLE_MODEL } });

    expect(mockModelSelectorListCalls.at(-1)?.enabled).toBe(true);
    expect(combobox('Explore').getAttribute('data-loading')).toBe('false');
    expect(combobox('Explore').getAttribute('data-error')).toBe('');

    click('[data-testid="Model for Explore-load"]');

    expect(mockCatalogRefetch).toHaveBeenCalledTimes(1);
    expect(combobox('Explore').getAttribute('data-loading')).toBe('true');
    expect(combobox('Explore').getAttribute('data-error')).toBe('');

    mockCatalogFetching = false;
    mockCatalogError = new Error('mount catalog retry failure');
    await render({ explore: { model: AVAILABLE_MODEL } });

    expect(combobox('Explore').getAttribute('data-loading')).toBe('false');
    expect(combobox('Explore').getAttribute('data-error')).toBe(
      'Models could not be loaded. Reload the page to try again.'
    );
  });
});
