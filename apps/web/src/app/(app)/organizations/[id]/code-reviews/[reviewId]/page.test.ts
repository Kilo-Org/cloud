import React from 'react';
import { HydrationBoundary } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const REVIEW_ID = '00000000-0000-4000-8000-000000000002';
const DETAIL_QUERY_KEY = ['codeReviews', 'get', { reviewId: REVIEW_ID }];
const STREAM_QUERY_KEY = ['codeReviews', 'getReviewStreamInfo', { reviewId: REVIEW_ID }];
const STREAM_INFO_DATA = {
  success: true,
  cloudAgentSessionId: 'cloud-session',
  organizationId: ORG_ID,
  status: 'running',
  agentVersion: 'v2',
};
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
  streamInfo: STREAM_INFO_DATA,
};
const RESOLVED_AUTH = { user: { id: 'user-1' } };
let detailQueryExecutions = 0;
let streamQueryExecutions = 0;

const mockCreateTRPCContext =
  jest.fn<(options?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockCodeReviewDetailClient = jest.fn((_props: { reviewId: string }) => null);
type MockQueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
const mockGetQueryOptions = jest.fn((_input: { reviewId: string }): MockQueryOptions => ({
  queryKey: DETAIL_QUERY_KEY,
  queryFn: () => {
    detailQueryExecutions += 1;
    return Promise.resolve(REVIEW_DETAIL_DATA);
  },
}));
const mockGetStreamInfoQueryOptions = jest.fn(
  (_input: { reviewId: string; attemptId?: string }): MockQueryOptions => ({
    queryKey: STREAM_QUERY_KEY,
    queryFn: () => {
      streamQueryExecutions += 1;
      return Promise.resolve(STREAM_INFO_DATA);
    },
  })
);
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
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: mockGetServerComponentAuth,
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
    detailQueryExecutions = 0;
    streamQueryExecutions = 0;
    mockHeaders.mockResolvedValue(new Headers());
    mockGetServerComponentAuth.mockResolvedValue(RESOLVED_AUTH);
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('prefetches review detail and stream metadata after organization authorization', async () => {
    const { content } = await renderPage();

    expect(mockOrganizationByPageLayout).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: RESOLVED_AUTH });
    expect(mockGetQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(detailQueryExecutions).toBe(1);
    expect(streamQueryExecutions).toBe(0);
    expect(hydratedQueryData(content, DETAIL_QUERY_KEY)).toEqual(REVIEW_DETAIL_DATA);
    expect(hydratedQueryData(content, STREAM_QUERY_KEY)).toEqual(STREAM_INFO_DATA);
    expect(
      collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
    ).toBe(true);
  });

  it('hydrates the raw stream session even when the detail row is redacted', async () => {
    const rawStreamInfo = {
      ...STREAM_INFO_DATA,
      cloudAgentSessionId: 'raw-cloud-session',
    };
    mockGetQueryOptions.mockImplementationOnce(() => ({
      queryKey: DETAIL_QUERY_KEY,
      queryFn: () => {
        detailQueryExecutions += 1;
        return Promise.resolve({
          ...REVIEW_DETAIL_DATA,
          review: { ...REVIEW_DETAIL_DATA.review, rawIdsRedacted: true, session_id: null },
          streamInfo: rawStreamInfo,
        });
      },
    }));

    const { content } = await renderPage();

    expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(detailQueryExecutions).toBe(1);
    expect(streamQueryExecutions).toBe(0);
    expect(hydratedQueryData(content, STREAM_QUERY_KEY)).toEqual(rawStreamInfo);
    expect(hydratedQueryData(content, DETAIL_QUERY_KEY)).toMatchObject({
      review: { rawIdsRedacted: true, session_id: null },
    });
  });

  it('skips prefetch on RSC navigations', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));

    const { content } = await renderPage();

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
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
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(collectElements(rendered).some(element => element.type === HydrationBoundary)).toBe(
      false
    );
  });
});
