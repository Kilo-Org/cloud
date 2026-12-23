import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HydrationBoundary,
  QueryClient,
  QueryClientProvider,
  hydrate,
} from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getServerRenderTRPCContext } from '@/lib/auth/server-render-auth';
import * as Sentry from '@sentry/nextjs';
import {
  ORGANIZATIONS_PREFETCH_TIMEOUT_MS,
  PrefetchedOrganizations,
} from './PrefetchedOrganizations';

// The component relies on the automatic JSX runtime; jest's classic transform
// emits `React.createElement`, so expose React globally as the sibling
// `SidebarUserFooter.test.ts` does.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/lib/auth/server-render-auth', () => ({ getServerRenderTRPCContext: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: jest.fn(() => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: () => [] }) },
    },
  })),
}));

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
  it.each(['signed-in', 'signed-out', 'context-failed', 'org-prefetch-failed'] as const)(
    'only seeds a resolved user: %s',
    async state => {
      const user = { id: 'user-1' };
      const context = jest.mocked(getServerRenderTRPCContext);
      if (state === 'context-failed')
        context.mockRejectedValueOnce(new Error('Transient context failure'));
      else
        context.mockResolvedValueOnce({ user: state === 'signed-out' ? null : user } as Awaited<
          ReturnType<typeof getServerRenderTRPCContext>
        >);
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
      expect(queryClient.getQueryData(['user'])).toEqual(
        state === 'signed-in' || state === 'org-prefetch-failed' ? user : undefined
      );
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
});

describe('PrefetchedOrganizations prefetch bounds', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders without organizations data once the deadline elapses', async () => {
    jest.useFakeTimers();
    let rejectContext!: (error: Error) => void;
    jest.mocked(getServerRenderTRPCContext).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectContext = reject;
      }) as ReturnType<typeof getServerRenderTRPCContext>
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
    let resolveContext!: (context: Awaited<ReturnType<typeof getServerRenderTRPCContext>>) => void;
    jest.mocked(getServerRenderTRPCContext).mockReturnValueOnce(
      new Promise(resolve => {
        resolveContext = resolve;
      }) as ReturnType<typeof getServerRenderTRPCContext>
    );

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
    await prefetch;
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();

    // Context resolving after the deadline must not trigger an orphaned query.
    resolveContext({ user: { id: 'user-1' } } as Awaited<
      ReturnType<typeof getServerRenderTRPCContext>
    >);
    await jest.advanceTimersByTimeAsync(0);
    expect(createTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('queries organizations at most once when the prefetch fails', async () => {
    jest.useFakeTimers();
    jest.mocked(getServerRenderTRPCContext).mockResolvedValueOnce({
      user: { id: 'user-1' },
    } as Awaited<ReturnType<typeof getServerRenderTRPCContext>>);
    const attempts = jest.fn().mockRejectedValue(new Error('Organization query failed'));
    jest.mocked(createTRPCOptionsProxy).mockReturnValueOnce({
      organizations: {
        list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: attempts }) },
      },
    } as unknown as ReturnType<typeof createTRPCOptionsProxy>);

    const prefetch = PrefetchedOrganizations({
      children: React.createElement('span', null, 'app shell'),
    });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(2000);
    await prefetch;

    expect(attempts).toHaveBeenCalledTimes(1);
  });
});
