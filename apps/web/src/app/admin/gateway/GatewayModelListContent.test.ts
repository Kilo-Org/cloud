import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { GatewayModelListContent as ContentComponent } from './GatewayModelListContent';

type MutationOptions = {
  onSuccess?: (result: { config: { models: string[] } | null }) => void;
};

const mockMutate = jest.fn();
const mockRefetch = jest.fn();
const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());
const mockListQuery: {
  data: { config: { models: string[] } | null } | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: typeof mockRefetch;
} = {
  data: undefined,
  isLoading: false,
  error: null,
  refetch: mockRefetch,
};
const mockCatalogQuery = {
  data: [] as { id: string; name?: string }[],
  isLoading: false,
  isSuccess: true,
  error: null as Error | null,
};
let mockIsPending = false;
let mockCapturedMutation: MutationOptions | undefined;
const mockSetQueryData = jest.fn((_queryKey: unknown, value: unknown) => {
  mockListQuery.data = value as typeof mockListQuery.data;
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { kind: string }) =>
    options.kind === 'catalog' ? mockCatalogQuery : mockListQuery,
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
  useMutation: (options: MutationOptions) => {
    mockCapturedMutation = options;
    return { isPending: mockIsPending, mutate: mockMutate };
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      gatewayModelLists: {
        get: {
          queryOptions: ({ list }: { list: string }) => ({ kind: 'list', list }),
          queryKey: ({ list }: { list: string }) => ['gateway-model-list', list],
        },
        set: { mutationOptions: (options: MutationOptions) => options },
      },
    },
    models: {
      list: { queryOptions: () => ({ kind: 'catalog' }) },
    },
  }),
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: () => null,
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

describe('GatewayModelListContent', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Content: typeof ContentComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCapturedMutation = undefined;
    mockIsPending = false;
    mockListQuery.isLoading = false;
    mockListQuery.error = null;
    mockListQuery.data = { config: { models: ['model-a'] } };
    mockListQuery.refetch = mockRefetch;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLButtonElement: window.HTMLButtonElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot } = await import('react-dom/client');
    ({ GatewayModelListContent: Content } = await import('./GatewayModelListContent'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() =>
      root.render(
        createElement(Content, {
          list: 'preferred_models',
          title: 'Preferred models',
          description: 'Preferred model description',
          ordered: false,
        })
      )
    );
  }

  function button(text: string): HTMLButtonElement {
    const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  }

  it('renders a load error with retry instead of an empty editable list', () => {
    mockListQuery.data = undefined;
    mockListQuery.error = new Error('load failed');
    render();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not load');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('load failed');
    expect(container.querySelectorAll('button')).toHaveLength(1);

    act(() => button('Try again').click());
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('preserves draft models across background refetches and clears them on discard', () => {
    render();
    expect(container.textContent).toContain('model-a');

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove model-a"]')?.click();
    });
    expect(container.textContent).toContain('No models. Add one below.');

    mockListQuery.data = { config: { models: ['model-a', 'model-b'] } };
    render();
    expect(container.textContent).toContain('No models. Add one below.');
    expect(container.textContent).not.toContain('model-b');

    act(() => button('Discard changes').click());
    expect(container.textContent).toContain('model-a');
    expect(container.textContent).toContain('model-b');
  });

  it('shows the saved models and disables Save after a successful save', () => {
    render();
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove model-a"]')?.click();
    });
    expect(container.textContent).toContain('No models. Add one below.');

    act(() => {
      mockCapturedMutation?.onSuccess?.({ config: { models: ['model-b'] } });
    });
    expect(container.textContent).toContain('model-b');
    expect(container.textContent).not.toContain('model-a');
    expect(button('Save').disabled).toBe(true);
  });

  it('does not leave Save enabled after saving a previously empty list', () => {
    mockListQuery.data = { config: null };
    render();
    expect(button('Save').disabled).toBe(false);

    act(() => {
      mockCapturedMutation?.onSuccess?.({ config: { models: ['model-a'] } });
    });
    render();
    expect(container.textContent).toContain('model-a');
    expect(button('Save').disabled).toBe(true);
  });
});
