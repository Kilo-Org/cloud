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

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: {
          queryKey: ({ organizationId }: { organizationId: string }) => ['status', organizationId],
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

function findButton(container: Element, text: string) {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  );
}

describe('BitbucketRepositoryCacheSection bounded repository list', () => {
  test('renders at most 25 repositories initially and expands in bounded 25-item pages', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(BitbucketRepositoryCacheSection, {
              organizationId: 'org-1',
              status: statusWithRepositories(50, 130),
            })
          );
        });

        expect(dom.container.querySelectorAll('li')).toHaveLength(25);
        expect(dom.container.textContent).toContain('Repository cache (130)');
        expect(dom.container.textContent).toContain('Showing 25 of 130 cached repositories.');
        const list = dom.container.querySelector('ul');
        const moreButton = findButton(dom.container, '+25 more');
        expect(moreButton).toBeTruthy();
        expect(moreButton?.getAttribute('aria-expanded')).toBe('false');
        expect(moreButton?.getAttribute('aria-controls')).toBe(list?.id);

        act(() => moreButton?.click());

        expect(dom.container.querySelectorAll('li')).toHaveLength(50);
        expect(dom.container.textContent).toContain('Showing 50 of 130 cached repositories.');
        expect(findButton(dom.container, '+')).toBeUndefined();
        const lessButton = findButton(dom.container, 'Show less');
        expect(lessButton).toBeTruthy();
        expect(lessButton).toBe(moreButton);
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

  test('falls back to the loaded count when totalCount is omitted', () => {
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
  });

  it('writes the repositories cache and shows the success toast for available results', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'available' });

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith('Bitbucket repositories refreshed');
  });
});
