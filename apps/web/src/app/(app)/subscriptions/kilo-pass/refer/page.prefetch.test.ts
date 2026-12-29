import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const SUMMARY_DATA = {
  subscriptionContext: {
    status: 'active',
    cadence: 'monthly',
    cancelAtPeriodEnd: true,
  },
  totals: {
    totalRewards: 0,
    pendingRewards: 0,
    appliedRewards: 0,
    totalRewardAmountUsd: 0,
    pendingRewardAmountUsd: 0,
    appliedRewardAmountUsd: 0,
  },
  referrerCap: {
    grantedRewards: 0,
    limit: 5,
    reached: false,
  },
  rewards: [],
};

const AUTH_RESPONSE = { user: { id: 'user-1' }, authFailedResponse: null };
const mockGetServerComponentUserOrRedirect =
  jest.fn<
    (redirect?: string) => Promise<{ auth: Record<string, unknown>; user: Record<string, unknown> }>
  >();
const mockCreateTRPCContext =
  jest.fn<(opts?: Record<string, unknown>) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockKiloPassReferralPageClient = jest.fn<() => React.ReactElement | null>(() => null);
const mockGetReferralRewardSummaryQueryOptions = jest.fn(
  (
    _input?: unknown,
    _options?: { trpc?: { abortOnUnmount?: boolean } }
  ): {
    queryKey: unknown[];
    queryFn: (ctx: { signal?: AbortSignal }) => Promise<unknown>;
  } => ({
    queryKey: ['kiloPass', 'getReferralRewardSummary'],
    queryFn: () => Promise.resolve(SUMMARY_DATA),
  })
);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  kiloPass: {
    getReferralRewardSummary: {
      queryOptions: mockGetReferralRewardSummaryQueryOptions,
    },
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
jest.mock('./KiloPassReferralPageClient', () => ({
  KiloPassReferralPageClient: mockKiloPassReferralPageClient,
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

describe('KiloPassReferralPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockKiloPassReferralPageClient.mockReset();
    mockKiloPassReferralPageClient.mockImplementation(() => null);
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: AUTH_RESPONSE,
      user: { id: 'user-1' },
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('seeds the reward summary into HydrationBoundary around the client page', async () => {
    const KiloPassReferralPage = await loadPage();
    const content = (await KiloPassReferralPage()) as PageElement;

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith();
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockGetReferralRewardSummaryQueryOptions).toHaveBeenCalledWith(undefined, {
      trpc: { abortOnUnmount: true },
    });
    expect(mockGetReferralRewardSummaryQueryOptions).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(content, ['kiloPass', 'getReferralRewardSummary'])).toEqual(
      SUMMARY_DATA
    );
    expect(
      collectElements(content).some(element => element.type === mockKiloPassReferralPageClient)
    ).toBe(true);
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const KiloPassReferralPage = await loadPage();

    await expect(KiloPassReferralPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockGetReferralRewardSummaryQueryOptions).not.toHaveBeenCalled();
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const KiloPassReferralPage = await loadPage();
    const content = (await KiloPassReferralPage()) as PageElement;

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      collectElements(content).some(element => element.type === mockKiloPassReferralPageClient)
    ).toBe(true);
    expect(hydratedQueryData(content, ['kiloPass', 'getReferralRewardSummary'])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const KiloPassReferralPage = await loadPage();
      const content = (await KiloPassReferralPage()) as PageElement;

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockKiloPassReferralPageClient)
      ).toBe(true);
      expect(hydratedQueryData(content, ['kiloPass', 'getReferralRewardSummary'])).toBeUndefined();
    }
  );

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
      const KiloPassReferralPage = await loadPage();
      const contentPromise = KiloPassReferralPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = (await contentPromise) as PageElement;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, ['kiloPass', 'getReferralRewardSummary'])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels in-flight prefetches at the deadline', async () => {
    jest.useFakeTimers();
    try {
      let signalAborted = false;
      mockGetReferralRewardSummaryQueryOptions.mockImplementationOnce(
        (
          _input?: unknown,
          options?: { trpc?: { abortOnUnmount?: boolean } }
        ): {
          queryKey: unknown[];
          queryFn: (ctx: { signal?: AbortSignal }) => Promise<unknown>;
        } => ({
          queryKey: ['kiloPass', 'getReferralRewardSummary'],
          queryFn: ({ signal }: { signal?: AbortSignal }) => {
            // Mirror @trpc/tanstack-react-query: only forward the AbortSignal when asked to.
            if (!options?.trpc?.abortOnUnmount) {
              return new Promise(() => {});
            }
            return new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                signalAborted = true;
                reject(new Error('aborted'));
              });
            });
          },
        })
      );
      const KiloPassReferralPage = await loadPage();
      const contentPromise = KiloPassReferralPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockGetReferralRewardSummaryQueryOptions).toHaveBeenCalledTimes(1);
      expect(signalAborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const content = (await contentPromise) as PageElement;

      expect(signalAborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, ['kiloPass', 'getReferralRewardSummary'])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
