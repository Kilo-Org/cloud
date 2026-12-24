import { describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelComboboxProps } from '@/components/shared/ModelCombobox';
import { AutoSmallModelCard } from './AutoSmallModelCard';

let mockSavedModel: string | null;
let mockModelsQuery: { data?: { data: { id: string; name: string }[] }; error: Error | null };
let mockComboboxProps: ModelComboboxProps | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { model: mockSavedModel }, isLoading: false, isError: false }),
  useMutation: () => ({ isPending: false, isError: false }),
  useQueryClient: () => ({}),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    autoRouting: {
      getSmallModel: { queryOptions: () => ({}) },
      setSmallModel: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ isLoading: false, ...mockModelsQuery }),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: ModelComboboxProps) => {
    mockComboboxProps = props;
    return null;
  },
}));

const catalog = {
  data: [
    { id: 'vendor/listed', name: 'Listed' },
    { id: 'kilo-auto/efficient', name: 'Auto' },
  ],
};

function render() {
  mockComboboxProps = undefined;
  const html = renderToStaticMarkup(createElement(AutoSmallModelCard));
  if (!mockComboboxProps) throw new Error('expected a model picker');
  return { html, picker: mockComboboxProps as ModelComboboxProps };
}

describe('AutoSmallModelCard', () => {
  it('preselects an opaque default and offers only concrete models', () => {
    mockSavedModel = null;
    mockModelsQuery = { data: catalog, error: null };
    const { picker } = render();

    expect(picker.value).toBe(picker.pinnedModel?.id);
    expect(picker.pinnedModel?.name).toBe('Default');
    expect(picker.models.map(model => model.id)).toEqual(['vendor/listed']);
  });

  it('warns about a saved model that left the catalog and keeps it visible', () => {
    mockSavedModel = 'vendor/gone';
    mockModelsQuery = { data: catalog, error: null };
    const { html, picker } = render();

    expect(html).toContain('This model is not available');
    expect(picker.models[0]).toMatchObject({ id: 'vendor/gone', unavailable: true });
  });

  it('keeps the cached list and does not warn when a refresh fails', () => {
    mockSavedModel = 'vendor/gone';
    mockModelsQuery = { data: catalog, error: new Error('offline') };
    const { html, picker } = render();

    expect(html).not.toContain('This model is not available');
    expect(picker.error).toBeUndefined();
    expect(picker.models.map(model => model.id)).toEqual(['vendor/gone', 'vendor/listed']);
  });

  it('reports an error when no list was ever loaded', () => {
    mockSavedModel = null;
    mockModelsQuery = { error: new Error('offline') };

    expect(render().picker.error).toBe('Could not load models. Reload the page.');
  });
});
