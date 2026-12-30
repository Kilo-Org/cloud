import React from 'react';
import { HydrationBoundary } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const REVIEW_ID = '00000000-0000-4000-8000-000000000002';
const DETAIL_QUERY_KEY = ['codeReviews', 'get', { reviewId: REVIEW_ID }];
const STREAM_QUERY_KEY = ['codeReviews', 'getReviewStreamInfo', { reviewId: REVIEW_ID }];
const REVIEW_DETAIL_DATA = {
  success: true,
  review: {
    id: REVIEW_ID,
    owned_by_organization_id: ORG_ID,
    session_id: null,
    rawIdsRedacted: true,
  },
  attempts: [],
  tokenUsage: { input: 0, output: 0, cached: 0 },
};
const STREAM_INFO_DATA = {
  success: true,
  cloudAgentSessionId: 'cloud-session',
  organizationId: ORG_ID,
  status: 'running',
  agentVersion: 'v2',
};

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockCodeReviewDetailClient = jest.fn((_props: { reviewId: string }) => null);
type MockQueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
type LoadedResultPart = { success: boolean; [key: string]: unknown };
type LoadedDetailResult = {
  detail: LoadedResultPart;
  streamInfo: LoadedResultPart;
};
let detailQueryFnCalls = 0;
let streamQueryFnCalls = 0;
const mockGetQueryOptions = jest.fn((_input: { reviewId: string }): MockQueryOptions => ({
  queryKey: DETAIL_QUERY_KEY,
  queryFn: () => {
    detailQueryFnCalls += 1;
    return Promise.resolve(REVIEW_DETAIL_DATA);
  },
}));
const mockGetStreamInfoQueryOptions = jest.fn(
  (_input: { reviewId: string; attemptId?: string }): MockQueryOptions => ({
    queryKey: STREAM_QUERY_KEY,
    queryFn: () => {
      streamQueryFnCalls += 1;
      return Promise.resolve(STREAM_INFO_DATA);
    },
  })
);
const mockLoadCodeReviewDetailWithStreamInfo =
  jest.fn<(ctx: Record<string, unknown>, reviewId: string) => Promise<LoadedDetailResult>>();
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  codeReviews: {
    get: { queryOptions: mockGetQueryOptions },
    getReviewStreamInfo: { queryOptions: mockGetStreamInfoQueryOptions },
  },
}));
let mockAuthorized = true;
const mockOrganizationByPageLayout = jest.fn(
  (props: {
    params: Promise<{ id: string; reviewId: string }>;
    render: (context: Record<string, unknown>) => React.ReactNode;
  }) =>
    mockAuthorized
      ? props.render({
          role: 'member',
          organization: { id: ORG_ID, name: 'Example Org' },
          isGlobalAdmin: false,
          isSupport: false,
          auth: {},
        })
      : React.createElement('div', null, 'denied')
);

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@/routers/code-reviews/code-reviews-router', () => ({
  loadCodeReviewDetailWithStreamInfo: (...args: [Record<string, unknown>, string]) =>
    mockLoadCodeReviewDetailWithStreamInfo(...args),
}));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/app/(app)/code-reviews/[reviewId]/CodeReviewDetailClient', () => ({
  CodeReviewDetailClient: mockCodeReviewDetailClient,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function renderLayout(page: React.ReactNode): React.ReactNode {
  const layout = collectElements(page).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) return page;
  return mockOrganizationByPageLayout(
    layout.props as Parameters<typeof mockOrganizationByPageLayout>[0]
  );
}

async function renderContent(page: React.ReactNode): Promise<React.ReactNode> {
  const content = collectElements(page).find(
    element => typeof element.type === 'function' && element.type !== mockOrganizationByPageLayout
  );
  if (!content || typeof content.type !== 'function') {
    throw new Error('missing organization review detail content');
  }
  return (content.type as (props: Record<string, unknown>) => Promise<React.ReactNode>)(
    content.props
  );
}

async function renderPage() {
  const Page = (await import('./page')).default;
  const page = await Page({ params: Promise.resolve({ id: ORG_ID, reviewId: REVIEW_ID }) });
  const rendered = renderLayout(page);
  return { page: rendered, content: await renderContent(rendered) };
}

describe('OrgCodeReviewDetailPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthorized = true;
    mockHeaders.mockResolvedValue(new Headers());
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    detailQueryFnCalls = 0;
    streamQueryFnCalls = 0;
    mockLoadCodeReviewDetailWithStreamInfo.mockResolvedValue({
      detail: REVIEW_DETAIL_DATA,
      streamInfo: STREAM_INFO_DATA,
    });
  });

  it('prefetches review detail and stream metadata after organization authorization', async () => {
    const { content } = await renderPage();

    expect(mockOrganizationByPageLayout).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      REVIEW_ID
    );
    expect(mockGetQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(detailQueryFnCalls).toBe(0);
    expect(streamQueryFnCalls).toBe(0);
    expect(hydratedQueryData(content, DETAIL_QUERY_KEY)).toEqual(REVIEW_DETAIL_DATA);
    expect(hydratedQueryData(content, STREAM_QUERY_KEY)).toEqual(STREAM_INFO_DATA);
    expect(
      collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
    ).toBe(true);
  });

  it('does not hydrate a redacted null session id as stream metadata', async () => {
    mockLoadCodeReviewDetailWithStreamInfo.mockResolvedValue({
      detail: {
        ...REVIEW_DETAIL_DATA,
        review: { ...REVIEW_DETAIL_DATA.review, rawIdsRedacted: true, session_id: null },
      },
      streamInfo: STREAM_INFO_DATA,
    });

    const { content } = await renderPage();

    expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(detailQueryFnCalls).toBe(0);
    expect(streamQueryFnCalls).toBe(0);
    expect(hydratedQueryData(content, STREAM_QUERY_KEY)).toEqual(STREAM_INFO_DATA);
    expect(hydratedQueryData(content, DETAIL_QUERY_KEY)).toMatchObject({
      review: { rawIdsRedacted: true, session_id: null },
    });
  });

  it('skips prefetch on RSC navigations', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));

    const { content } = await renderPage();

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, DETAIL_QUERY_KEY)).toBeUndefined();
    expect(hydratedQueryData(content, STREAM_QUERY_KEY)).toBeUndefined();
  });

  it('streams the organization shell before the review detail prefetch resolves', async () => {
    const Page = (await import('./page')).default;
    const page = await Page({ params: Promise.resolve({ id: ORG_ID, reviewId: REVIEW_ID }) });
    const rendered = renderLayout(page);

    const suspense = collectElements(rendered).find(element => element.type === React.Suspense);
    expect(suspense).toBeDefined();
    expect(suspense?.props.fallback).toBeTruthy();
    expect(
      collectElements(suspense).some(
        element =>
          typeof element.type === 'function' && element.type !== mockOrganizationByPageLayout
      )
    ).toBe(true);

    const content = await renderContent(rendered);
    expect(collectElements(content).some(element => element.type === HydrationBoundary)).toBe(true);
    expect(
      collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
    ).toBe(true);
  });

  it('does not prefetch when organization authorization fails', async () => {
    mockAuthorized = false;

    const Page = (await import('./page')).default;
    const page = await Page({ params: Promise.resolve({ id: ORG_ID, reviewId: REVIEW_ID }) });
    const rendered = renderLayout(page);

    expect(mockOrganizationByPageLayout).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(collectElements(rendered).some(element => element.type === HydrationBoundary)).toBe(
      false
    );
  });
});
