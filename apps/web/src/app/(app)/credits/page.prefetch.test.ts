import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockCreditsPageClient = jest.fn(() => null);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  user: {
    getCreditBlocks: {
      queryOptions: () => ({
        queryKey: ['creditBlocks'],
        queryFn: () => Promise.resolve({ totalBalance_mUsd: 0 }),
      }),
    },
    getCreditPurchaseHistory: {
      queryOptions: (_input: unknown) => ({
        queryKey: ['purchaseHistory', 0],
        queryFn: () => Promise.resolve({ entries: [], nextCursor: null, previousCursor: null }),
      }),
    },
    getPaidCreditPolicy: {
      queryOptions: () => ({
        queryKey: ['policy'],
        queryFn: () => Promise.resolve({ creditExpiryPolicy: 'one_year' }),
      }),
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
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('seeds balance, history, and paid-credit policy so the loaded screen paints first', async () => {
    const CreditsPage = await loadPage();
    const page = await CreditsPage();

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(page, ['creditBlocks'])).toEqual({ totalBalance_mUsd: 0 });
    expect(hydratedQueryData(page, ['purchaseHistory', 0])).toEqual({
      entries: [],
      nextCursor: null,
      previousCursor: null,
    });
    expect(hydratedQueryData(page, ['policy'])).toEqual({ creditExpiryPolicy: 'one_year' });
    expect(collectElements(page).some(element => element.type === mockCreditsPageClient)).toBe(
      true
    );
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const CreditsPage = await loadPage();
    const page = await CreditsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(page).some(element => element.type === mockCreditsPageClient)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['creditBlocks'])).toBeUndefined();
  });
});
