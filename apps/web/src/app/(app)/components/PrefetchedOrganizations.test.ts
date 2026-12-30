import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HydrationBoundary,
  QueryClient,
  QueryClientProvider,
  hydrate,
} from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import * as Sentry from '@sentry/nextjs';
import {
  ORGANIZATIONS_PREFETCH_TIMEOUT_MS,
  PrefetchedOrganizations,
} from './PrefetchedOrganizations';

// The component relies on the automatic JSX runtime; jest's classic transform
// emits `React.createElement`, so expose React globally as the sibling
// `SidebarUserFooter.test.ts` does.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({ createTRPCContext: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: jest.fn(() => ({
    organizations: {
      listSidebar: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: () => [] }) },
    },
  })),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

type TestElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type TestElement = React.ReactElement<TestElementProps>;

function collectElements(node: React.ReactNode): TestElement[] {
  if (!React.isValidElement<TestElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

describe('PrefetchedOrganizations user seed', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['signed-in', 'signed-out', 'context-failed', 'org-prefetch-failed'] as const)(
    'only seeds a resolved user: %s',
    async state => {
      const user = { id: 'user-1' };
      const auth =
        state === 'signed-out'
          ? { user: null, authFailedResponse: { status: 401 } }
          : { user, authFailedResponse: null };
      const context = jest.mocked(createTRPCContext);
      mockedGetUserFromAuth.mockResolvedValueOnce(auth as never);
      if (state === 'context-failed')
        context.mockRejectedValueOnce(new Error('Transient context failure'));
      else if (state !== 'signed-out')
        context.mockResolvedValueOnce({ user } as Awaited<ReturnType<typeof createTRPCContext>>);
      if (state === 'org-prefetch-failed') {
        jest.mocked(createTRPCOptionsProxy).mockImplementationOnce(() => {
          throw new Error('Organization prefetch failed');
        });
      }
      const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
      const tree = await PrefetchedOrganizations({
        children: React.createElement('span', null, 'app shell'),
      });
      const html = renderToStaticMarkup(
        React.createElement(QueryClientProvider, { client: queryClient }, tree)
      );
      expect(html).toContain('app shell');
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        requestPathname: '/api/user',
      });
      expect(queryClient.getQueryData(['user'])).toEqual(
        state === 'signed-in' || state === 'org-prefetch-failed' ? user : undefined
      );
      if (state === 'signed-out') {
        expect(context).not.toHaveBeenCalled();
        expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
      } else {
        expect(context).toHaveBeenCalledWith({ resolvedAuth: auth });
      }
      if (state === 'context-failed') {
        const fetchUser = jest.fn().mockResolvedValue(user);
        await expect(
          queryClient.query({ queryKey: ['user'], queryFn: fetchUser })
        ).resolves.toEqual(user);
        expect(fetchUser).toHaveBeenCalledTimes(1);
      }
      queryClient.clear();
    }
  );

  it('seeds the delegated cloud agent authority shape returned by /api/user', async () => {
    const user = { id: '00000000-0000-4000-8000-000000000004' };
    const cloudAgentAuthority = {
      version: 1,
      ownerId: user.id,
      parentSessionId: 'workspace_fixture-parent',
      organizationId: null,
      authorizationId: '00000000-0000-4000-8000-000000000005',
      expiresAt: 1_900_000_000,
    };
    const auth = { user, authFailedResponse: null, cloudAgentAuthority };
    mockedGetUserFromAuth.mockResolvedValueOnce(auth as never);
    jest
      .mocked(createTRPCContext)
      .mockResolvedValueOnce({ user } as Awaited<ReturnType<typeof createTRPCContext>>);
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });

    const tree = await PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    renderToStaticMarkup(React.createElement(QueryClientProvider, { client: queryClient }, tree));

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      requestPathname: '/api/user',
    });
    expect(createTRPCContext).toHaveBeenCalledWith({ resolvedAuth: auth });
    expect(queryClient.getQueryData(['user'])).toEqual({
      id: user.id,
      cloudAgentAuthority,
    });
    queryClient.clear();
  });
});

describe('PrefetchedOrganizations prefetch bounds', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-1' },
      authFailedResponse: null,
    } as never);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders without organizations data once the deadline elapses', async () => {
    jest.useFakeTimers();
    let rejectContext!: (error: Error) => void;
    jest.mocked(createTRPCContext).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectContext = reject;
      }) as ReturnType<typeof createTRPCContext>
    );

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    const tree = await prefetch;
    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(
      React.createElement(QueryClientProvider, { client: queryClient }, tree)
    );

    expect(html).toContain('app shell');
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(hydratedQueryData(tree, ['organizations'])).toBeUndefined();

    // A rejection arriving after the deadline must be handled by the component.
    rejectContext(new Error('Late context failure'));
    await jest.advanceTimersByTimeAsync(0);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
    queryClient.clear();
  });

  it('skips proxies and queries when context resolves after the deadline', async () => {
    jest.useFakeTimers();
    let resolveContext!: (context: Awaited<ReturnType<typeof createTRPCContext>>) => void;
    jest.mocked(createTRPCContext).mockReturnValueOnce(
      new Promise(resolve => {
        resolveContext = resolve;
      }) as ReturnType<typeof createTRPCContext>
    );

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    await prefetch;
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();

    // Context resolving after the deadline must not trigger an orphaned query.
    resolveContext({ user: { id: 'user-1' } } as Awaited<ReturnType<typeof createTRPCContext>>);
    await jest.advanceTimersByTimeAsync(0);
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('skips context creation when the deadline elapses while resolving auth', async () => {
    jest.useFakeTimers();
    type ResolvedAuth = Awaited<ReturnType<typeof getUserFromAuth>>;
    let resolveAuth!: (auth: ResolvedAuth) => void;
    mockedGetUserFromAuth.mockReturnValueOnce(
      new Promise<ResolvedAuth>(resolve => {
        resolveAuth = resolve;
      })
    );

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    await prefetch;
    expect(createTRPCContext).not.toHaveBeenCalled();

    resolveAuth({ user: { id: 'user-1' }, authFailedResponse: null } as ResolvedAuth);
    await jest.advanceTimersByTimeAsync(0);
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
  });

  it('queries organizations at most once when the prefetch fails', async () => {
    jest.useFakeTimers();
    jest.mocked(createTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof createTRPCContext>>);
    const attempts = jest.fn().mockRejectedValue(new Error('Organization query failed'));
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: {
        listSidebar: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: attempts }) },
      },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(2000);
    await prefetch;

    expect(attempts).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
  });

  it('cancels the in-flight organizations query at the deadline', async () => {
    jest.useFakeTimers();
    let querySignal: AbortSignal | undefined;
    let aborted = false;
    const queryOptions = jest.fn((_input?: unknown, _options?: unknown) => ({
      queryKey: ['organizations'],
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        querySignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        });
      },
    }));
    jest.mocked(createTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof createTRPCContext>>);
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: { listSidebar: { queryOptions } },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(queryOptions).toHaveBeenCalledWith(undefined, { trpc: { abortOnUnmount: true } });
    expect(querySignal).toBeDefined();
    expect(querySignal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    const tree = await prefetch;

    expect(aborted).toBe(true);
    expect(querySignal?.aborted).toBe(true);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(hydratedQueryData(tree, ['organizations'])).toBeUndefined();
  });

  it('shares the full organization read on seat-bearing routes and derives the sidebar entry', async () => {
    jest.mocked(createTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof createTRPCContext>>);
    const sidebarQuery = jest.fn(() => {
      throw new Error('sidebar query must not run when derived');
    });
    const listQuery = jest.fn().mockResolvedValue([
      {
        organizationId: 'org-1',
        organizationName: 'Org 1',
        role: 'owner',
        inheritedChildren: [],
        memberCount: 2,
        balance: 5,
      },
    ]);
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: {
        list: {
          queryOptions: () => ({
            queryKey: ['organizations', 'list'],
            queryFn: listQuery,
          }),
        },
        listSidebar: {
          queryOptions: () => ({
            queryKey: ['organizations', 'listSidebar'],
            queryFn: sidebarQuery,
          }),
        },
      },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const tree = await PrefetchedOrganizations({
      pathname: '/profile',
      children: React.createElement('span', null, 'app shell'),
    });

    expect(listQuery).toHaveBeenCalledTimes(1);
    expect(sidebarQuery).not.toHaveBeenCalled();
    expect(hydratedQueryData(tree, ['organizations', 'listSidebar'])).toEqual([
      {
        organizationId: 'org-1',
        organizationName: 'Org 1',
        role: 'owner',
        inheritedChildren: [],
      },
    ]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('leaves no request-scoped query gc timers after a successful prefetch', async () => {
    jest.useFakeTimers();
    jest.mocked(createTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof createTRPCContext>>);
    const queryOptions = jest.fn(() => ({
      queryKey: ['organizations'],
      queryFn: () => Promise.resolve([{ id: 'org-1' }]),
    }));
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: { listSidebar: { queryOptions } },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const tree = await PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });

    expect(jest.getTimerCount()).toBe(0);
    expect(hydratedQueryData(tree, ['organizations'])).toEqual([{ id: 'org-1' }]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('ignores a query resolution that arrives after the deadline', async () => {
    jest.useFakeTimers();
    let resolveQuery!: (value: unknown) => void;
    jest.mocked(createTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof createTRPCContext>>);
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: {
        listSidebar: {
          queryOptions: () => ({
            queryKey: ['organizations'],
            queryFn: () =>
              new Promise(resolve => {
                resolveQuery = resolve;
              }),
          }),
        },
      },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    const tree = await prefetch;

    resolveQuery([{ id: 'late-org' }]);
    await jest.advanceTimersByTimeAsync(0);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(hydratedQueryData(tree, ['organizations'])).toBeUndefined();
  });
});
