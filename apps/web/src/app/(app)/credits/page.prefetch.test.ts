import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const AUTH_RESPONSE = { user: { id: 'user-1' } };
const mockGetServerComponentUserOrRedirect =
  jest.fn<
    (
      loggedOutRedirectUrl?: string
    ) => Promise<{ auth: Record<string, unknown>; user: Record<string, unknown> }>
  >();
const mockCreateTRPCContext =
  jest.fn<(args?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockCreditsPageClient = jest.fn(() => null);
function makeProxy(options: { reject?: unknown; hang?: boolean; autoTopUpReject?: unknown } = {}) {
  const run = <T>(value: T): Promise<T> => {
    if (options.hang) return new Promise<T>(() => {});
    if (options.reject !== undefined) return Promise.reject(options.reject);
    return Promise.resolve(value);
  };
  return {
    user: {
      getAutoTopUpPaymentMethod: {
        queryOptions: () => ({
          queryKey: ['autoTopUpPaymentMethod'],
          queryFn: () => {
            if (options.autoTopUpReject !== undefined) {
              return Promise.reject(options.autoTopUpReject);
            }
            return run({ enabled: true, amountCents: 2000, paymentMethod: null });
          },
        }),
      },
      getCreditSummary: {
        queryOptions: (_input: unknown) => ({
          queryKey: ['creditSummary'],
          queryFn: () =>
            run({ totalBalance_mUsd: 0, expiringCreditGroups: [], isFirstPurchase: false }),
        }),
      },
      getCreditDeductionHistory: {
        queryOptions: (_input: unknown) => ({
          queryKey: ['creditDeductions'],
          queryFn: () => run({ deductions: [], hasMore: false, nextCursor: null }),
        }),
      },
      getCreditPurchaseHistory: {
        queryOptions: (_input: unknown) => ({
          queryKey: ['purchaseHistory', 0],
          queryFn: () => run({ entries: [], nextCursor: null, previousCursor: null }),
        }),
      },
      getCreditGrantHistory: {
        queryOptions: (_input: unknown) => ({
          queryKey: ['creditGrants'],
          queryFn: () => run({ grants: [], hasMore: false }),
        }),
      },
      getPaidCreditPolicy: {
        queryOptions: () => ({
          queryKey: ['policy'],
          queryFn: () => run({ creditExpiryPolicy: 'one_year' }),
        }),
      },
    },
  };
}

const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => makeProxy());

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
jest.mock('./CreditsPageClient', () => ({
  __esModule: true,
  default: mockCreditsPageClient,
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

describe('CreditsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: AUTH_RESPONSE,
      user: AUTH_RESPONSE.user,
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('seeds balance summary, deduction history, purchase history, grant history, paid-credit policy, and auto top-up so the loaded screen paints first', async () => {
    const CreditsPage = await loadPage();
    const page = await CreditsPage();

    const createdClient = (
      mockCreateTRPCOptionsProxy.mock.calls[0]?.[0] as { queryClient?: QueryClient } | undefined
    )?.queryClient;
    expect(createdClient?.getDefaultOptions().queries?.gcTime).toBe(Infinity);
    expect(createdClient?.getDefaultOptions().queries?.retry).toBe(false);

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=/credits'
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ ctx: { user: { id: 'user-1' } } })
    );
    expect(hydratedQueryData(page, ['creditSummary'])).toEqual({
      totalBalance_mUsd: 0,
      expiringCreditGroups: [],
      isFirstPurchase: false,
    });
    expect(hydratedQueryData(page, ['creditDeductions'])).toEqual({
      deductions: [],
      hasMore: false,
      nextCursor: null,
    });
    expect(hydratedQueryData(page, ['purchaseHistory', 0])).toEqual({
      entries: [],
      nextCursor: null,
      previousCursor: null,
    });
    expect(hydratedQueryData(page, ['creditGrants'])).toEqual({ grants: [], hasMore: false });
    expect(hydratedQueryData(page, ['policy'])).toEqual({ creditExpiryPolicy: 'one_year' });
    expect(hydratedQueryData(page, ['autoTopUpPaymentMethod'])).toEqual({
      enabled: true,
      amountCents: 2000,
      paymentMethod: null,
    });
    expect(collectElements(page).some(element => element.type === mockCreditsPageClient)).toBe(
      true
    );
  });

  it('keeps the page and other hydrated queries when the auto top-up prefetch fails', async () => {
    const failure = new Error('auto top-up unavailable');
    mockCreateTRPCOptionsProxy.mockImplementationOnce(() =>
      makeProxy({ autoTopUpReject: failure })
    );
    const CreditsPage = await loadPage();
    const page = await CreditsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedQueryData(page, ['autoTopUpPaymentMethod'])).toBeUndefined();
    expect(hydratedQueryData(page, ['creditSummary'])).toEqual({
      totalBalance_mUsd: 0,
      expiringCreditGroups: [],
      isFirstPurchase: false,
    });
    expect(collectElements(page).some(element => element.type === mockCreditsPageClient)).toBe(
      true
    );
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const CreditsPage = await loadPage();

    await expect(CreditsPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
  });
});
