import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';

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
let mockCatalogError: Error | null;

const mockUseModelSelectorList = jest.fn(
  (
    _organizationId: string | undefined,
    _enabled?: boolean,
    _audience?: string,
    _cacheOptions?: { staleTime: number; gcTime: number }
  ) => ({
    data: mockCatalog,
    isLoading: mockCatalogLoading,
    error: mockCatalogError,
  })
);
const mockMutate = jest.fn<(input: { agents: AgentSettings }, options: unknown) => void>();
const mockToastError = jest.fn();

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useSetBuiltinAgentsMutation: () => ({ isPending: false, mutate: mockMutate }),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (
    organizationId: string | undefined,
    enabled?: boolean,
    audience?: string,
    cacheOptions?: { staleTime: number; gcTime: number }
  ) => mockUseModelSelectorList(organizationId, enabled, audience, cacheOptions),
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    models,
    value,
    onValueChange,
    onLoadModels,
    triggerAriaLabel,
  }: {
    models: ModelOption[];
    value?: string;
    onValueChange: (id: string) => void;
    onLoadModels?: () => void;
    triggerAriaLabel: string;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': triggerAriaLabel, 'data-value': value ?? '' },
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': `${triggerAriaLabel}-load`,
          onClick: onLoadModels,
          onPointerEnter: onLoadModels,
          onFocus: onLoadModels,
        },
        'Load models'
      ),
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
    mockCatalog = { data: [{ id: AVAILABLE_MODEL, name: 'Available model' }] };
    mockCatalogLoading = false;
    mockCatalogError = null;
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

  it('defers the catalog and uses bounded cache options without saved model overrides', async () => {
    await render({});

    expect(mockUseModelSelectorList).toHaveBeenLastCalledWith(undefined, false, 'member', {
      staleTime: 15 * 60 * 1000,
      gcTime: 15 * 60 * 1000,
    });
    expect(combobox('Explore').querySelector('[data-model]')).toBeNull();

    const loadButton = combobox('Explore').querySelector('[data-testid="Model for Explore-load"]');
    if (!(loadButton instanceof HTMLElement)) throw new Error('Missing model load trigger');
    React.act(() => {
      loadButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(mockUseModelSelectorList).toHaveBeenLastCalledWith(undefined, true, 'member', {
      staleTime: 15 * 60 * 1000,
      gcTime: 15 * 60 * 1000,
    });
    expect(combobox('Explore').querySelector(`[data-model="${AVAILABLE_MODEL}"]`)).not.toBeNull();
  });

  it('loads immediately with bounded cache options when saved model overrides exist', async () => {
    await render({ explore: { model: AVAILABLE_MODEL } });

    expect(mockUseModelSelectorList).toHaveBeenLastCalledWith(undefined, true, 'member', {
      staleTime: 15 * 60 * 1000,
      gcTime: 15 * 60 * 1000,
    });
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

    mockCatalogLoading = false;
    mockCatalogError = new Error('Catalog request failed');
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
  });

  it('does not mark a saved model unavailable when a refresh fails with a cached catalog', async () => {
    mockCatalog = { data: [{ id: AVAILABLE_MODEL, name: 'Available model' }] };
    mockCatalogError = new Error('Catalog refresh failed');
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')).toBeNull();
    expect(combobox('Explore').getAttribute('data-value')).toBe(RETIRED_EXPLORE_MODEL);
    expect(combobox('Explore').querySelector(`[data-model="${RETIRED_EXPLORE_MODEL}"]`)).toBeNull();

    mockCatalogError = null;
    await render({ explore: { model: RETIRED_EXPLORE_MODEL } });

    expect(unavailableBadge('Explore')?.textContent).toBe('Unavailable');
  });
});
