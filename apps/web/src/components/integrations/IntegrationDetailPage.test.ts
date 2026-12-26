import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockCaptureException = jest.fn();
const mockCreateTRPCContext = jest.fn<() => Promise<unknown>>();
const mockGetBitbucketStatus = jest.fn<() => Promise<unknown>>();
const mockBitbucketIntegrationDetails = jest.fn((_props: unknown) => null);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    bitbucket: {
      getStatus: {
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: ['organizations', 'bitbucket', 'getStatus', input],
          queryFn: () => mockGetBitbucketStatus(),
        }),
      },
    },
  },
}));

const STATUS_QUERY_KEY = ['organizations', 'bitbucket', 'getStatus', { organizationId: 'org-1' }];

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: jest.fn(),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@/components/integrations/BitbucketIntegrationDetails', () => ({
  BitbucketIntegrationDetails: mockBitbucketIntegrationDetails,
}));
jest.mock('@/components/PageLayout', () => ({ PageLayout: () => null }));
jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: () => null,
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/ui/card', () => ({ Card: () => null, CardContent: () => null }));

type PageElementProps = {
  children?: React.ReactNode;
  state?: unknown;
  organizationId?: string;
  error?: string;
};
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function loadHelper() {
  return (await import('./IntegrationDetailPage')).PrefetchedBitbucketIntegrationDetails;
}

describe('PrefetchedBitbucketIntegrationDetails', () => {
  const status = { integrationId: null, canManage: true };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetBitbucketStatus.mockResolvedValue(status);
  });

  it('hydrates the Bitbucket status for the integration details', async () => {
    const PrefetchedBitbucketIntegrationDetails = await loadHelper();

    const node = await PrefetchedBitbucketIntegrationDetails({
      organizationId: 'org-1',
      error: 'unauthorized',
    });

    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: { user: { id: 'user-1' } },
      })
    );
    expect(hydratedQueryData(node, STATUS_QUERY_KEY)).toEqual(status);
    const details = collectElements(node).find(
      element => element.type === mockBitbucketIntegrationDetails
    );
    expect(details?.props).toEqual({ organizationId: 'org-1', error: 'unauthorized' });
  });

  it('falls back to the client query when the server prefetch fails', async () => {
    const prefetchError = new Error('Bitbucket status unavailable');
    mockCreateTRPCContext.mockRejectedValueOnce(prefetchError);
    const PrefetchedBitbucketIntegrationDetails = await loadHelper();

    const node = await PrefetchedBitbucketIntegrationDetails({ organizationId: 'org-1' });

    expect(mockCaptureException).toHaveBeenCalledWith(prefetchError);
    expect(hydratedQueryData(node, STATUS_QUERY_KEY)).toBeUndefined();
    expect(
      collectElements(node).some(element => element.type === mockBitbucketIntegrationDetails)
    ).toBe(true);
  });

  it('renders the client query when the server prefetch exceeds its timeout', async () => {
    jest.useFakeTimers();
    mockGetBitbucketStatus.mockReturnValue(new Promise(() => undefined));
    try {
      const PrefetchedBitbucketIntegrationDetails = await loadHelper();
      const pending = PrefetchedBitbucketIntegrationDetails({ organizationId: 'org-1' });

      await jest.advanceTimersByTimeAsync(1500);
      const node = await pending;

      expect(hydratedQueryData(node, STATUS_QUERY_KEY)).toBeUndefined();
      expect(
        collectElements(node).some(element => element.type === mockBitbucketIntegrationDetails)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips context creation when loading modules outlives the deadline', async () => {
    const PrefetchedBitbucketIntegrationDetails = await loadHelper();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const pending = PrefetchedBitbucketIntegrationDetails({ organizationId: 'org-1' });
      nowSpy.mockReturnValue(2000);
      const node = await pending;

      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockGetBitbucketStatus).not.toHaveBeenCalled();
      expect(hydratedQueryData(node, STATUS_QUERY_KEY)).toBeUndefined();
      expect(
        collectElements(node).some(element => element.type === mockBitbucketIntegrationDetails)
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('skips the status query when context creation outlives the deadline', async () => {
    jest.useFakeTimers();
    mockCreateTRPCContext.mockImplementationOnce(
      () =>
        new Promise<unknown>(resolve => {
          setTimeout(() => resolve({ user: { id: 'user-1' } }), 1600);
        })
    );
    try {
      const PrefetchedBitbucketIntegrationDetails = await loadHelper();
      const pending = PrefetchedBitbucketIntegrationDetails({ organizationId: 'org-1' });

      await jest.advanceTimersByTimeAsync(1500);
      const node = await pending;
      await jest.advanceTimersByTimeAsync(100);
      await Promise.resolve();

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockGetBitbucketStatus).not.toHaveBeenCalled();
      expect(hydratedQueryData(node, STATUS_QUERY_KEY)).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
