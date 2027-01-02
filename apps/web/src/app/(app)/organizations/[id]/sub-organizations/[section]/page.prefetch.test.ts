import React from 'react';
import { HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const SUB_ORG_ID = '00000000-0000-4000-8000-000000000002';
const AUTH = { user: { id: 'user-1' } };
const QUERY_OPTIONS = { trpc: { abortOnUnmount: true } };

const mockGetServerComponentAuth = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();

const overviewOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'overview', input],
  queryFn: () => Promise.resolve({ overview: true }),
}));
const usageOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'usage', input],
  queryFn: () => Promise.resolve({ usage: true }),
}));
const creditsOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'credits', input],
  queryFn: () => Promise.resolve({ credits: true }),
}));
const peopleOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'people', input],
  queryFn: () => Promise.resolve({ people: true }),
}));
const modelPolicyOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'modelPolicy', input],
  queryFn: () => Promise.resolve({ modelPolicy: true }),
}));
const permissionsOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['subOrganizations', 'permissions', input],
  queryFn: () => Promise.resolve({ permissions: true }),
}));

const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    subOrganizations: {
      overview: { queryOptions: overviewOptions },
      usage: { queryOptions: usageOptions },
      credits: { queryOptions: creditsOptions },
      people: { queryOptions: peopleOptions },
      modelPolicy: { queryOptions: modelPolicyOptions },
      permissions: { queryOptions: permissionsOptions },
    },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: mockGetServerComponentAuth,
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('../SubOrganizationsPage', () => ({
  SubOrganizationsPage: () => null,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

async function loadPage(
  section: string,
  searchParams: Record<string, string> = {}
): Promise<React.ReactNode> {
  const Page = (await import('./page')).default;
  return await Page({
    params: Promise.resolve({ id: ORG_ID, section }),
    searchParams: Promise.resolve(searchParams),
  });
}

function hydratedQueryCount(page: React.ReactNode): number {
  const boundary = collectElements(page).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return (boundary.props.state as { queries?: unknown[] }).queries?.length ?? 0;
}

describe('OrganizationSubOrganizationSectionPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentAuth.mockResolvedValue(AUTH);
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('prefetches only the overview and 30-day spend queries on overview', async () => {
    const page = await loadPage('overview');

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    expect(overviewOptions).toHaveBeenCalledWith({ organizationId: ORG_ID }, QUERY_OPTIONS);
    expect(usageOptions).toHaveBeenCalledTimes(1);
    const usageInput = usageOptions.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(usageInput).toMatchObject({ organizationId: ORG_ID, granularity: 'day' });
    expect(usageOptions).toHaveBeenCalledWith(usageInput, QUERY_OPTIONS);
    expect(creditsOptions).not.toHaveBeenCalled();
    expect(peopleOptions).not.toHaveBeenCalled();
    expect(modelPolicyOptions).not.toHaveBeenCalled();
    expect(permissionsOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(2);
    expect(
      hydratedQueryData(page, ['subOrganizations', 'overview', { organizationId: ORG_ID }])
    ).toEqual({ overview: true });
  });

  it('prefetches only credit and 30-day spend queries on credits', async () => {
    const page = await loadPage('credits');

    expect(creditsOptions).toHaveBeenCalledWith({ organizationId: ORG_ID }, QUERY_OPTIONS);
    expect(usageOptions).toHaveBeenCalledTimes(1);
    expect(overviewOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(2);
  });

  it('prefetches only the default selected-period usage query on usage', async () => {
    const page = await loadPage('usage');

    expect(usageOptions).toHaveBeenCalledTimes(1);
    const usageInput = usageOptions.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(usageInput).toMatchObject({
      organizationId: ORG_ID,
      granularity: 'day',
      startDate: expect.any(String),
      endDate: expect.any(String),
    });
    expect(overviewOptions).not.toHaveBeenCalled();
    expect(creditsOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(1);
    expect(
      hydratedQueryData(page, [
        'subOrganizations',
        'usage',
        usageOptions.mock.calls[0]?.[0],
        'user-1',
      ])
    ).toEqual({ usage: true });
  });

  it('bounds usage queries with the shared read scope deadline', async () => {
    let remainingTimeoutMs: number | undefined;
    usageOptions.mockImplementationOnce((input: unknown, _options?: unknown) => ({
      queryKey: ['subOrganizations', 'usage', input],
      queryFn: () => {
        remainingTimeoutMs = currentUsageReadScope()?.remainingTimeoutMs();
        return Promise.resolve({ usage: true });
      },
    }));

    await loadPage('usage');

    expect(remainingTimeoutMs).toBeGreaterThan(0);
    expect(remainingTimeoutMs).toBeLessThanOrEqual(1500);
  });

  it('parses people search params into the people prefetch input', async () => {
    const page = await loadPage('people', {
      search: 'alice',
      subOrganization: SUB_ORG_ID,
      role: 'owner',
      status: 'pending',
      assignment: 'assigned',
      sort: 'membershipCount',
      direction: 'desc',
      page: '2',
    });

    expect(peopleOptions).toHaveBeenCalledWith(
      {
        organizationId: ORG_ID,
        search: 'alice',
        subOrganizationId: SUB_ORG_ID,
        role: 'owner',
        status: 'pending',
        assignment: 'assigned',
        sortBy: 'membershipCount',
        sortDirection: 'desc',
        page: 2,
      },
      QUERY_OPTIONS
    );
    expect(overviewOptions).not.toHaveBeenCalled();
    expect(usageOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(1);
  });

  it('skips prefetch when the session has no user', async () => {
    mockGetServerComponentAuth.mockResolvedValue({ user: undefined });

    const page = await loadPage('usage');

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(usageOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(0);
  });

  it('skips people prefetch when URL search filters are invalid', async () => {
    const page = await loadPage('people', { search: 'a'.repeat(201) });

    expect(peopleOptions).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(0);
  });

  it('prefetches only model policy on models', async () => {
    const page = await loadPage('models');

    expect(modelPolicyOptions).toHaveBeenCalledWith({ organizationId: ORG_ID }, QUERY_OPTIONS);
    expect(permissionsOptions).not.toHaveBeenCalled();
    expect(usageOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(1);
  });

  it('prefetches only permissions on permissions', async () => {
    const page = await loadPage('permissions');

    expect(permissionsOptions).toHaveBeenCalledWith({ organizationId: ORG_ID }, QUERY_OPTIONS);
    expect(modelPolicyOptions).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(1);
  });

  it('performs no prefetch work on distribute-funds', async () => {
    const page = await loadPage('distribute-funds');

    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(hydratedQueryCount(page)).toBe(0);
  });

  it('reports unexpected failures and keeps rendering without hydration data', async () => {
    const failure = new Error('overview unavailable');
    overviewOptions.mockReturnValueOnce({
      queryKey: ['subOrganizations', 'overview', { organizationId: ORG_ID }],
      queryFn: () => Promise.reject(failure),
    });

    const page = await loadPage('overview');

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedQueryCount(page)).toBe(1);
  });

  it.each(['BAD_REQUEST', 'NOT_FOUND', 'TIMEOUT'] as const)(
    'does not report expected %s refusals from the prefetch',
    async code => {
      overviewOptions.mockReturnValueOnce({
        queryKey: ['subOrganizations', 'overview', { organizationId: ORG_ID }],
        queryFn: () => Promise.reject(new TRPCError({ code })),
      });

      const page = await loadPage('overview');

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryCount(page)).toBe(1);
    }
  );

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const page = await loadPage('overview');

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryCount(page)).toBe(0);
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
      const pending = loadPage('overview');
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pending;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryCount(page)).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels in-flight queries on timeout and ignores late failures', async () => {
    jest.useFakeTimers();
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');
    try {
      const pending = Promise.withResolvers<{ overview: boolean }>();
      void pending.promise.catch(() => undefined);
      overviewOptions.mockReturnValueOnce({
        queryKey: ['subOrganizations', 'overview', { organizationId: ORG_ID }],
        queryFn: () => pending.promise,
      });
      const pagePromise = loadPage('overview');
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(cancelSpy).toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(page, [
          'subOrganizations',
          'usage',
          usageOptions.mock.calls[0]?.[0],
          'user-1',
        ])
      ).toEqual({ usage: true });

      pending.reject(new Error('late overview failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
