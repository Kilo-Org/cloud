import React, { Suspense } from 'react';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const MODES_DATA = { modes: [{ id: 'mode-1', name: 'Review' }] };

const mockResolvedAuth = { user: { id: 'user-1' } };
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<typeof mockResolvedAuth>>();
const mockCaptureException = jest.fn();
const mockCustomModesLayout = jest.fn((_props: { organizationId: string; role: string }) => null);
type QueryOptions = {
  queryKey: unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
const mockModesListQueryOptions = jest.fn((input: unknown): QueryOptions => ({
  queryKey: ['organizations', 'modes', 'list', input],
  queryFn: () => Promise.resolve(MODES_DATA),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    modes: {
      list: { queryOptions: mockModesListQueryOptions },
    },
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
jest.mock('@/components/organizations/custom-modes/CustomModesLayout', () => ({
  CustomModesLayout: mockCustomModesLayout,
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
    throw new Error('missing custom modes content');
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

describe('OrganizationCustomModesPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentAuth.mockResolvedValue(mockResolvedAuth);
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockModesListQueryOptions.mockImplementation((input: unknown) => ({
      queryKey: ['organizations', 'modes', 'list', input],
      queryFn: () => Promise.resolve(MODES_DATA),
    }));
    mockLayoutAuth = { organization: { id: ORG_ID }, role: 'owner' };
  });

  it('seeds the organization modes list on first render', async () => {
    const content = await resolvePage();
    const scopedInput = { organizationId: ORG_ID };

    expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: mockResolvedAuth });
    expect(mockModesListQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(hydratedQueryData(content, ['organizations', 'modes', 'list', scopedInput])).toEqual(
      MODES_DATA
    );
    const rendered = collectElements(content).find(
      element => element.type === mockCustomModesLayout
    );
    expect(rendered?.props).toMatchObject({ organizationId: ORG_ID, role: 'owner' });
  });

  it('renders the client content without hydration when the prefetch query fails', async () => {
    const queryError = new Error('Failed to fetch');
    mockModesListQueryOptions.mockReturnValueOnce({
      queryKey: ['organizations', 'modes', 'list', { organizationId: ORG_ID }],
      queryFn: () => Promise.reject(queryError),
    });

    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(queryError);
    expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
      true
    );
    expect(
      hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
    ).toBeUndefined();
  });

  it('renders the client content without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
      true
    );
    expect(
      hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
    ).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const content = await resolvePage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
      expect(
        hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
      ).toBeUndefined();
    }
  );

  it('cancels an in-flight prefetch query before dehydration when the timeout elapses', async () => {
    jest.useFakeTimers();
    try {
      let querySignal: AbortSignal | undefined;
      let aborted = false;
      mockModesListQueryOptions.mockReturnValueOnce({
        queryKey: ['organizations', 'modes', 'list', { organizationId: ORG_ID }],
        queryFn: ({ signal }) => {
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
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
      expect(
        hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a late context rejection after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (reason: unknown) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips prefetch when the timeout elapses before auth resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveAuth: (auth: typeof mockResolvedAuth) => void = () => {};
      mockGetServerComponentAuth.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveAuth = resolve;
          })
      );
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockGetServerComponentAuth).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveAuth(mockResolvedAuth);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
      expect(
        hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a late auth rejection after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectAuth: (reason: unknown) => void = () => {};
      mockGetServerComponentAuth.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectAuth = reject;
          })
      );
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      rejectAuth(new Error('late auth failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCContext).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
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

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockCustomModesLayout)).toBe(
        true
      );
      expect(
        hydratedQueryData(content, ['organizations', 'modes', 'list', { organizationId: ORG_ID }])
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
