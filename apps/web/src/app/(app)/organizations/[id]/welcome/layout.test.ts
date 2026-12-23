import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type * as TrpcServer from '@trpc/server';
import type * as OrganizationOnboardingChecklistModule from '@/lib/organizations/onboarding-checklist';

const ORG_ID = '123e4567-e89b-12d3-a456-426614174000';
const URL_ORG_ID = ORG_ID.toUpperCase();

const ONBOARDING_STATE = {
  sourceControlConnected: true,
  connectedPlatform: 'github' as const,
  codeReviewerEnabled: false,
  teamInvited: false,
};
const ONBOARDING_CHECKLIST = {
  steps: [
    { key: 'source-control', done: true },
    { key: 'code-reviewer', done: false },
    { key: 'invite-team', done: false },
  ],
  completedCount: 1,
  totalCount: 3,
  connectedPlatform: 'github' as const,
};

const mockGetAuthorizedOrgContext = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetOrganizationOnboardingStateForOrganization =
  jest.fn<(organization: unknown) => Promise<typeof ONBOARDING_STATE>>();
const mockGetOrganizationOnboardingState = jest.fn<(organizationId: string) => Promise<unknown>>();
const mockCaptureException = jest.fn();
const mockRedirect = jest.fn((url: string): never => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
const mockSignInUrlWithCallbackPath = jest.fn(async () => 'https://signin.example');
const mockAdminNetworkRefusalFor = jest.fn((_denial: unknown) => ({
  message: 'off the admin network',
}));
const mockAdminStepUpGate = jest.fn((_props: unknown) => null);
const mockAdminAccessDenied = jest.fn((_props: unknown) => null);
const mockOrganizationContextProvider = jest.fn((_props: unknown) => null);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
}));
jest.mock('@/lib/admin/require-admin-page', () => ({
  AdminStepUpGate: mockAdminStepUpGate,
}));
jest.mock('@/app/admin/components/AdminAccessDenied', () => ({
  AdminAccessDenied: mockAdminAccessDenied,
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-network', () => ({
  adminNetworkRefusalFor: mockAdminNetworkRefusalFor,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  signInUrlWithCallbackPath: mockSignInUrlWithCallbackPath,
}));
jest.mock('@/components/organizations/OrganizationContext', () => ({
  OrganizationContextProvider: mockOrganizationContextProvider,
}));
jest.mock('@/routers/root-router', () => {
  const { initTRPC } = jest.requireActual<typeof TrpcServer>('@trpc/server');
  const t = initTRPC.create();
  return {
    rootRouter: t.router({
      organizations: t.router({
        getOnboardingChecklist: t.procedure.query(() => null),
      }),
    }),
  };
});
jest.mock('@/lib/organizations/onboarding-checklist', () => {
  const actual = jest.requireActual<typeof OrganizationOnboardingChecklistModule>(
    '@/lib/organizations/onboarding-checklist'
  );
  return {
    ...actual,
    getOrganizationOnboardingStateForOrganization:
      mockGetOrganizationOnboardingStateForOrganization,
    getOrganizationOnboardingState: mockGetOrganizationOnboardingState,
  };
});

type LayoutProps = {
  children?: React.ReactNode;
  params: Promise<{ id: string }>;
};
type Layout = (props: LayoutProps) => Promise<React.ReactNode>;
type ElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type Element = React.ReactElement<ElementProps>;

// The layout module imports mocked bindings, which initialize after a static
// import would evaluate `layout.tsx`, so load it lazily.
async function loadLayout(): Promise<Layout> {
  return (await import('./layout')).default as Layout;
}

function collectElements(node: React.ReactNode): Element[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function expectedQueryKey(organizationId: string): readonly unknown[] {
  const trpc = createTRPCOptionsProxy({
    router: rootRouter,
    ctx: {} as TRPCContext,
    queryClient: new QueryClient(),
  });
  return trpc.organizations.getOnboardingChecklist.queryOptions({ organizationId }).queryKey;
}

function hydratedQueryData(node: React.ReactNode, queryKey: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(queryKey);
  client.clear();
  return data;
}

function authorizedResult() {
  return {
    success: true as const,
    data: {
      user: { id: 'user-1', role: 'owner', is_admin: false },
      organization: { id: ORG_ID, created_by_kilo_user_id: 'creator-1' },
    },
  };
}

function paramsFor(id: string): LayoutProps['params'] {
  return Promise.resolve({ id });
}

describe('WelcomeLayout onboarding checklist hydration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAuthorizedOrgContext.mockResolvedValue(authorizedResult());
    mockGetOrganizationOnboardingStateForOrganization.mockResolvedValue(ONBOARDING_STATE);
    mockGetOrganizationOnboardingState.mockRejectedValue(
      new Error('existing organization lookup must not run')
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('hydrates the checklist for canonical and decoded URL organization ids without re-querying', async () => {
    const WelcomeLayout = await loadLayout();
    const tree = await WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(URL_ORG_ID),
    });

    expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(
      URL_ORG_ID,
      ORGANIZATION_BILLING_ROLES,
      { surface: 'server-component' }
    );
    expect(mockGetOrganizationOnboardingStateForOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ id: ORG_ID, created_by_kilo_user_id: 'creator-1' })
    );
    expect(mockGetOrganizationOnboardingState).not.toHaveBeenCalled();

    expect(hydratedQueryData(tree, expectedQueryKey(ORG_ID))).toEqual(ONBOARDING_CHECKLIST);
    expect(hydratedQueryData(tree, expectedQueryKey(URL_ORG_ID))).toEqual(ONBOARDING_CHECKLIST);

    const provider = collectElements(tree).find(
      element => element.type === mockOrganizationContextProvider
    );
    expect(provider?.props.value).toEqual({ userRole: 'owner', isKiloAdmin: false });
  });

  it('hydrates only the canonical key when the URL id is already canonical', async () => {
    const WelcomeLayout = await loadLayout();
    const tree = await WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(ORG_ID),
    });

    expect(hydratedQueryData(tree, expectedQueryKey(ORG_ID))).toEqual(ONBOARDING_CHECKLIST);
  });

  it('short-circuits the checklist prefetch on every authorization denial branch', async () => {
    const WelcomeLayout = await loadLayout();

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 401 },
    });
    await expect(WelcomeLayout({ children: null, params: paramsFor(ORG_ID) })).rejects.toThrow(
      'NEXT_REDIRECT:https://signin.example'
    );
    expect(mockSignInUrlWithCallbackPath).toHaveBeenCalledTimes(1);

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 403 },
      stepUp: { action: 'organization.read' },
    });
    const stepUpTree = await WelcomeLayout({ children: null, params: paramsFor(ORG_ID) });
    expect(
      collectElements(stepUpTree).find(element => element.type === mockAdminStepUpGate)?.props
    ).toEqual({ requirement: { action: 'organization.read' } });

    const denial = { status: 403, reason: 'admin-network', isPlatformAdmin: true };
    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 403 },
      adminNetworkDenial: denial,
    });
    const denialTree = await WelcomeLayout({ children: null, params: paramsFor(ORG_ID) });
    expect(mockAdminNetworkRefusalFor).toHaveBeenCalledWith(denial);
    expect(
      collectElements(denialTree).find(element => element.type === mockAdminAccessDenied)?.props
    ).toEqual({ message: 'off the admin network' });

    mockGetAuthorizedOrgContext.mockResolvedValueOnce({
      success: false,
      nextResponse: { status: 404 },
    });
    await expect(WelcomeLayout({ children: null, params: paramsFor(ORG_ID) })).rejects.toThrow(
      'NEXT_REDIRECT:/profile'
    );

    expect(mockGetOrganizationOnboardingStateForOrganization).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('falls back to client fetching and reports non-timeout failures to Sentry', async () => {
    const failure = new Error('checklist backend unavailable');
    mockGetOrganizationOnboardingStateForOrganization.mockRejectedValueOnce(failure);
    const WelcomeLayout = await loadLayout();

    const tree = await WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(ORG_ID),
    });

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedQueryData(tree, expectedQueryKey(ORG_ID))).toBeUndefined();
    expect(collectElements(tree).some(element => element.type === HydrationBoundary)).toBe(true);
  });

  it('times out cleanly and ignores a late resolution', async () => {
    jest.useFakeTimers();
    let resolveState: (state: typeof ONBOARDING_STATE) => void = () => {};
    mockGetOrganizationOnboardingStateForOrganization.mockReturnValueOnce(
      new Promise(resolve => {
        resolveState = resolve;
      })
    );
    const WelcomeLayout = await loadLayout();

    const layoutPromise = WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(ORG_ID),
    });
    await jest.advanceTimersByTimeAsync(1500);
    const tree = await layoutPromise;

    resolveState(ONBOARDING_STATE);
    await jest.advanceTimersByTimeAsync(0);

    expect(hydratedQueryData(tree, expectedQueryKey(ORG_ID))).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores a late rejection after timing out', async () => {
    jest.useFakeTimers();
    let rejectState: (error: Error) => void = () => {};
    mockGetOrganizationOnboardingStateForOrganization.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectState = reject;
      })
    );
    const WelcomeLayout = await loadLayout();

    const layoutPromise = WelcomeLayout({
      children: React.createElement('span', null, 'wizard'),
      params: paramsFor(ORG_ID),
    });
    await jest.advanceTimersByTimeAsync(1500);
    const tree = await layoutPromise;

    rejectState(new Error('late checklist failure'));
    await jest.advanceTimersByTimeAsync(0);

    expect(hydratedQueryData(tree, expectedQueryKey(ORG_ID))).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
