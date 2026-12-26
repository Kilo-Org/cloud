/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as RefreshRepositories from './useRefreshRepositories';

const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};
const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { useRefreshRepositories } =
  require('./useRefreshRepositories') as typeof RefreshRepositories;

describe('useRefreshRepositories', () => {
  let root: Root | undefined;
  let queryClient: QueryClient;

  beforeEach(() => {
    root = undefined;
    mockToastSuccess.mockReset();
    mockToastError.mockReset();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    const mountedRoot = root;
    root = undefined;
    if (mountedRoot) {
      act(() => mountedRoot.unmount());
    }
    queryClient.clear();
  });

  function mount(
    options: Parameters<typeof useRefreshRepositories>[0]
  ): ReturnType<typeof useRefreshRepositories> {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing refresh repositories test root');
    const createdRoot = createRoot(container);
    root = createdRoot;
    let result: ReturnType<typeof useRefreshRepositories> | undefined;
    function Probe() {
      result = useRefreshRepositories(options);
      return null;
    }
    act(() => {
      createdRoot.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });
    if (!result) throw new Error('Hook did not render');
    return result;
  }

  it('fetches fresh data and writes it to the non-refresh cache key', async () => {
    const fresh = { repositories: [{ id: 1 }] };
    const cacheKey = ['repositories'] as const;
    queryClient.setQueryData(cacheKey, { repositories: [] });
    const querySpy = jest.spyOn(queryClient, 'query');
    const hook = mount({
      getRefreshQueryOptions: () => ({
        queryKey: ['repositories', 'refresh'],
        queryFn: async () => fresh,
      }),
      getCacheQueryKey: () => cacheKey,
    });

    await act(async () => {
      await hook.refresh();
    });

    expect(querySpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['repositories', 'refresh'], staleTime: 0 })
    );
    expect(queryClient.getQueryData(cacheKey)).toEqual(fresh);
    expect(mockToastSuccess).toHaveBeenCalledWith('Repositories refreshed');
  });

  it('rethrows errors without toasting in silent mode', async () => {
    const hook = mount({
      getRefreshQueryOptions: () => ({
        queryKey: ['repositories', 'refresh'],
        queryFn: async () => {
          throw new Error('boom');
        },
      }),
      getCacheQueryKey: () => ['repositories'],
      silent: true,
    });

    await act(async () => {
      await expect(hook.refresh()).rejects.toThrow('boom');
    });

    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('rejects incompatible refresh query options at compile time', () => {
    const options: Parameters<typeof useRefreshRepositories>[0] = {
      getRefreshQueryOptions: () => ({
        // @ts-expect-error queryKey must be a React Query key array
        queryKey: 'repositories',
        queryFn: async () => ({ repositories: [] }),
      }),
      getCacheQueryKey: () => ['repositories'],
    };

    expect(options).toBeDefined();
  });
});
