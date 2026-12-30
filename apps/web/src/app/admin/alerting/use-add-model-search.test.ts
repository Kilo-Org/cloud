import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { useAddModelSearch as UseAddModelSearch } from './use-add-model-search';
import type { ModelOption } from './types';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockUseOpenRouterModels = jest.fn((_enabled?: boolean) => ({}) as unknown);
const mockNormalizeModelId = jest.fn((id: string) => {
  const colonIndex = id.indexOf(':');
  return colonIndex >= 0 ? id.substring(0, colonIndex) : id;
});
const mockModelNameWithRetirement = jest.fn(
  (model: { name: string; retires_on?: string }) =>
    model.name +
    (model.retires_on
      ? ` (retires ${new Date(model.retires_on).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC',
        })})`
      : '')
);

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModels: (enabled?: boolean) => mockUseOpenRouterModels(enabled),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/model-utils', () => ({
  normalizeModelId: (id: string) => mockNormalizeModelId(id),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement', () => ({
  modelNameWithRetirement: (model: { name: string; retires_on?: string }) =>
    mockModelNameWithRetirement(model),
}));

let useAddModelSearch: typeof UseAddModelSearch;

type HookResult = { models: ModelOption[]; isLoading: boolean; error: unknown };

function readSearch(search: string, enabled?: boolean): HookResult {
  let result: HookResult | undefined;
  function Harness() {
    result = useAddModelSearch(search, enabled);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (!result) throw new Error('hook did not render');
  return result;
}

type CurrentModels = {
  data: { data: Array<{ id: string; name: string; retires_on?: string }> } | undefined;
  isLoading: boolean;
  error: unknown;
};

let currentModels: CurrentModels = { data: undefined, isLoading: false, error: null };

function mountStatefulSearch(initialSearch: string) {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML(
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
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  let root: Root | undefined;
  let setSearch: (search: string) => void = () => {};
  let setModels: (models: CurrentModels) => void = () => {};
  const results: HookResult[] = [];

  function Harness() {
    const [search, setSearchState] = useState(initialSearch);
    const [, setModelsState] = useState(currentModels);
    setSearch = setSearchState;
    setModels = setModelsState;
    const result = useAddModelSearch(search);
    results.push(result);
    return null;
  }

  act(() => {
    root = createRoot(container);
    root.render(createElement(Harness));
  });

  return {
    results,
    updateSearch: (search: string) => act(() => setSearch(search)),
    updateModels: (models: CurrentModels) => {
      currentModels = models;
      act(() => setModels(models));
    },
    cleanup: () => {
      if (root) act(() => root?.unmount());
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

beforeAll(async () => {
  ({ useAddModelSearch } = await import('./use-add-model-search'));
});

describe('useAddModelSearch', () => {
  afterEach(() => {
    mockUseOpenRouterModels.mockReset();
    mockNormalizeModelId.mockClear();
    mockModelNameWithRetirement.mockClear();
    currentModels = { data: undefined, isLoading: false, error: null };
  });

  it('reads the canonical OpenRouterModelsResponse cache shape', () => {
    mockUseOpenRouterModels.mockReturnValue({
      data: {
        data: [
          { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet' },
          { id: 'anthropic/claude-3.5-sonnet', name: 'Duplicate' },
          { id: 'openai/gpt-4o', name: 'GPT-4o' },
        ],
      },
      isLoading: false,
      error: null,
    });

    expect(readSearch('').models).toEqual([
      { openrouterId: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet' },
      { openrouterId: 'openai/gpt-4o', name: 'GPT-4o' },
    ]);
  });

  it('filters case-insensitively by name or id', () => {
    mockUseOpenRouterModels.mockReturnValue({
      data: {
        data: [
          { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet' },
          { id: 'openai/gpt-4o', name: 'GPT-4o' },
        ],
      },
      isLoading: false,
      error: null,
    });

    expect(readSearch('OPENAI').models).toEqual([
      { openrouterId: 'openai/gpt-4o', name: 'GPT-4o' },
    ]);
  });

  it('returns an empty list while the response is unavailable', () => {
    mockUseOpenRouterModels.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    });

    const result = readSearch('');
    expect(result.models).toEqual([]);
    expect(result.isLoading).toBe(true);
  });

  it('forwards the enabled flag and defaults it to true', () => {
    mockUseOpenRouterModels.mockReturnValue({ data: undefined, isLoading: false, error: null });

    readSearch('', false);
    expect(mockUseOpenRouterModels).toHaveBeenLastCalledWith(false);

    readSearch('');
    expect(mockUseOpenRouterModels).toHaveBeenLastCalledWith(true);
  });

  it('matches name and id separately, case-insensitively, preserving retirement notes', () => {
    mockUseOpenRouterModels.mockReturnValue({
      data: {
        data: [
          {
            id: 'anthropic/claude-3.5-sonnet',
            name: 'Claude 3.5 Sonnet',
            retires_on: '2026-11-20',
          },
          { id: 'openai/gpt-4o', name: '' },
        ],
      },
      isLoading: false,
      error: null,
    });

    expect(readSearch('SONNET (RETIRES').models).toEqual([
      {
        openrouterId: 'anthropic/claude-3.5-sonnet',
        name: 'Claude 3.5 Sonnet (retires Nov 20)',
      },
    ]);
    expect(readSearch('gpt-4o').models).toEqual([
      { openrouterId: 'openai/gpt-4o', name: 'openai/gpt-4o' },
    ]);
    expect(readSearch('claudeopenai').models).toEqual([]);
    expect(readSearch('   ').models).toHaveLength(2);
  });

  it('does not re-normalize the catalog when only the search term changes', () => {
    currentModels = {
      data: {
        data: [
          {
            id: 'anthropic/claude-3.5-sonnet',
            name: 'Claude 3.5 Sonnet',
            retires_on: '2026-11-20',
          },
          { id: 'openai/gpt-4o', name: 'GPT-4o' },
        ],
      },
      isLoading: false,
      error: null,
    };
    mockUseOpenRouterModels.mockImplementation(() => currentModels);

    const mounted = mountStatefulSearch('');
    try {
      expect(mounted.results.at(-1)?.models).toHaveLength(2);
      expect(mockNormalizeModelId).toHaveBeenCalledTimes(2);
      expect(mockModelNameWithRetirement).toHaveBeenCalledTimes(2);

      mockNormalizeModelId.mockClear();
      mockModelNameWithRetirement.mockClear();

      mounted.updateSearch('GPT');
      expect(mounted.results.at(-1)?.models).toEqual([
        { openrouterId: 'openai/gpt-4o', name: 'GPT-4o' },
      ]);
      mounted.updateSearch('   ');
      expect(mounted.results.at(-1)?.models).toHaveLength(2);
      mounted.updateSearch('claude');
      expect(mounted.results.at(-1)?.models).toHaveLength(1);

      expect(mockNormalizeModelId).not.toHaveBeenCalled();
      expect(mockModelNameWithRetirement).not.toHaveBeenCalled();

      mounted.updateSearch('');
      expect(mounted.results.at(-1)?.models).toHaveLength(2);
      mounted.updateModels({
        data: {
          data: [
            {
              id: 'anthropic/claude-3.5-sonnet',
              name: 'Claude 3.5 Sonnet',
              retires_on: '2026-11-20',
            },
            { id: 'openai/gpt-4o', name: 'GPT-4o' },
            { id: 'google/gemini-2.0', name: 'Gemini 2.0' },
          ],
        },
        isLoading: false,
        error: null,
      });
      expect(mounted.results.at(-1)?.models).toHaveLength(3);
      expect(mockNormalizeModelId).toHaveBeenCalledTimes(3);
      expect(mockModelNameWithRetirement).toHaveBeenCalledTimes(3);
    } finally {
      mounted.cleanup();
    }
  });
});
