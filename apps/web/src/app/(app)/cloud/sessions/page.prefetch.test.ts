import React from 'react';
import { QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const LIST_DATA = { cliSessions: [{ session_id: 'session-1' }] };

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockSessionsPageContent = jest.fn((_props: Record<string, unknown>) => null);
const QUERY_OPTIONS = { trpc: { abortOnUnmount: true } };
const mockListQueryOptions = jest.fn((input: unknown, _options?: unknown) => ({
  queryKey: ['cliSessionsV2', 'list', input],
  queryFn: () => Promise.resolve(LIST_DATA),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  cliSessionsV2: {
    list: { queryOptions: mockListQueryOptions },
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
jest.mock('./SessionsPageContent', () => ({
  SessionsPageContent: mockSessionsPageContent,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const expectedInput = {
  limit: 50,
  orderBy: 'updated_at',
  organizationId: null,
  createdOnPlatform: undefined,
  includeChildren: false,
  sharedOnly: false,
};

async function loadPage() {
  const Page = (await import('./page')).default;
  return await Page();
}

describe('Personal SessionsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockListQueryOptions.mockImplementation((input: unknown) => ({
      queryKey: ['cliSessionsV2', 'list', input],
      queryFn: () => Promise.resolve(LIST_DATA),
    }));
  });

  it('seeds the personal sessions list with the client initial input', async () => {
    const page = await loadPage();

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockListQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockListQueryOptions).toHaveBeenCalledWith(expectedInput, QUERY_OPTIONS);
    expect(hydratedQueryData(page, ['cliSessionsV2', 'list', expectedInput])).toEqual(LIST_DATA);
    expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
  });

  it('renders the client content without hydration when the query fails', async () => {
    const queryError = new Error('Failed to fetch');
    mockListQueryOptions.mockReturnValueOnce({
      queryKey: ['cliSessionsV2', 'list', expectedInput],
      queryFn: () => Promise.reject(queryError),
    });

    const page = await loadPage();

    expect(mockCaptureException).toHaveBeenCalledWith(queryError);
    expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
  });

  it('reports the context failure and still renders the client content', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const page = await loadPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const page = await loadPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
        true
      );
      expect(hydratedQueryData(page, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
    }
  );

  it('suppresses AbortError cancellations from reporting', async () => {
    mockCreateTRPCContext.mockRejectedValue(
      Object.assign(new Error('aborted'), { name: 'AbortError' })
    );
    const page = await loadPage();

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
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
      const pagePromise = loadPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockListQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(page).some(element => element.type === mockSessionsPageContent)).toBe(
        true
      );
      expect(hydratedQueryData(page, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels the in-flight list query on timeout and ignores late failures', async () => {
    jest.useFakeTimers();
    const cancelSpy = jest.spyOn(QueryClient.prototype, 'cancelQueries');
    try {
      const pending = Promise.withResolvers<typeof LIST_DATA>();
      void pending.promise.catch(() => undefined);
      mockListQueryOptions.mockReturnValueOnce({
        queryKey: ['cliSessionsV2', 'list', expectedInput],
        queryFn: () => pending.promise,
      });
      const pagePromise = loadPage();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;

      expect(cancelSpy).toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();

      pending.reject(new Error('late session failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      cancelSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
