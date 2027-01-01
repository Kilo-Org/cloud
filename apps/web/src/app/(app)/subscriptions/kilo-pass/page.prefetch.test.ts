import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const STATE_DATA = {
  subscription: { paymentProvider: KiloPassPaymentProvider.Stripe },
  isEligibleForFirstMonthPromo: false,
};
const CREDITS_DATA = { entries: [], hasMore: false, cursor: null };
const SCHEDULED_DATA = { scheduledChange: null };
const BILLING_DATA = { entries: [], hasMore: false, cursor: null };

const AUTH = { user: { id: 'user-1' } };

const mockGetUserFromAuthOrRedirect = jest.fn<(redirectUrl?: string) => Promise<{ id: string }>>();
const mockGetServerComponentUserOrRedirect = jest.fn<
  (redirectUrl?: string) => Promise<{
    auth: Record<string, unknown>;
    user: { id: string };
  }>
>();
const mockGetKiloPassStateForUser =
  jest.fn<(...args: unknown[]) => Promise<{ paymentProvider: KiloPassPaymentProvider } | null>>();
const mockRedirect = jest.fn<(url: string) => void>();
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  kiloPass: {
    getState: { queryOptions: mockGetStateQueryOptions },
    getCreditHistory: { queryOptions: mockGetCreditHistoryQueryOptions },
    getScheduledChange: { queryOptions: mockGetScheduledChangeQueryOptions },
    getBillingHistory: { queryOptions: mockGetBillingHistoryQueryOptions },
  },
}));
const mockGetStateQueryFn = jest.fn<() => Promise<unknown>>();
const mockGetCreditHistoryQueryFn = jest.fn<() => Promise<unknown>>();
const mockGetScheduledChangeQueryFn = jest.fn<() => Promise<unknown>>();
const mockGetBillingHistoryQueryFn = jest.fn<() => Promise<unknown>>();
type QueryOptionsArg = { trpc?: { abortOnUnmount?: boolean } };
const mockGetStateQueryOptions = jest.fn((_input?: unknown, _options?: QueryOptionsArg) => ({
  queryKey: ['kiloPass', 'state'],
  queryFn: mockGetStateQueryFn,
}));
const mockGetCreditHistoryQueryOptions = jest.fn(
  (_input?: unknown, _options?: QueryOptionsArg) => ({
    queryKey: ['kiloPass', 'creditHistory'],
    queryFn: mockGetCreditHistoryQueryFn,
  })
);
const mockGetScheduledChangeQueryOptions = jest.fn(() => ({
  queryKey: ['kiloPass', 'scheduledChange'],
  queryFn: mockGetScheduledChangeQueryFn,
}));
const mockGetBillingHistoryQueryOptions = jest.fn(
  (_input?: unknown, _options?: QueryOptionsArg) => ({
    queryKey: ['kiloPass', 'billingHistory'],
    queryFn: mockGetBillingHistoryQueryFn,
  })
);
const mockKiloPassDetail = jest.fn((_props: Record<string, unknown>) => null);

jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/components/layouts/PageContainer', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    PageContainer: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement(ActualReact.Fragment, null, children),
  };
});
jest.mock('@/components/subscriptions/kilo-pass/KiloPassDetail', () => ({
  KiloPassDetail: mockKiloPassDetail,
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/kilo-pass/state', () => ({
  getKiloPassStateForUser: mockGetKiloPassStateForUser,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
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

function detailProps(node: React.ReactNode): Record<string, unknown> {
  const detail = collectElements(node).find(element => element.type === mockKiloPassDetail);
  if (!detail) throw new Error('missing KiloPassDetail');
  return detail.props;
}

async function loadPage() {
  return (await import('./page')).default;
}

function flushTasks() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe('KiloPassSubscriptionPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: AUTH,
      user: { id: 'user-1' },
    });
    mockGetKiloPassStateForUser.mockResolvedValue({
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    mockRedirect.mockImplementation(url => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetStateQueryFn.mockResolvedValue(STATE_DATA);
    mockGetCreditHistoryQueryFn.mockResolvedValue(CREDITS_DATA);
    mockGetScheduledChangeQueryFn.mockResolvedValue(SCHEDULED_DATA);
    mockGetBillingHistoryQueryFn.mockResolvedValue(BILLING_DATA);
  });

  it('hydrates state, credits, and billing history for Stripe', async () => {
    let resolveState: (value: unknown) => void = () => {};
    mockGetStateQueryFn.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveState = resolve;
        })
    );
    const Page = await loadPage();
    const pagePromise = Page();

    await flushTasks();

    expect(mockGetCreditHistoryQueryFn).toHaveBeenCalledTimes(1);
    expect(mockGetScheduledChangeQueryOptions).not.toHaveBeenCalled();
    expect(mockGetScheduledChangeQueryFn).not.toHaveBeenCalled();
    expect(mockGetBillingHistoryQueryFn).toHaveBeenCalledTimes(1);

    resolveState(STATE_DATA);
    const page = await pagePromise;

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=/subscriptions/kilo-pass'
    );
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: {
          user: { id: 'user-1' },
          preloadedKiloPassState: {
            userId: 'user-1',
            state: { paymentProvider: KiloPassPaymentProvider.Stripe },
          },
        },
      })
    );
    expect(hydratedQueryData(page, ['kiloPass', 'state'])).toEqual(STATE_DATA);
    expect(hydratedQueryData(page, ['kiloPass', 'creditHistory'])).toEqual(CREDITS_DATA);
    expect(hydratedQueryData(page, ['kiloPass', 'scheduledChange'])).toBeUndefined();
    expect(hydratedQueryData(page, ['kiloPass', 'billingHistory'])).toEqual(BILLING_DATA);
    expect(detailProps(page).initialPaymentProvider).toBe(KiloPassPaymentProvider.Stripe);
    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockGetStateQueryOptions).toHaveBeenCalledWith(undefined, prefetchOptions);
    expect(mockGetCreditHistoryQueryOptions).toHaveBeenCalledWith({}, prefetchOptions);
    expect(mockGetBillingHistoryQueryOptions).toHaveBeenCalledWith({}, prefetchOptions);
  });

  it.each([KiloPassPaymentProvider.AppStore, KiloPassPaymentProvider.GooglePlay])(
    'skips Stripe-only queries for %s subscriptions',
    async paymentProvider => {
      mockGetKiloPassStateForUser.mockResolvedValue({ paymentProvider });
      const Page = await loadPage();
      const page = await Page();

      expect(hydratedQueryData(page, ['kiloPass', 'state'])).toEqual(STATE_DATA);
      expect(hydratedQueryData(page, ['kiloPass', 'creditHistory'])).toEqual(CREDITS_DATA);
      expect(mockGetScheduledChangeQueryOptions).not.toHaveBeenCalled();
      expect(mockGetBillingHistoryQueryOptions).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['kiloPass', 'scheduledChange'])).toBeUndefined();
      expect(hydratedQueryData(page, ['kiloPass', 'billingHistory'])).toBeUndefined();
      expect(detailProps(page).initialPaymentProvider).toBe(paymentProvider);
    }
  );

  it('disables query GC timers on the per-request client', async () => {
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    try {
      const Page = await loadPage();
      await Page();

      expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 300000)).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const Page = await loadPage();

    await expect(Page()).rejects.toBe(redirectSentinel);
    expect(mockGetKiloPassStateForUser).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('redirects users without a subscription before creating a tRPC context', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue(null);
    const Page = await loadPage();

    await expect(Page()).rejects.toThrow('NEXT_REDIRECT:/subscriptions');
    expect(mockRedirect).toHaveBeenCalledWith('/subscriptions');
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('captures unexpected per-query prefetch failures', async () => {
    const outage = new Error('payments unavailable');
    mockGetBillingHistoryQueryFn.mockRejectedValue(outage);
    const Page = await loadPage();
    const page = await Page();

    expect(mockCaptureException).toHaveBeenCalledWith(outage);
    expect(hydratedQueryData(page, ['kiloPass', 'state'])).toEqual(STATE_DATA);
    expect(hydratedQueryData(page, ['kiloPass', 'billingHistory'])).toBeUndefined();
  });

  it('cancels in-flight queries at the deadline by default', async () => {
    jest.useFakeTimers();
    const cancelQueries = jest.spyOn(QueryClient.prototype, 'cancelQueries');
    try {
      mockGetStateQueryFn.mockImplementation(() => new Promise(() => {}));
      const Page = await loadPage();
      const pagePromise = Page();

      await jest.advanceTimersByTimeAsync(0);
      expect(cancelQueries).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;

      expect(cancelQueries).toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelQueries.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not report a per-query rejection that arrives after the deadline', async () => {
    jest.useFakeTimers();
    let rejectState: (error: unknown) => void = () => {};
    try {
      mockGetStateQueryFn.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectState = reject;
          })
      );
      const Page = await loadPage();
      const pagePromise = Page();

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;
      rejectState(new Error('aborted after deadline'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const Page = await loadPage();
      const pagePromise = Page();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(detailProps(page).initialPaymentProvider).toBe(KiloPassPaymentProvider.Stripe);
      expect(hydratedQueryData(page, ['kiloPass', 'state'])).toBeUndefined();
      expect(hydratedQueryData(page, ['kiloPass', 'creditHistory'])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
