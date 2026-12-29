import React, { Suspense } from 'react';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = 'test-organization-id';
const LIST_DATA = { items: [{ sessionId: 'session-1' }] };

const mockCreateTRPCContext =
  jest.fn<(options?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
let mockRscHeader: string | null = null;
const mockHeaders = jest.fn(async () => ({
  get: (name: string) => (name === 'rsc' ? mockRscHeader : null),
}));
const mockSessionsPageContent = jest.fn((_props: { organizationId?: string }) => null);
type QueryOptionsInput = { signal: AbortSignal };
type MockQueryOptions = {
  queryKey: unknown[];
  queryFn: (context: QueryOptionsInput) => Promise<unknown>;
};
const mockListQueryOptions = jest.fn((input: unknown, _options?: unknown): MockQueryOptions => ({
  queryKey: ['cliSessionsV2', 'list', input],
  queryFn: () => Promise.resolve(LIST_DATA),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  cliSessionsV2: {
    list: { queryOptions: mockListQueryOptions },
  },
}));

type LayoutRenderArgs = {
  organization: Record<string, unknown>;
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
};
type LayoutProps = {
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
let mockLayoutAuth: { organization: Record<string, unknown>; role: string };
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) =>
  props.render({
    organization: mockLayoutAuth.organization,
    role: mockLayoutAuth.role,
    isGlobalAdmin: false,
    isSupport: false,
  })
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
jest.mock('@/app/(app)/cloud/sessions/SessionsPageContent', () => ({
  SessionsPageContent: mockSessionsPageContent,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

async function resolveContent(pageElement: React.ReactNode): Promise<React.ReactNode> {
  const layout = collectElements(pageElement).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const rendered = mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);
  const suspense = collectElements(rendered).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing sessions content');
  }
  return await (child.type as unknown as AsyncContent)(child.props);
}

async function loadPageElement() {
  const Page = (await import('./page')).default;
  return await Page({ params: Promise.resolve({ id: ORG_ID }) });
}

async function resolvePage() {
  return await resolveContent(await loadPageElement());
}

const expectedInput = {
  limit: 50,
  orderBy: 'updated_at',
  organizationId: ORG_ID,
  createdOnPlatform: undefined,
  includeChildren: false,
  sharedOnly: false,
};
const prefetchOptions = { trpc: { abortOnUnmount: true } };

describe('OrganizationSessionsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRscHeader = null;
    mockGetServerComponentAuth.mockResolvedValue({ user: { id: 'user-1' } });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockListQueryOptions.mockImplementation((input: unknown) => ({
      queryKey: ['cliSessionsV2', 'list', input],
      queryFn: () => Promise.resolve(LIST_DATA),
    }));
    mockLayoutAuth = { organization: { id: ORG_ID }, role: 'owner' };
  });

  it('seeds the organization sessions list using the layout-resolved auth', async () => {
    const content = await resolvePage();

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({
      resolvedAuth: { user: { id: 'user-1' } },
    });
    expect(mockListQueryOptions).toHaveBeenCalledWith(expectedInput, prefetchOptions);
    expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toEqual(LIST_DATA);
    const rendered = collectElements(content).find(
      element => element.type === mockSessionsPageContent
    );
    expect(rendered?.props).toMatchObject({ organizationId: ORG_ID });
  });

  it('renders the client content without hydration when the prefetch query fails', async () => {
    const queryError = new Error('Failed to fetch');
    mockListQueryOptions.mockReturnValueOnce({
      queryKey: ['cliSessionsV2', 'list', expectedInput],
      queryFn: () => Promise.reject(queryError),
    });

    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(queryError);
    expect(collectElements(content).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
    expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
  });

  it('renders the client content without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(content).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
    expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const content = await resolvePage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockSessionsPageContent)
      ).toBe(true);
      expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
    }
  );

  it('skips server prefetch on client RSC navigations', async () => {
    mockRscHeader = '1';

    const content = await resolvePage();

    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockListQueryOptions).not.toHaveBeenCalled();
    expect(collectElements(content).some(element => element.type === mockSessionsPageContent)).toBe(
      true
    );
    expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
  });

  it('cancels an in-flight prefetch before dehydration when the timeout elapses', async () => {
    jest.useFakeTimers();
    try {
      let querySignal: AbortSignal | undefined;
      let aborted = false;
      mockListQueryOptions.mockReturnValueOnce({
        queryKey: ['cliSessionsV2', 'list', expectedInput],
        queryFn: ({ signal }: QueryOptionsInput) => {
          querySignal = signal;
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          });
        },
      });
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(querySignal).toBeDefined();
      expect(querySignal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      expect(aborted).toBe(true);
      expect(querySignal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockSessionsPageContent)
      ).toBe(true);
      expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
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
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
      expect(mockCreateTRPCContext).toHaveBeenCalledWith({
        resolvedAuth: { user: { id: 'user-1' } },
      });
      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockSessionsPageContent)
      ).toBe(true);
      expect(hydratedQueryData(content, ['cliSessionsV2', 'list', expectedInput])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
