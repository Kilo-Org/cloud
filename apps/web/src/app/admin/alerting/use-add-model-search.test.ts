import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { useAddModelSearch as UseAddModelSearch } from './use-add-model-search';
import type { ModelOption } from './types';

const mockUseOpenRouterModels = jest.fn();
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModels: () => mockUseOpenRouterModels(),
}));

let useAddModelSearch: typeof UseAddModelSearch;

type HookResult = { models: ModelOption[]; isLoading: boolean; error: unknown };

function readSearch(search: string): HookResult {
  let result: HookResult | undefined;
  function Harness() {
    result = useAddModelSearch(search);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (!result) throw new Error('hook did not render');
  return result;
}

beforeAll(async () => {
  ({ useAddModelSearch } = await import('./use-add-model-search'));
});

describe('useAddModelSearch', () => {
  afterEach(() => {
    mockUseOpenRouterModels.mockReset();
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
});
