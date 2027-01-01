import React, { Suspense } from 'react';
import type { AsyncLocalStorage as AsyncLocalStorageType } from 'node:async_hooks';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { QueryClient } from '@tanstack/react-query';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

type CacheStorage = Map<unknown, Map<string, unknown>>;

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof ReactModule;
  const { AsyncLocalStorage } = jest.requireActual('node:async_hooks') as {
    AsyncLocalStorage: typeof AsyncLocalStorageType;
  };
  const storage = new AsyncLocalStorage<CacheStorage>();
  return {
    ...actual,
    cache:
      <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
      (...args: Args): Result => {
        const cache = storage.getStore();
        if (!cache) return fn(...args);
        const key = JSON.stringify(args);
        const byFunction = cache.get(fn) ?? new Map<string, unknown>();
        if (byFunction.has(key)) return byFunction.get(key) as Result;
        const value = fn(...args);
        byFunction.set(key, value);
        cache.set(fn, byFunction);
        return value;
      },
    __cacheStorage: storage,
  };
});

const reactMock = jest.requireMock('react') as {
  __cacheStorage: AsyncLocalStorageType<CacheStorage>;
};
const cacheStorage = reactMock.__cacheStorage;

function withinServerRender<T>(fn: () => Promise<T>): Promise<T> {
  return cacheStorage.run(new Map(), fn);
}

Object.assign(globalThis, { React });

const RAW_ORG_ID = 'ORG_00000001';
const CANONICAL_ORG_ID = '00000000-0000-4000-8000-000000000001';
const FINDING_ID = '00000000-0000-4000-8000-000000000002';
const AUTH_RESPONSE = { user: { id: 'user-1' } };

const LIST_FINDINGS = {
  findings: [],
  totalCount: 0,
  runningCount: 0,
  concurrencyLimit: 3,
  activeAnalysisFindingIds: [],
  canStartAnalysis: true,
};
const STATS = {
  total: 0,
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  open: 0,
  fixed: 0,
  ignored: 0,
};
const LAST_SYNC = { lastSyncTime: null };
const FINDING = { id: FINDING_ID, status: 'open' };
const CONFIG = { hasConfig: true, isEnabled: true, slaEnabled: true };

const mockListFindingsQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['securityAgent', 'listFindings', input],
  queryFn: async () => LIST_FINDINGS,
}));
const mockGetStatsQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['securityAgent', 'getStats', input],
  queryFn: async () => STATS,
}));
const mockGetLastSyncTimeQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['securityAgent', 'getLastSyncTime', input],
  queryFn: async () => LAST_SYNC,
}));
let mockFindingResolver: () => Promise<unknown> = async () => FINDING;
let mockConfigResolver: () => Promise<unknown> = async () => CONFIG;
const mockGetFindingQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['securityAgent', 'getFinding', input],
  queryFn: () => mockFindingResolver(),
}));
const mockGetConfigQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['securityAgent', 'getConfig', input],
  queryFn: () => mockConfigResolver(),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    securityAgent: {
      listFindings: { queryOptions: mockListFindingsQueryOptions },
      getStats: { queryOptions: mockGetStatsQueryOptions },
      getLastSyncTime: { queryOptions: mockGetLastSyncTimeQueryOptions },
      getFinding: { queryOptions: mockGetFindingQueryOptions },
      getConfig: { queryOptions: mockGetConfigQueryOptions },
    },
  },
}));
const mockCreateTRPCContext =
  jest.fn<(args: { resolvedAuth: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<unknown>>();
const mockGetAuthorizedOrgContext = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCaptureException = jest.fn<(error: unknown) => void>();
const mockSecurityFindingsPage = jest.fn((_props: Record<string, unknown>) =>
  React.createElement('div', { 'data-testid': 'security-findings-page' })
);

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: mockGetServerComponentAuth,
}));
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
}));
jest.mock('@/components/security-agent/SecurityFindingsPage', () => ({
  SecurityFindingsPage: mockSecurityFindingsPage,
}));

type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function hasSecurityFindingsPage(node: React.ReactNode) {
  return collectElements(node).some(element => element.type === mockSecurityFindingsPage);
}

async function loadPage({
  id = encodeURIComponent(RAW_ORG_ID),
  search = {},
}: {
  id?: string;
  search?: Record<string, string | string[] | undefined>;
} = {}) {
  const { default: OrgFindingsPage } =
    await import('@/app/(app)/organizations/[id]/security-agent/findings/page');
  const element = OrgFindingsPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(search),
  });
  const suspense = collectElements(element).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing findings content');
  }
  return await (child.type as unknown as AsyncContent)(child.props);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindingResolver = async () => FINDING;
  mockConfigResolver = async () => CONFIG;
  mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
  mockGetAuthorizedOrgContext.mockResolvedValue({
    success: true,
    data: { organization: { id: CANONICAL_ORG_ID } },
  });
});

describe('Org findings page prefetch', () => {
  it('authorizes with the decoded id and prefetches findings queries with the canonical org id', async () => {
    const clearSpy = jest.spyOn(QueryClient.prototype, 'clear');
    const page = await loadPage();

    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();

    expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(RAW_ORG_ID, undefined, {
      surface: 'server-component',
      resolvedAuth: AUTH_RESPONSE,
    });
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockGetAuthorizedOrgContext.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateTRPCContext.mock.invocationCallOrder[0]
    );

    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockListFindingsQueryOptions).toHaveBeenCalledWith(
      {
        organizationId: CANONICAL_ORG_ID,
        status: 'open',
        severity: undefined,
        outcomeFilter: undefined,
        overdue: undefined,
        sortBy: 'severity_desc',
        repoFullName: undefined,
        limit: 10,
        offset: 0,
      },
      prefetchOptions
    );
    expect(mockGetStatsQueryOptions).toHaveBeenCalledWith(
      { organizationId: CANONICAL_ORG_ID },
      prefetchOptions
    );
    expect(mockGetLastSyncTimeQueryOptions).toHaveBeenCalledWith(
      { organizationId: CANONICAL_ORG_ID, repoFullName: undefined },
      prefetchOptions
    );
    expect(mockGetFindingQueryOptions).not.toHaveBeenCalled();
    expect(mockGetConfigQueryOptions).not.toHaveBeenCalled();

    expect(
      hydratedQueryData(page, [
        'securityAgent',
        'listFindings',
        {
          organizationId: CANONICAL_ORG_ID,
          status: 'open',
          sortBy: 'severity_desc',
          limit: 10,
          offset: 0,
        },
      ])
    ).toEqual(LIST_FINDINGS);
    expect(
      hydratedQueryData(page, ['securityAgent', 'getStats', { organizationId: CANONICAL_ORG_ID }])
    ).toEqual(STATS);
    expect(
      hydratedQueryData(page, [
        'securityAgent',
        'getLastSyncTime',
        { organizationId: CANONICAL_ORG_ID },
      ])
    ).toEqual(LAST_SYNC);
    expect(hasSecurityFindingsPage(page)).toBe(true);
  });

  it('starts findings queries in parallel without waiting for one another', async () => {
    const pending = deferred<unknown>();
    mockFindingResolver = () => pending.promise;

    const pagePromise = loadPage({ search: { findingId: FINDING_ID } });
    await flushMicrotasks();

    expect(mockListFindingsQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetStatsQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetLastSyncTimeQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetFindingQueryOptions).toHaveBeenCalledWith(
      { organizationId: CANONICAL_ORG_ID, id: FINDING_ID },
      { trpc: { abortOnUnmount: true } }
    );

    pending.resolve(FINDING);
    const page = await pagePromise;
    expect(
      hydratedQueryData(page, [
        'securityAgent',
        'getFinding',
        { organizationId: CANONICAL_ORG_ID, id: FINDING_ID },
      ])
    ).toEqual(FINDING);
  });

  it('runs config in parallel with other queries for SLA-only URLs and waits before listFindings', async () => {
    const config = deferred<unknown>();
    mockConfigResolver = () => config.promise;

    const pagePromise = loadPage({ search: { overdue: 'true' } });
    await flushMicrotasks();

    expect(mockGetConfigQueryOptions).toHaveBeenCalledWith(
      { organizationId: CANONICAL_ORG_ID },
      { trpc: { abortOnUnmount: true } }
    );
    expect(mockGetStatsQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetLastSyncTimeQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();

    config.resolve({ isEnabled: true, slaEnabled: false });
    const page = await pagePromise;

    expect(mockListFindingsQueryOptions).toHaveBeenCalledWith(
      {
        organizationId: CANONICAL_ORG_ID,
        status: 'open',
        severity: undefined,
        outcomeFilter: undefined,
        overdue: undefined,
        sortBy: 'severity_desc',
        repoFullName: undefined,
        limit: 10,
        offset: 0,
      },
      { trpc: { abortOnUnmount: true } }
    );
    expect(
      hydratedQueryData(page, [
        'securityAgent',
        'listFindings',
        {
          organizationId: CANONICAL_ORG_ID,
          status: 'open',
          sortBy: 'severity_desc',
          limit: 10,
          offset: 0,
        },
      ])
    ).toEqual(LIST_FINDINGS);
  });

  it('uses the resolved SLA setting for SLA sorts and skips listFindings when disabled', async () => {
    const disabledPage = await loadPage({ search: { sortBy: 'sla_due_at_asc' } });
    expect(mockListFindingsQueryOptions).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: { organization: { id: CANONICAL_ORG_ID } },
    });
    mockConfigResolver = async () => ({ isEnabled: false, slaEnabled: true });

    const offPage = await loadPage({ search: { overdue: 'true' } });
    expect(mockGetConfigQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetStatsQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetLastSyncTimeQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(disabledPage, [
        'securityAgent',
        'listFindings',
        {
          organizationId: CANONICAL_ORG_ID,
          status: 'open',
          sortBy: 'sla_due_at_asc',
          limit: 10,
          offset: 0,
        },
      ])
    ).toEqual(LIST_FINDINGS);
    expect(
      hydratedQueryData(offPage, [
        'securityAgent',
        'listFindings',
        {
          organizationId: CANONICAL_ORG_ID,
          status: 'open',
          overdue: true,
          sortBy: 'sla_due_at_asc',
          limit: 10,
          offset: 0,
        },
      ])
    ).toBeUndefined();
    expect(
      hydratedQueryData(offPage, [
        'securityAgent',
        'getStats',
        { organizationId: CANONICAL_ORG_ID },
      ])
    ).toEqual(STATS);
  });

  it('prefetches valid deep-linked findings and ignores expected NOT_FOUND errors', async () => {
    const foundPage = await loadPage({ search: { findingId: FINDING_ID } });
    expect(
      hydratedQueryData(foundPage, [
        'securityAgent',
        'getFinding',
        { organizationId: CANONICAL_ORG_ID, id: FINDING_ID },
      ])
    ).toEqual(FINDING);

    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: { organization: { id: CANONICAL_ORG_ID } },
    });
    mockFindingResolver = async () => {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Security finding not found' });
    };

    const missingPage = await loadPage({ search: { findingId: FINDING_ID } });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(missingPage, [
        'securityAgent',
        'getFinding',
        { organizationId: CANONICAL_ORG_ID, id: FINDING_ID },
      ])
    ).toBeUndefined();

    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: { organization: { id: CANONICAL_ORG_ID } },
    });
    await loadPage({ search: { findingId: 'not-a-uuid' } });
    expect(mockGetFindingQueryOptions).not.toHaveBeenCalled();
  });

  it('skips prefetch when URL decoding or authorization fails', async () => {
    const decodePage = await loadPage({ id: '%E0%A4%A' });
    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(decodePage, [
        'securityAgent',
        'getStats',
        { organizationId: CANONICAL_ORG_ID },
      ])
    ).toBeUndefined();
    expect(hasSecurityFindingsPage(decodePage)).toBe(true);

    jest.clearAllMocks();
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockGetAuthorizedOrgContext.mockResolvedValue({ success: false });

    const unauthorizedPage = await loadPage();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockGetStatsQueryOptions).not.toHaveBeenCalled();
    expect(hasSecurityFindingsPage(unauthorizedPage)).toBe(true);
  });

  it('renders the client page without hydration data when prefetch setup fails or times out', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const failedPage = await loadPage();
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      hydratedQueryData(failedPage, [
        'securityAgent',
        'getStats',
        { organizationId: CANONICAL_ORG_ID },
      ])
    ).toBeUndefined();
    expect(hasSecurityFindingsPage(failedPage)).toBe(true);

    jest.clearAllMocks();
    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: { organization: { id: CANONICAL_ORG_ID } },
    });
    mockCreateTRPCContext.mockImplementation(async () => {
      now += 5000;
      return { user: { id: 'user-1' } };
    });
    try {
      const timedOutPage = await loadPage();
      expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(timedOutPage, [
          'securityAgent',
          'getStats',
          { organizationId: CANONICAL_ORG_ID },
        ])
      ).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('skips SLA-resolved listFindings when config loading fails', async () => {
    mockConfigResolver = async () => {
      throw new Error('config read failed');
    };

    const page = await loadPage({ search: { overdue: 'true' } });

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();
    expect(
      hydratedQueryData(page, [
        'securityAgent',
        'listFindings',
        {
          organizationId: CANONICAL_ORG_ID,
          status: 'open',
          overdue: true,
          sortBy: 'sla_due_at_asc',
          limit: 10,
          offset: 0,
        },
      ])
    ).toBeUndefined();
    expect(
      hydratedQueryData(page, ['securityAgent', 'getStats', { organizationId: CANONICAL_ORG_ID }])
    ).toEqual(STATS);
  });

  it('prefetches non-SLA severity_asc lists without resolving config', async () => {
    await loadPage({ search: { sortBy: 'severity_asc' } });

    expect(mockGetConfigQueryOptions).not.toHaveBeenCalled();
    expect(mockListFindingsQueryOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: CANONICAL_ORG_ID,
        sortBy: 'severity_asc',
      }),
      { trpc: { abortOnUnmount: true } }
    );
  });

  it('reuses a fulfilled layout config promise without querying config again', async () => {
    await withinServerRender(async () => {
      const { rememberRequestSecurityAgentConfigPromise } =
        await import('@/lib/security-agent/server-prefetch-cache');
      rememberRequestSecurityAgentConfigPromise(CANONICAL_ORG_ID, Promise.resolve(CONFIG));
      const page = await loadPage({ search: { overdue: 'true' } });

      expect(mockGetConfigQueryOptions).not.toHaveBeenCalled();
      expect(mockListFindingsQueryOptions).toHaveBeenCalledTimes(1);
      expect(
        hydratedQueryData(page, [
          'securityAgent',
          'listFindings',
          {
            organizationId: CANONICAL_ORG_ID,
            status: 'open',
            overdue: true,
            sortBy: 'sla_due_at_asc',
            limit: 10,
            offset: 0,
          },
        ])
      ).toEqual(LIST_FINDINGS);
    });
  });

  it('reuses a rejected layout config promise without re-reporting or hydrating the SLA list', async () => {
    await withinServerRender(async () => {
      const { rememberRequestSecurityAgentConfigPromise } =
        await import('@/lib/security-agent/server-prefetch-cache');
      rememberRequestSecurityAgentConfigPromise(
        CANONICAL_ORG_ID,
        Promise.reject(new Error('shared config read failed'))
      );

      const page = await loadPage({ search: { overdue: 'true' } });

      expect(mockGetConfigQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(page, ['securityAgent', 'getStats', { organizationId: CANONICAL_ORG_ID }])
      ).toEqual(STATS);
    });
  });

  it('reuses a layout config rejection that settles before the page reads it', async () => {
    await withinServerRender(async () => {
      const { rememberRequestSecurityAgentConfigPromise } =
        await import('@/lib/security-agent/server-prefetch-cache');
      rememberRequestSecurityAgentConfigPromise(
        CANONICAL_ORG_ID,
        Promise.reject(new Error('settled config read failed'))
      );
      await flushMicrotasks();

      const page = await loadPage({ search: { overdue: 'true' } });

      expect(mockGetConfigQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockListFindingsQueryOptions).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(page, ['securityAgent', 'getStats', { organizationId: CANONICAL_ORG_ID }])
      ).toEqual(STATS);
    });
  });

  it('does not return early when config finishes after the deadline but before the timeout fires', async () => {
    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockConfigResolver = async () => {
      now += 5000;
      return CONFIG;
    };
    try {
      const page = await loadPage({ search: { overdue: 'true' } });
      expect(mockListFindingsQueryOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: CANONICAL_ORG_ID,
          overdue: true,
          sortBy: 'sla_due_at_asc',
        }),
        { trpc: { abortOnUnmount: true } }
      );
      expect(
        hydratedQueryData(page, [
          'securityAgent',
          'listFindings',
          {
            organizationId: CANONICAL_ORG_ID,
            status: 'open',
            overdue: true,
            sortBy: 'sla_due_at_asc',
            limit: 10,
            offset: 0,
          },
        ])
      ).toEqual(LIST_FINDINGS);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
