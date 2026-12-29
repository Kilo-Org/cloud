import React, { Suspense } from 'react';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { HydrationBoundary, QueryClient, QueryObserver, hydrate } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const RAW_ORG_ID = 'ORG_00000000_0008';
const AUTH_RESPONSE = { user: { id: 'user-1' } };

const WITH_MEMBERS_DATA = {
  id: ORG_ID,
  name: 'Acme Org',
  plan: 'enterprise',
  settings: {},
  members: [{ id: 'user-1', role: 'owner', status: 'active' }],
};
const BROWSER_FALLBACK_DATA = {
  ...WITH_MEMBERS_DATA,
  members: [{ id: 'user-1', role: 'owner', status: 'active' }],
  source: 'browser',
};

type QueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};

function withMembersQueryKey(organizationId: string) {
  return [['organizations', 'withMembers'], { input: { organizationId }, type: 'query' }] as const;
}

const defaultWithMembersQueryOptions = (
  input: { organizationId: string },
  _options?: { trpc?: { context?: { skipBatch?: boolean } } }
): QueryOptions => ({
  queryKey: withMembersQueryKey(input.organizationId),
  queryFn: () => Promise.resolve(WITH_MEMBERS_DATA),
});

const mockWithMembersQueryOptions = jest.fn(defaultWithMembersQueryOptions);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    withMembers: { queryOptions: mockWithMembersQueryOptions },
  },
}));
const mockCreateTRPCContext =
  jest.fn<(args?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockGetServerComponentAuth = jest.fn<() => Promise<unknown>>();
const mockCaptureException = jest.fn<(error: unknown) => void>();
const mockDashboard = jest.fn((_props: Record<string, unknown>) =>
  React.createElement('output', { 'data-dashboard': 'organization' })
);
const mockIsKiloEncryptEnabled = jest.fn(() => false);
const mockReadOrganizationSsoStatus =
  jest.fn<(organizationId: string) => Promise<Record<string, unknown> | false>>();

type LayoutRenderArgs = {
  role: string;
  organization: {
    id: string;
    name: string;
    settings: Record<string, unknown>;
    plan?: 'enterprise' | 'teams';
    parent_organization_id?: string | null;
  };
  isGlobalAdmin: boolean;
  isSupport: boolean;
  auth?: unknown;
};
type LayoutProps = {
  params: Promise<{ id: string }>;
  supportRead?: string;
  render: (args: LayoutRenderArgs) => React.ReactNode;
};

let mockLayoutAuthorized = true;
let mockLayoutArgs: LayoutRenderArgs;
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) => {
  if (!mockLayoutAuthorized) return React.createElement('div', null, 'access denied');
  return props.render(mockLayoutArgs);
});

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
jest.mock('@/lib/organizations/local-session-sync-policy', () => ({
  isLocalSessionSyncPolicyAvailable: () => false,
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  isKiloEncryptEnabled: mockIsKiloEncryptEnabled,
}));
jest.mock('@/lib/organizations/sso-status', () => ({
  readOrganizationSsoStatus: (organizationId: string) =>
    mockReadOrganizationSsoStatus(organizationId),
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/components/organizations/OrganizationDashboard', () => ({
  OrganizationDashboard: mockDashboard,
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
    throw new Error('missing organization dashboard content');
  }
  return await (child.type as unknown as AsyncContent)(child.props);
}

async function loadPageElement(id = RAW_ORG_ID) {
  const Page = (await import('@/app/(app)/organizations/[id]/page')).default;
  return await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) });
}

async function resolvePage(id = RAW_ORG_ID) {
  return await resolveContent(await loadPageElement(id));
}

async function settleObserver(observer: { getCurrentResult: () => { status: string } }) {
  for (let i = 0; i < 20 && observer.getCurrentResult().status === 'pending'; i += 1) {
    await Promise.resolve();
  }
}

function mountClientObserver(content: React.ReactNode, organizationId = ORG_ID) {
  const boundary = collectElements(content).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60 * 1000 } },
  });
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  let browserFetches = 0;
  const observer = new QueryObserver(client, {
    queryKey: withMembersQueryKey(organizationId),
    queryFn: async () => {
      browserFetches += 1;
      return BROWSER_FALLBACK_DATA;
    },
    retry: false,
  });
  return {
    client,
    observer,
    get browserFetches() {
      return browserFetches;
    },
  };
}

describe('OrganizationByIdPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWithMembersQueryOptions.mockReset();
    mockCreateTRPCContext.mockReset();
    mockGetServerComponentAuth.mockReset();
    mockCaptureException.mockReset();
    mockIsKiloEncryptEnabled.mockReset();
    mockReadOrganizationSsoStatus.mockReset();
    mockReadOrganizationSsoStatus.mockResolvedValue(false);
    mockLayoutAuthorized = true;
    mockLayoutArgs = {
      role: 'owner',
      organization: {
        id: ORG_ID,
        name: 'Acme Org',
        settings: {},
        plan: 'enterprise',
        parent_organization_id: null,
      },
      isGlobalAdmin: false,
      isSupport: false,
      auth: AUTH_RESPONSE,
    };
    mockGetServerComponentAuth.mockResolvedValue(AUTH_RESPONSE);
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockWithMembersQueryOptions.mockImplementation(defaultWithMembersQueryOptions);
    mockIsKiloEncryptEnabled.mockReturnValue(false);
  });

  it('hydrates organizations.withMembers for the canonical organization', async () => {
    const content = await resolvePage();
    const rendered = collectElements(content).find(element => element.type === mockDashboard);

    expect(mockGetServerComponentAuth).toHaveBeenCalled();
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockWithMembersQueryOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID },
      { trpc: { context: { skipBatch: true } } }
    );
    expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toEqual(WITH_MEMBERS_DATA);
    expect(hydratedQueryData(content, withMembersQueryKey(RAW_ORG_ID))).toBeUndefined();
    expect(rendered?.props).toMatchObject({
      organizationId: ORG_ID,
      role: 'owner',
      plan: 'enterprise',
    });

    const mounted = mountClientObserver(content);
    try {
      const unsubscribe = mounted.observer.subscribe(() => {});
      await settleObserver(mounted.observer);
      expect(mounted.observer.getCurrentResult().data).toEqual(WITH_MEMBERS_DATA);
      expect(mounted.browserFetches).toBe(0);
      unsubscribe();
      mounted.observer.destroy();
    } finally {
      mounted.client.clear();
    }
  });

  it('does not prefetch until the layout authorizes the organization', async () => {
    mockLayoutAuthorized = false;
    const pageElement = await loadPageElement();
    const layout = collectElements(pageElement).find(
      element => element.type === mockOrganizationByPageLayout
    );
    if (!layout) throw new Error('missing OrganizationByPageLayout');

    const rendered = mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);

    expect(renderToStaticMarkup(React.createElement('div', null, rendered))).toContain(
      'access denied'
    );
    expect(mockGetServerComponentAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockWithMembersQueryOptions).not.toHaveBeenCalled();
    expect(mockReadOrganizationSsoStatus).not.toHaveBeenCalled();
  });

  it('prefetches root enterprise SSO status in parallel with members without gating the dashboard', async () => {
    const members = Promise.withResolvers<typeof WITH_MEMBERS_DATA>();
    const sso = Promise.withResolvers<Record<string, unknown>>();
    mockWithMembersQueryOptions.mockReturnValueOnce({
      queryKey: withMembersQueryKey(ORG_ID),
      queryFn: () => members.promise,
    });
    mockReadOrganizationSsoStatus.mockReturnValueOnce(sso.promise);

    const pageElement = await loadPageElement();
    const contentPromise = resolveContent(pageElement);
    let contentSettled = false;
    void contentPromise.then(() => {
      contentSettled = true;
    });
    for (let i = 0; i < 20 && mockReadOrganizationSsoStatus.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }

    expect(mockReadOrganizationSsoStatus).toHaveBeenCalledWith(ORG_ID);
    expect(mockWithMembersQueryOptions).toHaveBeenCalledTimes(1);

    members.resolve(WITH_MEMBERS_DATA);
    const content = await contentPromise;
    expect(contentSettled).toBe(true);
    const rendered = collectElements(content).find(element => element.type === mockDashboard);
    const ssoConfigPromise = rendered?.props.ssoConfigPromise as Promise<unknown>;
    expect(ssoConfigPromise).toBeInstanceOf(Promise);
    expect(rendered?.props).toMatchObject({ organizationId: ORG_ID, role: 'owner' });

    sso.resolve({
      status: { isDomainVerified: true, hasConnection: true, domain: 'example.test' },
    });
    await expect(ssoConfigPromise).resolves.toEqual({
      kind: 'status',
      isDomainVerified: true,
      hasConnection: true,
      domain: 'example.test',
    });
  });

  it('resolves the enterprise SSO promise to false when no SSO configuration exists', async () => {
    mockReadOrganizationSsoStatus.mockResolvedValueOnce(false);

    const content = await resolvePage();
    const rendered = collectElements(content).find(element => element.type === mockDashboard);

    expect(mockReadOrganizationSsoStatus).toHaveBeenCalledWith(ORG_ID);
    await expect(rendered?.props.ssoConfigPromise as Promise<unknown>).resolves.toBe(false);
  });

  it('skips the SSO status prefetch for non-enterprise organizations', async () => {
    mockLayoutArgs.organization.plan = 'teams';

    const content = await resolvePage();
    const rendered = collectElements(content).find(element => element.type === mockDashboard);

    expect(mockReadOrganizationSsoStatus).not.toHaveBeenCalled();
    expect(rendered?.props).toMatchObject({ ssoConfigPromise: undefined });
  });

  it('skips the SSO status prefetch for support sessions', async () => {
    mockLayoutArgs.isSupport = true;

    const content = await resolvePage();
    const rendered = collectElements(content).find(element => element.type === mockDashboard);

    expect(mockReadOrganizationSsoStatus).not.toHaveBeenCalled();
    expect(rendered?.props).toMatchObject({ ssoConfigPromise: undefined });
  });

  it('loads child organization SSO status only after members confirms it is not inherited', async () => {
    mockLayoutArgs.organization.parent_organization_id = 'parent-org';
    const members = Promise.withResolvers<Record<string, unknown>>();
    mockWithMembersQueryOptions.mockReturnValueOnce({
      queryKey: withMembersQueryKey(ORG_ID),
      queryFn: () => members.promise,
    });

    const pageElement = await loadPageElement();
    const contentPromise = resolveContent(pageElement);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(mockReadOrganizationSsoStatus).not.toHaveBeenCalled();

    members.resolve({
      ...WITH_MEMBERS_DATA,
      effectiveSsoPolicy: {
        required: true,
        source: 'direct_parent',
        domains: ['example.test'],
        configurationError: false,
      },
    });
    const inheritedContent = await contentPromise;
    const inheritedRendered = collectElements(inheritedContent).find(
      element => element.type === mockDashboard
    );
    expect(inheritedRendered?.props).toMatchObject({ ssoConfigPromise: undefined });
    expect(mockReadOrganizationSsoStatus).not.toHaveBeenCalled();

    mockWithMembersQueryOptions.mockReturnValueOnce({
      queryKey: withMembersQueryKey(ORG_ID),
      queryFn: () =>
        Promise.resolve({
          ...WITH_MEMBERS_DATA,
          effectiveSsoPolicy: {
            required: true,
            source: 'self',
            domains: ['example.test'],
            configurationError: false,
          },
        }),
    });
    mockReadOrganizationSsoStatus.mockReturnValueOnce(
      Promise.resolve({ status: { isDomainVerified: false, hasConnection: false, domain: null } })
    );
    const ownPolicyContent = await resolvePage();
    const ownPolicyRendered = collectElements(ownPolicyContent).find(
      element => element.type === mockDashboard
    );
    expect(mockReadOrganizationSsoStatus).toHaveBeenCalledWith(ORG_ID);
    await expect(ownPolicyRendered?.props.ssoConfigPromise as Promise<unknown>).resolves.toEqual({
      kind: 'status',
      isDomainVerified: false,
      hasConnection: false,
      domain: null,
    });
  });

  it('falls back to the client SSO read when the server SSO status read fails', async () => {
    mockReadOrganizationSsoStatus.mockRejectedValueOnce(new Error('WorkOS unavailable'));

    const content = await resolvePage();
    const rendered = collectElements(content).find(element => element.type === mockDashboard);

    expect(collectElements(content).some(element => element.type === mockDashboard)).toBe(true);
    await expect(rendered?.props.ssoConfigPromise as Promise<unknown>).resolves.toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('resolves the SSO promise without blocking the dashboard when WorkOS misses the deadline', async () => {
    jest.useFakeTimers();
    try {
      mockReadOrganizationSsoStatus.mockReturnValueOnce(new Promise(() => {}));
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockReadOrganizationSsoStatus).toHaveBeenCalledWith(ORG_ID);
      const content = await contentPromise;
      const rendered = collectElements(content).find(element => element.type === mockDashboard);
      const ssoConfigPromise = rendered?.props.ssoConfigPromise as Promise<unknown>;
      expect(ssoConfigPromise).toBeInstanceOf(Promise);

      await jest.advanceTimersByTimeAsync(1500);
      await expect(ssoConfigPromise).resolves.toBeUndefined();
      expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toEqual(WITH_MEMBERS_DATA);
    } finally {
      jest.useRealTimers();
    }
  });

  it('renders a non-fetching Suspense fallback while the prefetch is pending', async () => {
    let resolveQuery: (value: unknown) => void = () => {};
    let queryStarted: () => void = () => {};
    const started = new Promise<void>(resolve => {
      queryStarted = resolve;
    });
    mockWithMembersQueryOptions.mockReturnValueOnce({
      queryKey: withMembersQueryKey(ORG_ID),
      queryFn: () =>
        new Promise(resolve => {
          resolveQuery = resolve;
          queryStarted();
        }),
    });
    const pageElement = await loadPageElement();
    const layout = collectElements(pageElement).find(
      element => element.type === mockOrganizationByPageLayout
    );
    if (!layout) throw new Error('missing OrganizationByPageLayout');

    const rendered = mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);
    const suspense = collectElements(rendered).find(element => element.type === Suspense);
    if (!suspense) throw new Error('missing Suspense');
    const fallbackMarkup = renderToStaticMarkup(suspense.props.fallback as React.ReactElement);
    expect(fallbackMarkup).toContain('aria-busy="true"');
    expect(fallbackMarkup).not.toContain('data-dashboard="organization"');

    await started;
    resolveQuery(WITH_MEMBERS_DATA);
    const child = React.Children.toArray(suspense.props.children)[0];
    if (!React.isValidElement<Record<string, unknown>>(child)) {
      throw new Error('missing organization dashboard content');
    }
    const content = await (child.type as unknown as AsyncContent)(child.props);
    expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toEqual(WITH_MEMBERS_DATA);
  });

  it('keeps the client query fallback when prefetching fails', async () => {
    const queryError = new Error('Failed to fetch');
    mockWithMembersQueryOptions.mockReturnValueOnce({
      queryKey: withMembersQueryKey(ORG_ID),
      queryFn: () => Promise.reject(queryError),
    });

    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(queryError);
    expect(collectElements(content).some(element => element.type === mockDashboard)).toBe(true);
    expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toBeUndefined();

    const mounted = mountClientObserver(content);
    try {
      const unsubscribe = mounted.observer.subscribe(() => {});
      await settleObserver(mounted.observer);
      expect(mounted.browserFetches).toBe(1);
      unsubscribe();
      mounted.observer.destroy();
    } finally {
      mounted.client.clear();
    }
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s context refusals to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));

      const content = await resolvePage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockDashboard)).toBe(true);
      expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toBeUndefined();
    }
  );

  it('cancels the prefetched query at the deadline', async () => {
    jest.useFakeTimers();
    try {
      let querySignal: AbortSignal | undefined;
      let aborted = false;
      mockWithMembersQueryOptions.mockReturnValueOnce({
        queryKey: withMembersQueryKey(ORG_ID),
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
      expect(collectElements(content).some(element => element.type === mockDashboard)).toBe(true);
      expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a context rejection that arrives after the deadline', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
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
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(collectElements(content).some(element => element.type === mockDashboard)).toBe(true);
      expect(hydratedQueryData(content, withMembersQueryKey(ORG_ID))).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
