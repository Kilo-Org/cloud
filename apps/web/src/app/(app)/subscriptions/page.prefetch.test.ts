import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const SUBSCRIPTION_ID_1 = '00000000-0000-4000-8000-000000000001';
const SUBSCRIPTION_ID_2 = '00000000-0000-4000-8000-000000000002';
const SUBSCRIPTION_ID_3 = '00000000-0000-4000-8000-000000000003';

const AUTH = { user: { id: 'user-1' } };

function makeSubscription(
  id: string,
  overrides: Partial<{ status: string; canQueryUsage: boolean }> = {}
) {
  return {
    id,
    status: 'active',
    canQueryUsage: true,
    ...overrides,
  };
}

const mockGetServerComponentUserOrRedirect =
  jest.fn<
    (redirectUrl?: string) => Promise<{ auth: Record<string, unknown>; user: { id: string } }>
  >();
const mockCreateTRPCContext =
  jest.fn<(args?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockPersonalSubscriptions = jest.fn(() => null);

const mockListSubscriptionsQueryFn = jest.fn<() => Promise<unknown>>();
const mockGetUsageBatchQueryFn = jest.fn<(input: unknown) => Promise<unknown>>();
const mockListSubscriptionsQueryOptions = jest.fn(() => ({
  queryKey: ['codingPlans', 'listSubscriptions'],
  queryFn: mockListSubscriptionsQueryFn,
}));
const mockGetUsageBatchQueryOptions = jest.fn((input: { subscriptionIds: string[] }) => ({
  queryKey: ['codingPlans', 'getUsageBatch', input],
  queryFn: () => mockGetUsageBatchQueryFn(input),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  codingPlans: {
    listSubscriptions: { queryOptions: mockListSubscriptionsQueryOptions },
    getUsageBatch: { queryOptions: mockGetUsageBatchQueryOptions },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@/components/subscriptions/PersonalSubscriptions', () => ({
  PersonalSubscriptions: mockPersonalSubscriptions,
}));

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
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

async function loadPage() {
  return (await import('./page')).default;
}

describe('SubscriptionsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: AUTH,
      user: AUTH.user,
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockListSubscriptionsQueryFn.mockResolvedValue([]);
    mockGetUsageBatchQueryFn.mockResolvedValue({});
  });

  it('hydrates listSubscriptions and a sorted usage batch for eligible subscriptions', async () => {
    const subscriptions = [
      makeSubscription(SUBSCRIPTION_ID_3, { canQueryUsage: false }),
      makeSubscription(SUBSCRIPTION_ID_2),
      makeSubscription(SUBSCRIPTION_ID_1),
      makeSubscription(SUBSCRIPTION_ID_2),
    ];
    const usageData = { [SUBSCRIPTION_ID_1]: { ok: true }, [SUBSCRIPTION_ID_2]: { ok: true } };
    mockListSubscriptionsQueryFn.mockResolvedValue(subscriptions);
    mockGetUsageBatchQueryFn.mockResolvedValue(usageData);

    const SubscriptionsPage = await loadPage();
    const page = await SubscriptionsPage();

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=/subscriptions'
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    const createdClient = (
      mockCreateTRPCOptionsProxy.mock.calls[0]?.[0] as { queryClient?: QueryClient } | undefined
    )?.queryClient;
    expect(createdClient?.getDefaultOptions().queries?.gcTime).toBe(Infinity);
    expect(createdClient?.getDefaultOptions().queries?.retry).toBe(false);
    expect(mockGetUsageBatchQueryOptions).toHaveBeenCalledWith({
      subscriptionIds: [SUBSCRIPTION_ID_1, SUBSCRIPTION_ID_2],
    });
    expect(hydratedQueryData(page, ['codingPlans', 'listSubscriptions'])).toEqual(subscriptions);
    expect(
      hydratedQueryData(page, [
        'codingPlans',
        'getUsageBatch',
        { subscriptionIds: [SUBSCRIPTION_ID_1, SUBSCRIPTION_ID_2] },
      ])
    ).toEqual(usageData);
    expect(collectElements(page).some(element => element.type === mockPersonalSubscriptions)).toBe(
      true
    );
  });

  it('skips the usage batch when no subscription is usage-eligible', async () => {
    mockListSubscriptionsQueryFn.mockResolvedValue([
      makeSubscription(SUBSCRIPTION_ID_1, { canQueryUsage: false }),
      makeSubscription(SUBSCRIPTION_ID_2, { status: 'canceled' }),
    ]);

    const SubscriptionsPage = await loadPage();
    const page = await SubscriptionsPage();

    expect(mockGetUsageBatchQueryOptions).not.toHaveBeenCalled();
    expect(mockGetUsageBatchQueryFn).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['codingPlans', 'listSubscriptions'])).toEqual([
      makeSubscription(SUBSCRIPTION_ID_1, { canQueryUsage: false }),
      makeSubscription(SUBSCRIPTION_ID_2, { status: 'canceled' }),
    ]);
  });

  it('keeps listSubscriptions hydrated when the usage batch prefetch fails', async () => {
    const failure = new Error('quota provider unavailable');
    const subscriptions = [makeSubscription(SUBSCRIPTION_ID_1)];
    mockListSubscriptionsQueryFn.mockResolvedValue(subscriptions);
    mockGetUsageBatchQueryFn.mockRejectedValue(failure);

    const SubscriptionsPage = await loadPage();
    const page = await SubscriptionsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedQueryData(page, ['codingPlans', 'listSubscriptions'])).toEqual(subscriptions);
    expect(
      hydratedQueryData(page, [
        'codingPlans',
        'getUsageBatch',
        { subscriptionIds: [SUBSCRIPTION_ID_1] },
      ])
    ).toBeUndefined();
    expect(collectElements(page).some(element => element.type === mockPersonalSubscriptions)).toBe(
      true
    );
  });

  it('reports a listSubscriptions failure without failing the page', async () => {
    const failure = new Error('database unavailable');
    mockListSubscriptionsQueryFn.mockRejectedValue(failure);

    const SubscriptionsPage = await loadPage();
    const page = await SubscriptionsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(mockGetUsageBatchQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['codingPlans', 'listSubscriptions'])).toBeUndefined();
    expect(collectElements(page).some(element => element.type === mockPersonalSubscriptions)).toBe(
      true
    );
  });

  it('skips the usage batch when the deadline elapses before list resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveList: (value: unknown) => void = () => {};
      mockListSubscriptionsQueryFn.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveList = resolve;
          })
      );

      const SubscriptionsPage = await loadPage();
      const pagePromise = SubscriptionsPage();

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;
      resolveList([makeSubscription(SUBSCRIPTION_ID_1)]);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockGetUsageBatchQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const SubscriptionsPage = await loadPage();

    await expect(SubscriptionsPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
  });
});
