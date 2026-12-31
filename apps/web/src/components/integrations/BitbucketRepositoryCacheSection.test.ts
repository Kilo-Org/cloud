import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BitbucketRepositoryCacheSection,
  RefreshFeedback,
} from '@/components/integrations/BitbucketRepositoryCacheSection';
import { formatBitbucketWorkspaceAccessTokenRequiredPermissions } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
let mockRefreshOptions: { onSuccess?: (result: { status: string }) => void } | undefined;
const mockPageResponses: Record<number, unknown> = {};
const mockPageErrors: Record<number, Error | null> = {};
const mockPageFetching: Record<number, boolean> = {};
let mockPageError: Error | null = null;
const mockRefetch = jest.fn();
const mockQueryEnabled: Record<string, boolean> = {};
const mockRepositoryQueryOptions = jest.fn(
  (input: { organizationId: string; offset: number; limit: number }) => ({
    queryKey: ['cachedRepositories', input.organizationId, input.offset, input.limit],
  })
);

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: {
          queryKey: ({ organizationId }: { organizationId: string }) => ['status', organizationId],
        },
        listCachedRepositories: {
          queryOptions: (input: { organizationId: string; offset: number; limit: number }) =>
            mockRepositoryQueryOptions(input),
          queryKey: (input: { organizationId: string; offset?: number; limit?: number }) => [
            'cachedRepositories',
            input.organizationId,
            ...(input.offset === undefined ? [] : [input.offset]),
            ...(input.limit === undefined ? [] : [input.limit]),
          ],
        },
        refreshRepositories: { mutationOptions: (options: unknown) => options },
      },
      cloudAgentNext: {
        listBitbucketRepositories: {
          queryKey: ({ organizationId }: { organizationId: string }) => [
            'repositories',
            organizationId,
          ],
        },
      },
      reviewAgent: {
        getBitbucketReadiness: {
          queryKey: ({ organizationId }: { organizationId: string }) => [
            'readiness',
            organizationId,
          ],
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: { onSuccess?: (result: { status: string }) => void }) => {
    mockRefreshOptions = options;
    return { mutate: jest.fn(), isPending: false };
  },
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean }) => {
    const organizationId =
      typeof options.queryKey?.[1] === 'string' ? options.queryKey[1] : 'unknown';
    const offset = typeof options.queryKey?.[2] === 'number' ? options.queryKey[2] : 0;
    const enabled = options.enabled !== false;
    mockQueryEnabled[`${organizationId}:${offset}`] = enabled;
    const error = enabled ? (mockPageErrors[offset] ?? mockPageError) : null;
    return {
      data: enabled ? mockPageResponses[offset] : undefined,
      isFetching: enabled && Boolean(mockPageFetching[offset]),
      isError: error !== null,
      error,
      refetch: mockRefetch,
    };
  },
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
}));

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

jest.mock('@/components/shared/TimeAgo', () => ({
  TimeAgo: () => null,
}));

describe('BitbucketRepositoryCacheSection permission guidance', () => {
  it('derives the insufficient_permissions guidance from the shared scope contract', () => {
    const html = renderToStaticMarkup(
      React.createElement(RefreshFeedback, {
        state: 'insufficient_permissions',
        method: 'workspace_access_token',
      })
    );

    expect(html).toContain(
      `Workspace Access Token must include ${formatBitbucketWorkspaceAccessTokenRequiredPermissions()}.`
    );
    expect(html).toContain('Pull request Read');
  });

  it('formats the guidance for OAuth connections without changing the permission list', () => {
    const html = renderToStaticMarkup(
      React.createElement(RefreshFeedback, {
        state: 'insufficient_permissions',
        method: 'oauth',
      })
    );

    expect(html).toContain(
      `OAuth connection must include ${formatBitbucketWorkspaceAccessTokenRequiredPermissions()}.`
    );
  });
});

type CacheSectionStatus = Parameters<typeof BitbucketRepositoryCacheSection>[0]['status'];

function connectedStatus(): CacheSectionStatus {
  return {
    status: 'connected',
    method: 'oauth',
    integrationId: 'integration-1',
    lastValidatedAt: null,
    canManage: true,
    repositoryCache: {
      status: 'available',
      repositories: [{ id: 1, fullName: 'acme/cached-repo', private: true }],
      syncedAt: '2026-01-01T00:00:00.000Z',
    },
  } as unknown as CacheSectionStatus;
}

function renderCacheSection() {
  mockRefreshOptions = undefined;
  renderToStaticMarkup(
    React.createElement(BitbucketRepositoryCacheSection, {
      organizationId: 'org-1',
      status: connectedStatus(),
    })
  );
}

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
    };
    document: Document;
  };
};

function installInteractiveDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function statusWithRepositories(count: number, totalCount?: number): CacheSectionStatus {
  const base = connectedStatus();
  return {
    ...base,
    repositoryCache: {
      status: 'available',
      repositories: Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        fullName: `acme/cached-repo-${index + 1}`,
        private: index % 2 === 0,
      })),
      syncedAt: '2026-01-01T00:00:00.000Z',
      ...(totalCount === undefined ? {} : { totalCount }),
    },
  } as unknown as CacheSectionStatus;
}

function serverPaginatedStatus(totalCount: number): CacheSectionStatus {
  const base = connectedStatus();
  return {
    ...base,
    repositoryCache: {
      status: 'available',
      repositories: [],
      syncedAt: '2026-01-01T00:00:00.000Z',
      totalCount,
    },
  } as unknown as CacheSectionStatus;
}

function repositoryPage(offset: number, limit: number, totalCount: number) {
  const items = Array.from({ length: Math.min(limit, totalCount - offset) }, (_, index) => ({
    id: offset + index + 1,
    fullName: `acme/cached-repo-${offset + index + 1}`,
    private: (offset + index) % 2 === 0,
  }));
  const nextOffset = offset + items.length < totalCount ? offset + items.length : null;
  return {
    status: 'available',
    items,
    totalCount,
    nextOffset,
    syncedAt: '2026-01-01T00:00:00.000Z',
  };
}

function findButton(container: Element, text: string) {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  );
}

describe('BitbucketRepositoryCacheSection bounded repository list', () => {
  test('loads cached repositories from paginated server results 25 items at a time', () => {
    mockRepositoryQueryOptions.mockClear();
    mockPageError = null;
    for (const key of Object.keys(mockPageResponses)) delete mockPageResponses[Number(key)];
    mockPageResponses[0] = repositoryPage(0, 25, 130);
    mockPageResponses[25] = repositoryPage(25, 25, 130);
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });

        expect(mockRepositoryQueryOptions).toHaveBeenCalledWith({
          organizationId: 'org-1',
          offset: 0,
          limit: 25,
        });
        expect(mockQueryEnabled['org-1:0']).toBe(true);
        expect(dom.container.querySelectorAll('li')).toHaveLength(25);
        expect(dom.container.textContent).toContain('Repository cache (130)');
        expect(dom.container.textContent).toContain('Showing 25 of 130 cached repositories.');
        const list = dom.container.querySelector('ul');
        const moreButton = findButton(dom.container, '+105 more');
        expect(moreButton).toBeTruthy();
        expect(moreButton?.getAttribute('aria-expanded')).toBe('false');
        expect(moreButton?.getAttribute('aria-controls')).toBe(list?.id);

        act(() => moreButton?.click());

        expect(mockRepositoryQueryOptions).toHaveBeenCalledWith({
          organizationId: 'org-1',
          offset: 25,
          limit: 25,
        });
        expect(mockQueryEnabled['org-1:25']).toBe(true);
        expect(dom.container.querySelectorAll('li')).toHaveLength(50);
        expect(dom.container.textContent).toContain('Showing 50 of 130 cached repositories.');
        expect(findButton(dom.container, '+80 more')).toBeTruthy();
        const lessButton = findButton(dom.container, 'Show less');
        expect(lessButton).toBeTruthy();
        expect(lessButton).not.toBe(moreButton);
        expect(lessButton?.getAttribute('aria-expanded')).toBe('true');
        expect(lessButton?.getAttribute('aria-controls')).toBe(list?.id);

        act(() => lessButton?.click());

        expect(dom.container.querySelectorAll('li')).toHaveLength(25);
        expect(dom.container.textContent).toContain('Showing 25 of 130 cached repositories.');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('resets pagination and primes the first page query when the organization changes', () => {
    mockRepositoryQueryOptions.mockClear();
    mockPageError = null;
    for (const key of Object.keys(mockPageResponses)) delete mockPageResponses[Number(key)];
    mockPageResponses[0] = repositoryPage(0, 25, 130);
    mockPageResponses[25] = repositoryPage(25, 25, 130);
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });
        act(() => findButton(dom.container, '+105 more')?.click());
        expect(dom.container.querySelectorAll('li')).toHaveLength(50);

        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-2',
              status: serverPaginatedStatus(130),
            })
          );
        });

        expect(mockRepositoryQueryOptions).toHaveBeenLastCalledWith({
          organizationId: 'org-2',
          offset: 0,
          limit: 25,
        });
        expect(
          mockRepositoryQueryOptions.mock.calls.filter(
            ([input]) => input.organizationId === 'org-2' && input.offset !== 0
          )
        ).toHaveLength(0);
        expect(mockQueryEnabled['org-2:25']).toBeUndefined();
        expect(mockQueryEnabled['org-2:0']).toBe(true);
        expect(dom.container.querySelectorAll('li')).toHaveLength(25);
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('shows a retryable error when cached repositories fail to load', () => {
    mockRepositoryQueryOptions.mockClear();
    mockRefetch.mockClear();
    mockPageError = new Error('Cached repositories unavailable');
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });

        expect(dom.container.textContent).toContain("Couldn't load cached repositories");
        expect(dom.container.textContent).toContain('Cached repositories unavailable');
        expect(dom.container.textContent).not.toContain('Showing 0 of 130');
        expect(findButton(dom.container, 'more')).toBeUndefined();

        act(() => findButton(dom.container, 'Try again')?.click());
        expect(mockRefetch).toHaveBeenCalledTimes(1);
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
      mockPageError = null;
    }
  });

  test('shows an explicit recovery state when the page endpoint reports the cache unavailable', () => {
    mockRepositoryQueryOptions.mockClear();
    mockRefetch.mockClear();
    mockPageError = null;
    for (const key of Object.keys(mockPageResponses)) delete mockPageResponses[Number(key)];
    mockPageResponses[0] = {
      status: 'uninitialized',
      items: [],
      totalCount: 0,
      nextOffset: null,
      syncedAt: null,
    };
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });

        const heading = dom.container.querySelector('#bitbucket-repository-cache-heading');
        expect(heading?.textContent).toBe('Repository cache');
        expect(dom.container.textContent).toContain('Cached repositories are unavailable');
        expect(dom.container.textContent).toContain(
          'The repository cache is no longer initialized.'
        );
        expect(dom.container.querySelectorAll('li')).toHaveLength(0);
        expect(findButton(dom.container, 'more')).toBeUndefined();
        expect(findButton(dom.container, 'Show less')).toBeUndefined();

        act(() => findButton(dom.container, 'Try again')?.click());
        expect(mockRefetch).toHaveBeenCalledTimes(1);
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('keeps loaded repositories visible and hides Show less when a later page fails', () => {
    mockRepositoryQueryOptions.mockClear();
    mockRefetch.mockClear();
    mockPageError = null;
    for (const key of Object.keys(mockPageResponses)) delete mockPageResponses[Number(key)];
    for (const key of Object.keys(mockPageErrors)) delete mockPageErrors[Number(key)];
    mockPageResponses[0] = repositoryPage(0, 25, 130);
    mockPageErrors[25] = new Error('Second page unavailable');
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });
        expect(dom.container.querySelectorAll('li')).toHaveLength(25);

        act(() => findButton(dom.container, '+105 more')?.click());

        expect(dom.container.querySelectorAll('li')).toHaveLength(25);
        expect(dom.container.textContent).toContain('Second page unavailable');
        expect(findButton(dom.container, 'Show less')).toBeUndefined();
        expect(findButton(dom.container, 'more')).toBeUndefined();
        expect(dom.container.textContent).toContain('Showing 25 of 130 cached repositories.');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
      delete mockPageErrors[25];
    }
  });

  test('renders a bounded loading state while the initial repository page is fetching', () => {
    mockRepositoryQueryOptions.mockClear();
    mockPageError = null;
    for (const key of Object.keys(mockPageResponses)) delete mockPageResponses[Number(key)];
    mockPageFetching[0] = true;
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: serverPaginatedStatus(130),
            })
          );
        });

        const status = dom.container.querySelector('[role="status"]');
        expect(status?.textContent).toBe('Loading cached repositories...');
        expect(dom.container.querySelectorAll('li')).toHaveLength(0);
        expect(findButton(dom.container, 'more')).toBeUndefined();
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
      delete mockPageFetching[0];
    }
  });

  test('renders embedded repositories in 25-item local pages when provided', () => {
    const html = renderToStaticMarkup(
      React.createElement(BitbucketRepositoryCacheSection, {
        organizationId: 'org-1',
        status: statusWithRepositories(30),
      })
    );

    expect(html).toContain('Repository cache (30)');
    expect(html).toContain('acme/cached-repo-25');
    expect(html).not.toContain('acme/cached-repo-26');
    expect(html).toContain('Showing 25 of 30 cached repositories.');
  });
});

describe('BitbucketRepositoryCacheSection refresh result caching', () => {
  beforeEach(() => {
    mockSetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
  });

  it('preserves cached repositories when Bitbucket is temporarily unavailable', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'temporarily_unavailable' });

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['status', 'org-1'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['readiness', 'org-1'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['cachedRepositories', 'org-1'],
    });
  });

  it('writes the repositories cache and shows the success toast for available results', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'available' });

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith('Bitbucket repositories refreshed');
  });
});
