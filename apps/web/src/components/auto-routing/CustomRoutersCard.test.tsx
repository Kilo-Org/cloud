import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type {
  CustomRouterListResponse,
  CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';

// Jest compiles JSX with the classic runtime, so component modules loaded after this point need
// a global React binding even though Next.js compiles them with the automatic runtime.
globalThis.React = React;

const mockListState: {
  routers: CustomRouterSummary[];
  aliasTargets?: Record<string, string>;
} = { routers: [] };
const mockQueries: Array<{
  queryKey?: unknown;
  refetchInterval?: unknown;
  refetchIntervalInBackground?: boolean;
}> = [];
const mockInvalidatedQueryKeys: unknown[] = [];
const mockMutationState: {
  onSuccess?: (result: unknown, router: CustomRouterSummary) => void;
} = {};
const mockDialogState: { onSaved?: (router: CustomRouterSummary) => void } = {};
const mockSetQueryData: { updater?: (current: unknown) => unknown } = {};
const mockWarningsProps: { aliasTargets?: ReadonlyMap<string, string> } = {};
const mockModelSelectorList = jest.fn((..._args: unknown[]) => ({
  data: { data: [] },
  isLoading: false,
  error: null,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown;
    refetchInterval?: unknown;
    refetchIntervalInBackground?: boolean;
  }) => {
    mockQueries.push(options);
    return {
      data: {
        routers: mockListState.routers,
        canCreate: true,
        ...(mockListState.aliasTargets === undefined
          ? {}
          : { aliasTargets: mockListState.aliasTargets }),
      },
      isLoading: false,
      isError: false,
      isRefetchError: false,
      error: null,
      refetch: async () => undefined,
    };
  },
  useMutation: (options: {
    onSuccess?: (result: unknown, router: CustomRouterSummary) => void;
  }) => {
    mockMutationState.onSuccess = options.onSuccess;
    return {
      mutateAsync: async () => undefined,
      isPending: false,
      variables: undefined,
    };
  },
  useQueryClient: () => ({
    setQueryData: jest.fn((_key: unknown, updater: (current: unknown) => unknown) => {
      mockSetQueryData.updater = updater;
    }),
    invalidateQueries: jest.fn((filters: { queryKey?: unknown }) => {
      mockInvalidatedQueryKeys.push(filters.queryKey);
      return Promise.resolve();
    }),
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    customRouterBenchmarks: {
      progress: {
        queryOptions: (input: unknown) => ({ queryKey: ['progress', input] }),
        queryKey: (input: unknown) => ['progress', input],
      },
    },
    models: {
      selectorList: {
        pathKey: () => ['models', 'selector-list'],
      },
    },
  }),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (...args: unknown[]) => mockModelSelectorList(...args),
}));

jest.mock('./PoolBenchmarkButton', () => ({
  PoolBenchmarkButton: () => null,
}));

jest.mock('./PoolBenchmarkWarnings', () => ({
  PoolBenchmarkWarnings: (props: { aliasTargets?: ReadonlyMap<string, string> }) => {
    mockWarningsProps.aliasTargets = props.aliasTargets;
    return null;
  },
}));

jest.mock('./CustomRouterDialog', () => ({
  CustomRouterDialog: (props: { onSaved?: (router: CustomRouterSummary) => void }) => {
    mockDialogState.onSaved = props.onSaved;
    return null;
  },
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

beforeEach(() => {
  mockListState.routers = [];
  mockListState.aliasTargets = undefined;
  mockQueries.length = 0;
  mockInvalidatedQueryKeys.length = 0;
  mockSetQueryData.updater = undefined;
  mockWarningsProps.aliasTargets = undefined;
  mockModelSelectorList.mockClear();
});

function routerWith(pausedBenchmark?: CustomRouterSummary['pausedBenchmark']): CustomRouterSummary {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    scope: 'user',
    slug: 'my-router',
    name: 'My Router',
    modelId: 'kilo-auto/custom/user/my-router',
    baseRouter: 'efficient',
    mode: 'cost_per_accuracy',
    defaultEntryKey: 'gateway:vendor/a',
    canEdit: true,
    entries: [
      {
        key: 'gateway:vendor/a',
        entry: { kind: 'gateway', model: 'vendor/a' },
        needsClientEval: false,
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      },
    ],
    ...(pausedBenchmark === undefined ? {} : { pausedBenchmark }),
  };
}

describe('CustomRoutersCard paused benchmark status', () => {
  it('renders a paused entry from the list response with a single list query', async () => {
    mockListState.routers = [
      routerWith({ reason: 'insufficient funds', pausedModels: ['vendor/a'] }),
    ];
    mockQueries.length = 0;
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });

      expect(dom.container.textContent).toContain('Paused');
      expect(dom.container.textContent).toContain('insufficient funds');
      // Only the list query, never a per-router progress query with its own poll timer.
      expect(mockQueries).toHaveLength(1);
      expect(mockQueries[0]?.queryKey).toEqual(['auto-routing-custom-routers', 'personal']);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('invalidates the model selector after saving or deleting a custom router', async () => {
    const router = routerWith();
    mockListState.routers = [router];
    mockInvalidatedQueryKeys.length = 0;
    mockDialogState.onSaved = undefined;
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });

      await act(async () => {
        mockMutationState.onSuccess?.(undefined, router);
        await Promise.resolve();
      });
      expect(mockInvalidatedQueryKeys).toContainEqual(['models', 'selector-list']);
      const next = mockSetQueryData.updater?.({
        routers: [router],
        canCreate: true,
        aliasTargets: { '~vendor/latest': 'vendor/model-2' },
      }) as CustomRouterListResponse;
      expect(next.routers).toEqual([]);
      expect(next.canCreate).toBe(true);
      expect(next.aliasTargets).toEqual({ '~vendor/latest': 'vendor/model-2' });

      const createButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Create router')
      );
      expect(createButton).toBeDefined();
      await act(async () => {
        createButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(mockDialogState.onSaved).toBeDefined();
      mockInvalidatedQueryKeys.length = 0;
      await act(async () => {
        mockDialogState.onSaved?.(router);
        await Promise.resolve();
      });
      expect(mockInvalidatedQueryKeys).toContainEqual(['auto-routing-custom-routers', 'personal']);
      expect(mockInvalidatedQueryKeys).toContainEqual(['models', 'selector-list']);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('polls only actively benchmarking non-paused pools and disables background polling', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });

      const options = mockQueries[0];
      expect(options?.refetchIntervalInBackground).toBe(false);
      const refetchInterval = options?.refetchInterval as (current: {
        state: { data: CustomRouterListResponse };
      }) => unknown;
      const runningRouter = routerWith();
      runningRouter.entries[0]!.variants = [
        { variant: null, status: 'running', failureReason: null, linked: false },
      ];
      expect(refetchInterval({ state: { data: { routers: [routerWith()] } } })).toBe(false);
      expect(refetchInterval({ state: { data: { routers: [runningRouter] } } })).toBe(15_000);
      expect(
        refetchInterval({
          state: {
            data: {
              routers: [
                { ...runningRouter, pausedBenchmark: { reason: 'paused', pausedModels: [] } },
              ],
            },
          },
        })
      ).toBe(false);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('builds one alias-target map from the list response and avoids catalog queries', async () => {
    const aliasRouter = (suffix: string): CustomRouterSummary => ({
      ...routerWith(),
      id: `00000000-0000-4000-8000-00000000000${suffix}`,
      slug: `alias-${suffix}`,
      entries: [
        {
          key: `gateway:~vendor/model-${suffix}-latest`,
          entry: {
            kind: 'gateway',
            model: `~vendor/model-${suffix}-latest`,
            servingPin: { model: 'vendor/old', pinnedAt: '2026-11-19T00:00:00.000Z' },
          },
          needsClientEval: false,
          servingPin: { model: 'vendor/old', pinnedAt: '2026-11-19T00:00:00.000Z' },
          variants: [
            {
              variant: null,
              status: 'ready',
              failureReason: null,
              linked: false,
              servingModel: 'vendor/old',
            },
          ],
        },
      ],
    });
    mockListState.routers = [aliasRouter('1'), aliasRouter('2')];
    mockListState.aliasTargets = {
      '~vendor/model-1-latest': 'vendor/new-1',
      '~vendor/model-2-latest': 'vendor/new-2',
    };
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });

      expect(dom.container.textContent).toContain('vendor/new-1');
      expect(dom.container.textContent).toContain('vendor/new-2');
      expect(mockWarningsProps.aliasTargets?.get('~vendor/model-1-latest')).toBe('vendor/new-1');
      expect(mockWarningsProps.aliasTargets?.get('~vendor/model-2-latest')).toBe('vendor/new-2');
      expect(mockModelSelectorList).not.toHaveBeenCalled();
      expect(mockQueries).toHaveLength(1);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('stays neutral when an older Worker response omits the paused summary', async () => {
    mockListState.routers = [routerWith()];
    mockQueries.length = 0;
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });

      expect(dom.container.textContent).toContain('Not benchmarked yet');
      expect(dom.container.textContent).not.toContain('Paused');
      expect(mockQueries).toHaveLength(1);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
