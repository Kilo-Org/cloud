import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';

// Jest compiles JSX with the classic runtime, so component modules loaded after this point need
// a global React binding even though Next.js compiles them with the automatic runtime.
globalThis.React = React;

const mockListState: { routers: CustomRouterSummary[] } = { routers: [] };
const mockModelsState: {
  data: Array<{ id: string; alias_target?: string }>;
} = { data: [] };
const mockWarningState: { aliasTargets?: ReadonlyMap<string, string> } = {};
const mockModelSelectorEnabled: Array<boolean | undefined> = [];
const mockQueries: Array<{
  queryKey?: unknown;
  refetchInterval?: (current: {
    state: { data?: { routers?: CustomRouterSummary[] } };
  }) => number | false;
}> = [];
const mockInvalidatedQueryKeys: unknown[] = [];
const mockMutationState: {
  onSuccess?: (result: unknown, router: CustomRouterSummary) => void;
} = {};
const mockDialogState: { onSaved?: (router: CustomRouterSummary) => void } = {};

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown;
    refetchInterval?: (current: {
      state: { data?: { routers?: CustomRouterSummary[] } };
    }) => number | false;
  }) => {
    mockQueries.push(options);
    return {
      data: { routers: mockListState.routers, canCreate: true },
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
    setQueryData: jest.fn(),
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
  useModelSelectorList: (_organizationId: string | undefined, enabled?: boolean) => {
    mockModelSelectorEnabled.push(enabled);
    return {
      data: { data: mockModelsState.data },
      isLoading: false,
      error: null,
    };
  },
}));

jest.mock('./PoolBenchmarkButton', () => ({
  PoolBenchmarkButton: () => null,
}));

jest.mock('./PoolBenchmarkWarnings', () => ({
  PoolBenchmarkWarnings: (props: { aliasTargets?: ReadonlyMap<string, string> }) => {
    mockWarningState.aliasTargets = props.aliasTargets;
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

  it('passes catalog-derived alias targets to benchmark warnings for an older Worker', async () => {
    const router = routerWith();
    router.entries = [
      {
        key: 'gateway:~vendor/model-latest',
        entry: { kind: 'gateway', model: '~vendor/model-latest' },
        needsClientEval: false,
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      },
    ];
    mockListState.routers = [router];
    mockModelsState.data = [
      { id: '~vendor/model-latest', alias_target: 'vendor/model-3' },
      { id: 'vendor/model-3' },
    ];
    mockWarningState.aliasTargets = undefined;
    mockModelSelectorEnabled.length = 0;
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

      expect(mockModelSelectorEnabled).toEqual([true]);
      expect(mockWarningState.aliasTargets).toEqual(
        new Map([['~vendor/model-latest', 'vendor/model-3']])
      );
    } finally {
      mockModelsState.data = [];
      mockWarningState.aliasTargets = undefined;
      mockModelSelectorEnabled.length = 0;
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('uses a status-resolved alias target without loading the model catalog', async () => {
    const router = routerWith();
    router.entries = [
      {
        key: 'gateway:~vendor/model-latest',
        entry: { kind: 'gateway', model: '~vendor/model-latest' },
        needsClientEval: false,
        aliasTarget: 'vendor/model-4',
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/model-2',
          },
        ],
      },
    ];
    mockListState.routers = [router];
    mockModelsState.data = [{ id: '~vendor/model-latest', alias_target: 'vendor/model-3' }];
    mockWarningState.aliasTargets = undefined;
    mockModelSelectorEnabled.length = 0;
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

      expect(mockModelSelectorEnabled).toEqual([false]);
      expect(dom.container.textContent).toContain('Active on old target');
      expect(dom.container.textContent).toContain('vendor/model-4');
      expect((mockWarningState.aliasTargets as ReadonlyMap<string, string> | undefined)?.size).toBe(
        0
      );
    } finally {
      mockListState.routers = [];
      mockModelsState.data = [];
      mockWarningState.aliasTargets = undefined;
      mockModelSelectorEnabled.length = 0;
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

  it('polls only for actively benchmarking entries in the active owner scope', async () => {
    mockListState.routers = [];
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

      const refetchInterval = mockQueries[0]?.refetchInterval;
      expect(refetchInterval).toBeDefined();
      if (!refetchInterval) return;

      const intervalFor = (routers: CustomRouterSummary[]) =>
        refetchInterval({ state: { data: { routers } } });

      const idle = routerWith();
      const running = {
        ...routerWith(),
        id: '00000000-0000-4000-8000-000000000002',
        entries: [
          {
            key: 'gateway:vendor/b',
            entry: { kind: 'gateway' as const, model: 'vendor/b' },
            needsClientEval: false,
            variants: [
              { variant: null, status: 'running' as const, failureReason: null, linked: false },
            ],
          },
        ],
      };
      const otherScope = { ...running, scope: 'org' as const };
      const paused = {
        ...running,
        pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendor/b'] },
      };
      const empty = {
        ...routerWith(),
        entries: [{ ...idle.entries[0]!, variants: [] }],
      };

      expect(intervalFor([idle])).toBe(false);
      expect(intervalFor([running])).toBe(15_000);
      expect(intervalFor([otherScope])).toBe(false);
      expect(intervalFor([paused])).toBe(false);
      expect(intervalFor([empty])).toBe(false);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
