import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';

// Jest compiles JSX with the classic runtime, so component modules loaded after this point need
// a global React binding even though Next.js compiles them with the automatic runtime.
globalThis.React = React;

const mockListState: { routers: CustomRouterSummary[] } = { routers: [] };
const mockViewerState: {
  status: string;
  id?: string;
  kiloUserId?: string;
} = { status: 'authenticated', id: 'viewer-1', kiloUserId: 'viewer-1' };
const mockUtsState: { viewerSession?: string | null; identityReset?: number } = {
  viewerSession: 'session-a',
  identityReset: 0,
};
const mockQueryOverrides: {
  data?: { routers: CustomRouterSummary[]; canCreate: boolean } | undefined;
  isError?: boolean;
  isRefetchError?: boolean;
  error?: { message: string } | null;
} = {};
const mockClearedQueryKeys: unknown[] = [];
const mockRemoveQueryFilters: Array<{
  queryKey?: unknown;
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
}> = [];
const mockCancelledQueryKeys: unknown[] = [];
const mockViewerScopedKey = 'viewer-1:session-a:0';
const mockModelsState: {
  data: Array<{ id: string; alias_target?: string }>;
} = { data: [] };
const mockWarningState: { aliasTargets?: ReadonlyMap<string, string> } = {};
const mockModelSelectorEnabled: Array<boolean | undefined> = [];
const mockQueries: Array<{
  queryKey?: unknown;
  enabled?: boolean;
  refetchInterval?: (current: {
    state: { data?: { routers?: CustomRouterSummary[] } };
  }) => number | false;
}> = [];
const mockInvalidatedQueryKeys: unknown[] = [];
const mockMutationState: {
  onSuccess?: (result: unknown, router: CustomRouterSummary) => void;
} = {};
const mockDialogState: {
  onSaved?: (router: CustomRouterSummary) => void;
  onClose?: () => void;
} = {};

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewerState,
  useUtsBrowserStatus: () => mockUtsState,
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown;
    enabled?: boolean;
    refetchInterval?: (current: {
      state: { data?: { routers?: CustomRouterSummary[] } };
    }) => number | false;
  }) => {
    mockQueries.push(options);
    const data =
      'data' in mockQueryOverrides
        ? mockQueryOverrides.data
        : { routers: mockListState.routers, canCreate: true };
    return {
      data,
      isLoading: false,
      isError: mockQueryOverrides.isError ?? false,
      isRefetchError: mockQueryOverrides.isRefetchError ?? false,
      error: mockQueryOverrides.error ?? null,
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
    cancelQueries: jest.fn((filters: { queryKey?: unknown }) => {
      mockCancelledQueryKeys.push(filters.queryKey);
      return Promise.resolve();
    }),
    removeQueries: jest.fn(
      (filters: {
        queryKey?: unknown;
        predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
      }) => {
        mockClearedQueryKeys.push(filters.queryKey);
        mockRemoveQueryFilters.push(filters);
      }
    ),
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
  CustomRouterDialog: (props: {
    onSaved?: (router: CustomRouterSummary) => void;
    onClose?: () => void;
  }) => {
    mockDialogState.onSaved = props.onSaved;
    mockDialogState.onClose = props.onClose;
    const react = (globalThis as { React?: typeof React }).React;
    return react
      ? react.createElement('div', { 'data-testid': 'custom-router-editor' }, 'editor')
      : null;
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
      expect(mockQueries[0]?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        mockViewerScopedKey,
      ]);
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
      expect(mockInvalidatedQueryKeys).toContainEqual([
        'auto-routing-custom-routers',
        'personal',
        mockViewerScopedKey,
      ]);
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

describe('CustomRoutersCard viewer scope and errors', () => {
  it('hides cached routers and edit controls on a refetch error', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
    mockQueryOverrides.isError = true;
    mockQueryOverrides.isRefetchError = true;
    mockQueryOverrides.error = { message: 'refresh failed' };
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

      expect(dom.container.textContent).toContain('Could not load custom routers');
      expect(dom.container.textContent).toContain('refresh failed');
      expect(dom.container.textContent).not.toContain('My Router');
      expect(dom.container.textContent).not.toContain('Create router');
      expect(dom.container.textContent).not.toContain('Edit');
    } finally {
      delete mockQueryOverrides.data;
      delete mockQueryOverrides.isError;
      delete mockQueryOverrides.isRefetchError;
      delete mockQueryOverrides.error;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('keys queries by viewer session and hides routers while signed out', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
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
        root?.render(createElement(card.CustomRoutersCard, { organizationId: 'org-1' }));
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'org-1',
        mockViewerScopedKey,
      ]);
      expect(mockQueries.at(-1)?.enabled).toBe(true);

      mockViewerState.status = 'unauthenticated';
      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, { organizationId: 'org-1' }));
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.enabled).toBe(false);
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'org-1',
        'signed-out',
      ]);
      expect(dom.container.textContent).not.toContain('My Router');
      expect(dom.container.textContent).not.toContain('Create router');
      expect(dom.container.textContent).not.toContain('Edit');
    } finally {
      mockViewerState.status = 'authenticated';
      mockViewerState.id = 'viewer-1';
      mockViewerState.kiloUserId = 'viewer-1';
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('clears cached queries and closes the editor on peer sign-out and session changes', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
    mockClearedQueryKeys.length = 0;
    mockCancelledQueryKeys.length = 0;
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

      const createButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Create router')
      );
      await act(async () => {
        createButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).not.toBeNull();

      const storage = new dom.window.Event('storage');
      Object.assign(storage, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        storageArea: null,
      });
      mockClearedQueryKeys.length = 0;
      mockCancelledQueryKeys.length = 0;
      await act(async () => {
        dom.window.dispatchEvent(storage);
        await Promise.resolve();
      });
      expect(mockClearedQueryKeys).toContainEqual(['auto-routing-custom-routers']);
      expect(mockCancelledQueryKeys).toContainEqual(['auto-routing-custom-routers']);
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).toBeNull();
    } finally {
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('clears cached queries and rekeys on viewer session change', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
    mockClearedQueryKeys.length = 0;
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
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        mockViewerScopedKey,
      ]);

      mockUtsState.viewerSession = 'session-b';
      mockClearedQueryKeys.length = 0;
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(mockClearedQueryKeys).toContainEqual(['auto-routing-custom-routers']);
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        'viewer-1:session-b:0',
      ]);
    } finally {
      mockUtsState.viewerSession = 'session-a';
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('recovers when a peer sign-out is followed by a direct session replacement', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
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
      expect(dom.container.textContent).toContain('My Router');

      const storage = new dom.window.Event('storage');
      Object.assign(storage, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        storageArea: null,
      });
      await act(async () => {
        dom.window.dispatchEvent(storage);
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.enabled).toBe(false);
      expect(dom.container.textContent).not.toContain('My Router');

      mockUtsState.viewerSession = 'session-b';
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.enabled).toBe(true);
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        'viewer-1:session-b:0',
      ]);
      expect(dom.container.textContent).toContain('My Router');
    } finally {
      mockUtsState.viewerSession = 'session-a';
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('recovers when a peer sign-out is followed by an identity-reset revalidation', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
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
      expect(dom.container.textContent).toContain('My Router');

      const storage = new dom.window.Event('storage');
      Object.assign(storage, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        storageArea: null,
      });
      await act(async () => {
        dom.window.dispatchEvent(storage);
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.enabled).toBe(false);
      expect(dom.container.textContent).not.toContain('My Router');

      mockUtsState.identityReset = 1;
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(mockQueries.at(-1)?.enabled).toBe(true);
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        'viewer-1:session-a:1',
      ]);
      expect(dom.container.textContent).toContain('My Router');
    } finally {
      mockUtsState.identityReset = 0;
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('keeps cached routers and the editor open while viewer identity is unavailable', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
    mockClearedQueryKeys.length = 0;
    mockCancelledQueryKeys.length = 0;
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
      const createButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Create router')
      );
      await act(async () => {
        createButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).not.toBeNull();

      mockViewerState.id = undefined;
      mockViewerState.kiloUserId = undefined;
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(mockClearedQueryKeys).toEqual([]);
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).not.toBeNull();
      expect(mockQueries.at(-1)?.enabled).toBe(true);
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        mockViewerScopedKey,
      ]);

      mockViewerState.status = 'unauthenticated';
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(mockClearedQueryKeys).toContainEqual(['auto-routing-custom-routers']);
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).toBeNull();
      expect(mockQueries.at(-1)?.queryKey).toEqual([
        'auto-routing-custom-routers',
        'personal',
        'signed-out',
      ]);
    } finally {
      mockViewerState.status = 'authenticated';
      mockViewerState.id = 'viewer-1';
      mockViewerState.kiloUserId = 'viewer-1';
      delete mockQueryOverrides.data;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('keeps the editor closed when a successful refetch follows an error', async () => {
    mockListState.routers = [routerWith()];
    mockQueryOverrides.data = { routers: mockListState.routers, canCreate: true };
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
      const createButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Create router')
      );
      await act(async () => {
        createButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).not.toBeNull();

      mockQueryOverrides.isError = true;
      mockQueryOverrides.error = { message: 'refresh failed' };
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('Could not load custom routers');
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).toBeNull();

      mockQueryOverrides.isError = false;
      mockQueryOverrides.error = null;
      await act(async () => {
        root?.render(createElement(card.CustomRoutersCard, {}));
        await Promise.resolve();
      });
      expect(dom.container.querySelector('[data-testid="custom-router-editor"]')).toBeNull();
    } finally {
      delete mockQueryOverrides.data;
      delete mockQueryOverrides.isError;
      delete mockQueryOverrides.error;
      mockListState.routers = [];
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('keeps distinct organization scopes for the active viewer session on switch', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, card] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRoutersCard'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(
          createElement(
            'div',
            null,
            createElement(card.CustomRoutersCard, {}),
            createElement(card.CustomRoutersCard, { organizationId: 'org-1' })
          )
        );
        await Promise.resolve();
      });

      mockRemoveQueryFilters.length = 0;
      mockUtsState.viewerSession = 'session-b';
      await act(async () => {
        root?.render(
          createElement(
            'div',
            null,
            createElement(card.CustomRoutersCard, {}),
            createElement(card.CustomRoutersCard, { organizationId: 'org-1' })
          )
        );
        await Promise.resolve();
      });

      expect(mockRemoveQueryFilters.length).toBeGreaterThan(0);
      const filters = mockRemoveQueryFilters.at(-1)!;
      expect(filters.queryKey).toEqual(['auto-routing-custom-routers']);
      expect(filters.predicate).toBeDefined();
      expect(
        filters.predicate?.({
          queryKey: ['auto-routing-custom-routers', 'personal', 'viewer-1:session-b:0'],
        })
      ).toBe(false);
      expect(
        filters.predicate?.({
          queryKey: ['auto-routing-custom-routers', 'org-1', 'viewer-1:session-b:0'],
        })
      ).toBe(false);
      expect(
        filters.predicate?.({
          queryKey: ['auto-routing-custom-routers', 'personal', 'viewer-1:session-a:0'],
        })
      ).toBe(true);
      expect(
        filters.predicate?.({
          queryKey: ['auto-routing-custom-routers', 'personal'],
        })
      ).toBe(true);
    } finally {
      mockUtsState.viewerSession = 'session-a';
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
