import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

Object.assign(globalThis, { React });

const PERMISSION_STATUS = { hasIntegration: true, hasPermissions: true, integrationId: null };
const CONFIG = { hasConfig: true, isEnabled: true };

const mockResolvedAuth = { user: { id: 'user-1' } } as unknown as GetAuthResponse;
const mockCreateTRPCContext =
  jest.fn<(opts: { resolvedAuth: GetAuthResponse }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockGetRepositoriesQueryOptions = jest.fn();
const mockListActiveCommandsQueryOptions = jest.fn();
const mockPermissionQueryOptions = jest.fn(
  (input?: { organizationId?: string }, _options?: { trpc?: { abortOnUnmount?: boolean } }) => ({
    queryKey: ['securityAgent', 'getPermissionStatus', input?.organizationId ?? 'personal'],
    queryFn: () => Promise.resolve(PERMISSION_STATUS),
  })
);
const mockConfigQueryOptions = jest.fn(
  (input?: { organizationId?: string }, _options?: { trpc?: { abortOnUnmount?: boolean } }) => ({
    queryKey: ['securityAgent', 'getConfig', input?.organizationId ?? 'personal'],
    queryFn: () => Promise.resolve(CONFIG),
  })
);
const mockCreateTRPCOptionsProxy = jest.fn(() => ({
  securityAgent: {
    getPermissionStatus: {
      queryOptions: (
        input?: { organizationId?: string },
        options?: { trpc?: { abortOnUnmount?: boolean } }
      ) => mockPermissionQueryOptions(input, options),
    },
    getConfig: {
      queryOptions: (
        input?: { organizationId?: string },
        options?: { trpc?: { abortOnUnmount?: boolean } }
      ) => mockConfigQueryOptions(input, options),
    },
    getRepositories: { queryOptions: mockGetRepositoriesQueryOptions },
    listActiveCommands: { queryOptions: mockListActiveCommandsQueryOptions },
  },
  organizations: {
    securityAgent: {
      getPermissionStatus: {
        queryOptions: (
          input?: { organizationId?: string },
          options?: { trpc?: { abortOnUnmount?: boolean } }
        ) => mockPermissionQueryOptions(input, options),
      },
      getConfig: {
        queryOptions: (
          input?: { organizationId?: string },
          options?: { trpc?: { abortOnUnmount?: boolean } }
        ) => mockConfigQueryOptions(input, options),
      },
      getRepositories: { queryOptions: mockGetRepositoriesQueryOptions },
      listActiveCommands: { queryOptions: mockListActiveCommandsQueryOptions },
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

type PrefetchedSecurityAgentProviderComponent = (props: {
  organizationId?: string;
  resolvedAuth: GetAuthResponse;
  children?: React.ReactNode;
}) => Promise<React.ReactElement>;

let PrefetchedSecurityAgentProvider: PrefetchedSecurityAgentProviderComponent;

type ElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<ElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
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

beforeEach(async () => {
  jest.clearAllMocks();
  mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  PrefetchedSecurityAgentProvider = (await import('./PrefetchedSecurityAgentProvider'))
    .PrefetchedSecurityAgentProvider as PrefetchedSecurityAgentProviderComponent;
});

describe('PrefetchedSecurityAgentProvider', () => {
  it('prefetches only permission status and config for personal layouts', async () => {
    const clearSpy = jest.spyOn(QueryClient.prototype, 'clear');
    const child = React.createElement('div', { 'data-testid': 'child' });
    const page = await PrefetchedSecurityAgentProvider({
      resolvedAuth: mockResolvedAuth,
      children: child,
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: mockResolvedAuth });
    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockPermissionQueryOptions).toHaveBeenCalledWith(undefined, prefetchOptions);
    expect(mockConfigQueryOptions).toHaveBeenCalledWith(undefined, prefetchOptions);
    expect(mockGetRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(mockListActiveCommandsQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['securityAgent', 'getPermissionStatus', 'personal'])).toEqual(
      PERMISSION_STATUS
    );
    expect(hydratedQueryData(page, ['securityAgent', 'getConfig', 'personal'])).toEqual(CONFIG);
    expect(collectElements(page).some(element => element.props['data-testid'] === 'child')).toBe(
      true
    );
  });

  it('prefetches organization permission status and config with the owner id', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const page = await PrefetchedSecurityAgentProvider({
      organizationId,
      resolvedAuth: mockResolvedAuth,
      children: null,
    });

    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockPermissionQueryOptions).toHaveBeenCalledWith({ organizationId }, prefetchOptions);
    expect(mockConfigQueryOptions).toHaveBeenCalledWith({ organizationId }, prefetchOptions);
    expect(mockGetRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(mockListActiveCommandsQueryOptions).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(page, ['securityAgent', 'getPermissionStatus', organizationId])
    ).toEqual(PERMISSION_STATUS);
    expect(hydratedQueryData(page, ['securityAgent', 'getConfig', organizationId])).toEqual(CONFIG);
  });

  it('skips prefetch queries when context creation finishes after the deadline', async () => {
    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockCreateTRPCContext.mockImplementation(async () => {
      now += 5000;
      return { user: { id: 'user-1' } };
    });
    try {
      const page = await PrefetchedSecurityAgentProvider({
        resolvedAuth: mockResolvedAuth,
        children: null,
      });
      expect(mockPermissionQueryOptions).not.toHaveBeenCalled();
      expect(mockConfigQueryOptions).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(page, ['securityAgent', 'getPermissionStatus', 'personal'])
      ).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still renders children without hydration data when the prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const child = React.createElement('div', { 'data-testid': 'child' });
    const page = await PrefetchedSecurityAgentProvider({
      resolvedAuth: mockResolvedAuth,
      children: child,
    });

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      hydratedQueryData(page, ['securityAgent', 'getPermissionStatus', 'personal'])
    ).toBeUndefined();
    expect(collectElements(page).some(element => element.props['data-testid'] === 'child')).toBe(
      true
    );
  });
});
