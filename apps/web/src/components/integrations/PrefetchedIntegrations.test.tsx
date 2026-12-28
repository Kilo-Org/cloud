import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

Object.assign(globalThis, { React });

const PERSONAL_STATUSES = [{ platform: 'github', installed: true, installation: null }];
const ORG_STATUSES = [{ platform: 'slack', installed: false, installation: null }];
const GITHUB_AUTHORIZATION = { connected: true, revoked: false };

type SetupStatusInput = { organizationId?: string } | undefined;

const mockResolvedAuth = { user: { id: 'user-1' } } as unknown as GetAuthResponse;
const mockCreateTRPCContext =
  jest.fn<(opts: { resolvedAuth: GetAuthResponse }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockListSetupStatusQueryOptions = jest.fn((input: SetupStatusInput) => ({
  queryKey: ['platformIntegrations', 'listSetupStatus', input?.organizationId ?? 'personal'],
  queryFn: () => Promise.resolve(input?.organizationId ? ORG_STATUSES : PERSONAL_STATUSES),
}));
const mockGetUserAuthorizationQueryOptions = jest.fn(() => ({
  queryKey: ['githubApps', 'getUserAuthorization'],
  queryFn: () => Promise.resolve(GITHUB_AUTHORIZATION),
}));
const mockCreateTRPCOptionsProxy = jest.fn(() => ({
  platformIntegrations: {
    listSetupStatus: { queryOptions: mockListSetupStatusQueryOptions },
  },
  githubApps: {
    getUserAuthorization: { queryOptions: mockGetUserAuthorizationQueryOptions },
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

type PrefetchedIntegrationsComponent = (props: {
  organizationId?: string;
  resolvedAuth: GetAuthResponse;
  children?: React.ReactNode;
}) => Promise<React.ReactElement>;

let PrefetchedIntegrations: PrefetchedIntegrationsComponent;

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

beforeAll(async () => {
  PrefetchedIntegrations = (await import('./PrefetchedIntegrations'))
    .PrefetchedIntegrations as PrefetchedIntegrationsComponent;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
});

describe('PrefetchedIntegrations', () => {
  it('prefetches personal setup status and GitHub identity authorization', async () => {
    const child = React.createElement('div', { 'data-testid': 'child' });
    const page = await PrefetchedIntegrations({ resolvedAuth: mockResolvedAuth, children: child });

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: mockResolvedAuth });
    expect(mockListSetupStatusQueryOptions).toHaveBeenCalledWith(undefined);
    expect(mockGetUserAuthorizationQueryOptions).toHaveBeenCalledTimes(1);
    expect(
      hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', 'personal'])
    ).toEqual(PERSONAL_STATUSES);
    expect(hydratedQueryData(page, ['githubApps', 'getUserAuthorization'])).toEqual(
      GITHUB_AUTHORIZATION
    );
    expect(collectElements(page).some(element => element.props['data-testid'] === 'child')).toBe(
      true
    );
  });

  it('prefetches organization setup status without personal GitHub identity authorization', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const page = await PrefetchedIntegrations({
      organizationId,
      resolvedAuth: mockResolvedAuth,
      children: null,
    });

    expect(mockListSetupStatusQueryOptions).toHaveBeenCalledWith({ organizationId });
    expect(mockGetUserAuthorizationQueryOptions).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', organizationId])
    ).toEqual(ORG_STATUSES);
  });

  it('still renders children without hydration data when the prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const child = React.createElement('div', { 'data-testid': 'child' });
    const page = await PrefetchedIntegrations({ resolvedAuth: mockResolvedAuth, children: child });

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      hydratedQueryData(page, ['platformIntegrations', 'listSetupStatus', 'personal'])
    ).toBeUndefined();
    expect(collectElements(page).some(element => element.props['data-testid'] === 'child')).toBe(
      true
    );
  });
});
