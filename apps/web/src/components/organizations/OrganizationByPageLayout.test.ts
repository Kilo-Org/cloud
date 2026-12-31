jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
  getAuthorizedOrgContextOrSupport: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-name', () => ({
  getLiveOrganizationName: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-trial-status', () => ({
  ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS: 1500,
  organizationTrialStatusQueryKey: (organizationId: string) => [
    ['organizations', 'trialStatus'],
    { input: { organizationId }, type: 'query' },
  ],
  resolveOrganizationTrialStatus: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  signInUrlWithCallbackPath: jest.fn(),
}));
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('./SupportAccessRequestDialog', () => ({
  SupportAccessRequestDialog: () => null,
}));
jest.mock('@/lib/admin/require-admin-page', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AdminStepUpGate: ({ requirement }: { requirement: { reason: string } }) =>
      ReactActual.createElement('div', { 'data-step-up': requirement.reason }),
  };
});
jest.mock('./OrganizationTrialWrapper', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const { useOrganizationTrialStatusHydrated } = jest.requireActual(
    './organization-trial-status-hydration'
  ) as typeof OrganizationTrialStatusHydration;
  function OrganizationTrialWrapper({
    children,
    role,
    organizationId,
    organizationName,
  }: {
    children: React.ReactNode;
    role: string;
    organizationId: string;
    organizationName: string;
  }) {
    const trialStatusHydrated = useOrganizationTrialStatusHydrated();
    return ReactActual.createElement(
      'section',
      {
        'data-role': role,
        'data-org': organizationId,
        'data-org-name': organizationName,
        'data-trial-hydrated': String(trialStatusHydrated),
      },
      children
    );
  }
  return { OrganizationTrialWrapper };
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HydrationBoundary,
  QueryClient,
  QueryClientProvider,
  hydrate,
} from '@tanstack/react-query';
import type {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
} from '@/lib/organizations/organization-auth';
import type * as OrganizationAuth from '@/lib/organizations/organization-auth';
import type * as OrganizationName from '@/lib/organizations/organization-name';
import type * as OrganizationTrialStatus from '@/lib/organizations/organization-trial-status';
import type * as ServerComponentAuth from '@/lib/auth/server-component-auth';
import type * as Sentry from '@sentry/nextjs';
import type { SupportAccessReason } from '@kilocode/web-shared/lib/admin/support-access';

import type * as NextNavigation from 'next/navigation';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationByPageLayout as Layout } from './OrganizationByPageLayout';
import type * as OrganizationTrialStatusHydration from './organization-trial-status-hydration';
import { OrganizationTrialStatusHydratedSignal } from './organization-trial-status-hydration';

type PageRenderProps = Parameters<Parameters<typeof Layout>[0]['render']>[0];

const previousReact = Reflect.get(globalThis, 'React');

const {
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport: mockGetAuthorizedOrgContextOrSupport,
} = jest.requireMock<typeof OrganizationAuth>('@/lib/organizations/organization-auth');

const { getLiveOrganizationName: mockGetLiveOrganizationName } = jest.requireMock<
  typeof OrganizationName
>('@/lib/organizations/organization-name');
const { redirect: mockRedirect } = jest.requireMock<typeof NextNavigation>('next/navigation');
const { resolveOrganizationTrialStatus: mockResolveOrganizationTrialStatusRaw } = jest.requireMock<
  typeof OrganizationTrialStatus
>('@/lib/organizations/organization-trial-status');
const mockAuth = jest.mocked(mockGetAuthorizedOrgContext);
const mockSupportAuth = jest.mocked(mockGetAuthorizedOrgContextOrSupport);
const mockResolveOrganizationTrialStatus = jest.mocked(mockResolveOrganizationTrialStatusRaw);

const { getServerComponentAuth: mockGetServerComponentAuthRaw } = jest.requireMock<
  typeof ServerComponentAuth
>('@/lib/auth/server-component-auth');
const { captureException: mockCaptureExceptionRaw } =
  jest.requireMock<typeof Sentry>('@sentry/nextjs');
const mockCaptureException = jest.mocked(mockCaptureExceptionRaw);
const mockRequestAuth = { user: { id: 'user-1' } } as unknown as Awaited<
  ReturnType<typeof ServerComponentAuth.getServerComponentAuth>
>;
const mockGetServerComponentAuth = jest.mocked(mockGetServerComponentAuthRaw);
const mockOrganizationName = jest.mocked(mockGetLiveOrganizationName);
const mockRedirectFn = jest.mocked(mockRedirect);
let OrganizationByPageLayout: typeof Layout;

beforeAll(async () => {
  Reflect.set(globalThis, 'React', React);
  ({ OrganizationByPageLayout } = await import('./OrganizationByPageLayout'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});
const organization = { id: 'org-1', name: 'Org One' } as PageRenderProps['organization'];
const params = Promise.resolve({ id: 'org-1' });
const trialStatus = {
  status: 'trial_active' as const,
  daysRemaining: 10,
  trialEndsAt: '2026-01-03T00:00:00.000Z',
  plan: 'teams' as const,
  isParentManaged: false,
  checkoutOrganization: null,
};
const trialStatusQueryKey = (organizationId: string) => [
  ['organizations', 'trialStatus'],
  { input: { organizationId }, type: 'query' },
];

type TestElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type TestElement = React.ReactElement<TestElementProps>;

function stripDeferredHydration(node: React.ReactNode): React.ReactNode {
  if (!React.isValidElement<TestElementProps>(node)) return node;
  if (node.type === React.Suspense) return null;
  const children = React.Children.map(node.props.children, stripDeferredHydration);
  return React.cloneElement(node, undefined, children);
}

function renderWithQueryClient(element: React.ReactElement) {
  const client = new QueryClient();
  return renderToStaticMarkup(
    React.createElement(QueryClientProvider, { client }, stripDeferredHydration(element))
  );
}

function collectElements(node: React.ReactNode): TestElement[] {
  if (!React.isValidElement<TestElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

async function resolveDeferredHydration(node: React.ReactNode): Promise<TestElement> {
  const suspense = collectElements(node).find(element => element.type === React.Suspense);
  if (!suspense) throw new Error('missing deferred hydration boundary');
  const child = React.Children.toArray(suspense.props.children).find(
    (candidate): candidate is TestElement =>
      React.isValidElement<TestElementProps>(candidate) && typeof candidate.type === 'function'
  );
  if (!child) throw new Error('missing deferred hydration child');
  const resolved = await (child.type as (props: TestElementProps) => Promise<React.ReactNode>)(
    child.props
  );
  const boundary = collectElements(resolved).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return boundary;
}

async function hydrationState(node: React.ReactNode): Promise<Parameters<typeof hydrate>[1]> {
  return (await resolveDeferredHydration(node)).props.state as Parameters<typeof hydrate>[1];
}

function hydratedQueryDataFromState(
  state: Parameters<typeof hydrate>[1],
  key: readonly unknown[]
): unknown {
  const client = new QueryClient();
  hydrate(client, state);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

describe('OrganizationByPageLayout', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetServerComponentAuth.mockResolvedValue(mockRequestAuth);
    mockResolveOrganizationTrialStatus.mockResolvedValue(trialStatus);
  });

  it('hydrates trial status only for the canonical organization id', async () => {
    const rawId = 'ORG-1';
    const auth = {
      user: { role: 'owner', is_admin: false },
      organization,
      access: { kind: 'member' as const, role: 'owner' as const },
    } as unknown as PageRenderProps['auth'];
    mockAuth.mockResolvedValue({
      success: true,
      data: auth,
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const element = await OrganizationByPageLayout({
      params: Promise.resolve({ id: rawId }),
      render,
    });

    expect(mockResolveOrganizationTrialStatus).toHaveBeenCalledWith({
      organization,
      organizationId: organization.id,
      access: auth.access,
      requestAuth: mockRequestAuth,
      signal: expect.any(AbortSignal),
    });
    expect(mockResolveOrganizationTrialStatus).toHaveBeenCalledTimes(1);
    const state = await hydrationState(element);
    expect(hydratedQueryDataFromState(state, trialStatusQueryKey('org-1'))).toEqual(trialStatus);
    expect(hydratedQueryDataFromState(state, trialStatusQueryKey(rawId))).toBeUndefined();
  });

  it('returns authorized page content before an unresolved trial lookup completes', async () => {
    const auth = {
      user: { role: 'owner', is_admin: false },
      organization,
      access: { kind: 'member' as const, role: 'owner' as const },
    } as unknown as PageRenderProps['auth'];
    mockAuth.mockResolvedValue({
      success: true,
      data: auth,
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    let resolveTrialStatus: (value: typeof trialStatus) => void = () => {};
    mockResolveOrganizationTrialStatus.mockImplementation(
      () =>
        new Promise<typeof trialStatus>(resolve => {
          resolveTrialStatus = resolve;
        })
    );
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const element = await OrganizationByPageLayout({ params, render });

    expect(mockResolveOrganizationTrialStatus).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    const initialHtml = renderWithQueryClient(element);
    expect(initialHtml).toContain('organization content');
    expect(initialHtml).toContain('data-trial-hydrated="false"');
    resolveTrialStatus(trialStatus);
    const boundary = await resolveDeferredHydration(element);
    expect(
      collectElements(boundary.props.children).some(
        candidate => candidate.type === OrganizationTrialStatusHydratedSignal
      )
    ).toBe(true);
    expect(
      hydratedQueryDataFromState(
        boundary.props.state as Parameters<typeof hydrate>[1],
        trialStatusQueryKey('org-1')
      )
    ).toEqual(trialStatus);
  });

  it('aborts the slow trial-status prefetch at the SSR deadline and leaves hydration to the client', async () => {
    jest.useFakeTimers();
    try {
      const auth = {
        user: { role: 'owner', is_admin: false },
        organization,
        access: { kind: 'member' as const, role: 'owner' as const },
      } as unknown as PageRenderProps['auth'];
      mockAuth.mockResolvedValue({
        success: true,
        data: auth,
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      let receivedSignal: AbortSignal | undefined;
      let resolveTrialStatus: (value: typeof trialStatus) => void = () => {};
      mockResolveOrganizationTrialStatus.mockImplementation(
        ({ signal }: Parameters<typeof mockResolveOrganizationTrialStatus>[0]) => {
          receivedSignal = signal;
          return new Promise<typeof trialStatus>(resolve => {
            resolveTrialStatus = resolve;
          });
        }
      );
      const render = jest.fn(() => React.createElement('div', null, 'organization content'));

      const element = await OrganizationByPageLayout({ params, render });

      expect(render).toHaveBeenCalledTimes(1);
      expect(receivedSignal?.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1500);
      expect(receivedSignal?.aborted).toBe(true);
      resolveTrialStatus(trialStatus);
      const state = await hydrationState(element);
      expect(hydratedQueryDataFromState(state, trialStatusQueryKey('org-1'))).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports an unexpected trial-status prefetch failure once without hydrating an error', async () => {
    const auth = {
      user: { role: 'owner', is_admin: false },
      organization,
      access: { kind: 'member' as const, role: 'owner' as const },
    } as unknown as PageRenderProps['auth'];
    mockAuth.mockResolvedValue({
      success: true,
      data: auth,
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    let rejectTrialStatus: (reason: unknown) => void = () => {};
    mockResolveOrganizationTrialStatus.mockImplementation(
      () =>
        new Promise<typeof trialStatus>((_, reject) => {
          rejectTrialStatus = reject;
        })
    );
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const element = await OrganizationByPageLayout({ params, render });
    const failure = new Error('billing lookup failed');
    rejectTrialStatus(failure);
    const state = await hydrationState(element);

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(hydratedQueryDataFromState(state, trialStatusQueryKey('org-1'))).toBeUndefined();
  });

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'forwards inherited %s access to the page and trial wrapper',
    async (role: OrganizationRole) => {
      const auth = {
        user: { role, is_admin: false },
        organization,
        access: { kind: 'member' as const, role },
      } as unknown as PageRenderProps['auth'];
      mockAuth.mockResolvedValue({
        success: true,
        data: auth,
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      const render = jest.fn(({ role: pageRole, isGlobalAdmin }: PageRenderProps) =>
        React.createElement('div', null, `${pageRole}:${isGlobalAdmin}`)
      );

      const html = renderWithQueryClient(await OrganizationByPageLayout({ params, render }));

      expect(mockAuth).toHaveBeenCalledWith('org-1', undefined, {
        surface: 'server-component',
        resolvedAuth: mockRequestAuth,
      });
      expect(mockSupportAuth).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledWith({
        role,
        organization,
        isGlobalAdmin: false,
        isSupport: false,
        auth,
      });
      expect(html).toContain(`data-role="${role}"`);
      expect(html).toContain('data-org-name="Org One"');
      expect(html).toContain(`${role}:false`);
      expect(html).not.toContain('Support read access');
    }
  );

  it.each(['/organizations/[id]', '/organizations/[id]/usage-details'] as const)(
    'keeps support read access scoped to %s',
    async supportRead => {
      const access = {
        kind: 'support' as const,
        grantId: 'grant-12345678',
        organizationId: 'org-1',
        actionClass: 'support_read' as const,
        expiresAt: '2030-01-01T00:00:00.000Z',
        supportActionId: 'action-1',
        inventoryId: null,
        inheritedFromOrganizationId: null,
        inheritedFromOrganizationName: null,
      };
      const auth = {
        user: { role: 'member', is_admin: true },
        organization,
        access,
      } as unknown as PageRenderProps['auth'];
      mockSupportAuth.mockResolvedValue({
        success: true,
        data: auth,
      } as Awaited<ReturnType<typeof getAuthorizedOrgContextOrSupport>>);
      const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
        React.createElement('div', null, `${role}:${isGlobalAdmin}`)
      );

      const html = renderWithQueryClient(
        await OrganizationByPageLayout({ params, render, supportRead })
      );

      expect(mockSupportAuth).toHaveBeenCalledWith('org-1', supportRead, undefined, {
        surface: 'server-component',
        resolvedAuth: mockRequestAuth,
      });
      expect(mockAuth).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledWith({
        role: 'member',
        organization,
        isGlobalAdmin: false,
        isSupport: true,
        auth,
      });
      expect(html.includes('data-role="member"')).toBe(supportRead === '/organizations/[id]');
      expect(html).toContain('member:false');
      expect(html).toContain('Support read access');
      expect(html).not.toContain('data-role="owner"');
      expect(mockResolveOrganizationTrialStatus).toHaveBeenCalledTimes(
        supportRead === '/organizations/[id]' ? 1 : 0
      );
    }
  );

  it('forwards a guarded legacy staff owner grant from the authorization result', async () => {
    const auth = {
      user: { role: 'owner', is_admin: true },
      organization,
      access: { kind: 'legacy_admin' as const, role: 'owner' as const },
    } as unknown as PageRenderProps['auth'];
    mockAuth.mockResolvedValue({
      success: true,
      data: auth,
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
      React.createElement('div', null, `${role}:${isGlobalAdmin}`)
    );

    const html = renderWithQueryClient(await OrganizationByPageLayout({ params, render }));

    expect(render).toHaveBeenCalledWith({
      role: 'owner',
      organization,
      isGlobalAdmin: true,
      isSupport: false,
      auth,
    });
    expect(html).toContain('data-role="owner"');
    expect(html).toContain('owner:true');
    expect(html).not.toContain('Support read access');
  });

  it('keeps a staff member at their real role without a staff grant', async () => {
    const auth = {
      user: { role: 'member', is_admin: true },
      organization,
      access: { kind: 'member' as const, role: 'member' as const },
    } as unknown as PageRenderProps['auth'];
    mockAuth.mockResolvedValue({
      success: true,
      data: auth,
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
      React.createElement('div', null, `${role}:${isGlobalAdmin}`)
    );

    const html = renderWithQueryClient(await OrganizationByPageLayout({ params, render }));

    expect(render).toHaveBeenCalledWith({
      role: 'member',
      organization,
      isGlobalAdmin: true,
      isSupport: false,
      auth,
    });
    expect(html).toContain('data-role="member"');
    expect(html).not.toContain('data-role="owner"');
  });

  it('renders the step-up ceremony instead of redirecting when a staff proof is needed', async () => {
    const stepUp = { reason: 'step_up_required' };
    mockAuth.mockResolvedValue({
      success: false,
      nextResponse: { status: 403 },
      stepUp,
    } as unknown as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const html = renderToStaticMarkup(await OrganizationByPageLayout({ params, render }));

    expect(mockRedirectFn).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(html).toContain('data-step-up="step_up_required"');
    expect(html).not.toContain('organization content');
  });

  it.each([
    ['outside-allowlist', 'limited to the corporate network'],
    ['not-configured', 'not configured'],
  ] as const)(
    'renders the admin network refusal for %s instead of redirecting',
    async (reason, text) => {
      mockSupportAuth.mockResolvedValue({
        success: false,
        nextResponse: { status: 403 },
        adminNetworkDenial: reason,
      } as unknown as Awaited<ReturnType<typeof getAuthorizedOrgContextOrSupport>>);
      const render = jest.fn(() => React.createElement('div', null, 'organization content'));

      const html = renderToStaticMarkup(
        await OrganizationByPageLayout({ params, render, supportRead: '/organizations/[id]' })
      );

      expect(mockRedirectFn).not.toHaveBeenCalled();
      expect(mockOrganizationName).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
      expect(html).toContain('Access Denied');
      expect(html).toContain(text);
      expect(html).not.toContain('Request access');
      expect(html).not.toContain('organization content');
    }
  );

  describe('support access denial', () => {
    type AuthResult = Awaited<ReturnType<typeof getAuthorizedOrgContext>>;

    function denied(params: {
      status: number;
      reason: SupportAccessReason | null;

      isPlatformAdmin: boolean;
    }): AuthResult {
      return {
        success: false,
        nextResponse: { status: params.status },
        denial: params,
      } as unknown as AuthResult;
    }

    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    beforeEach(() => {
      mockOrganizationName.mockResolvedValue('Customer Org');
    });

    it('renders Access needed with a request action for an admin without a grant', async () => {
      mockSupportAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_grant_required', isPlatformAdmin: true })
      );

      const html = renderToStaticMarkup(
        await OrganizationByPageLayout({ params, render, supportRead: '/organizations/[id]' })
      );

      expect(mockRedirectFn).not.toHaveBeenCalled();
      expect(mockOrganizationName).toHaveBeenCalledWith('org-1');
      expect(render).not.toHaveBeenCalled();
      expect(html).toContain('Access needed');
      expect(html).toContain('Request access');
      expect(html).toContain('Customer Org');
      expect(html).not.toContain('Open organization dashboard');
      expect(html).not.toContain('href="/organizations/org-1"');
    });

    it('explains an expired grant', async () => {
      mockSupportAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_grant_expired', isPlatformAdmin: true })
      );

      const html = renderToStaticMarkup(
        await OrganizationByPageLayout({
          params,
          render,
          supportRead: '/organizations/[id]/usage-details',
        })
      );

      expect(html).toContain('expired');
      expect(html).toContain('href="/organizations/org-1"');
      expect(html).toContain('Request access');
    });

    it('explains a revoked grant', async () => {
      mockSupportAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_grant_revoked', isPlatformAdmin: true })
      );

      const html = renderToStaticMarkup(
        await OrganizationByPageLayout({ params, render, supportRead: '/organizations/[id]' })
      );

      expect(html).toContain('was revoked');
      expect(html).toContain('Request access');
    });

    it('does not offer a request for a page that is never available through support', async () => {
      mockAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_access_not_allowlisted', isPlatformAdmin: true })
      );

      const html = renderToStaticMarkup(await OrganizationByPageLayout({ params, render }));

      expect(mockRedirectFn).not.toHaveBeenCalled();
      expect(html).toContain('available through support access');
      expect(html).not.toContain('Request access');
      expect(html).toContain('href="/organizations/org-1"');
      expect(html).toContain('href="/admin/organizations/org-1"');
    });

    it('shows a retry message when the grant lookup failed', async () => {
      mockSupportAuth.mockResolvedValue(
        denied({ status: 503, reason: 'support_grant_lookup_failed', isPlatformAdmin: true })
      );

      const html = renderToStaticMarkup(
        await OrganizationByPageLayout({ params, render, supportRead: '/organizations/[id]' })
      );

      expect(html).toContain('Refresh the page to try again');
      expect(html).not.toContain('Request access');
      expect(html).not.toContain('Open organization dashboard');
    });

    it('redirects a non-admin to the profile page', async () => {
      mockAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_grant_required', isPlatformAdmin: false })
      );
      mockRedirectFn.mockImplementation(() => {
        throw new Error('NEXT_REDIRECT');
      });

      await expect(OrganizationByPageLayout({ params, render })).rejects.toThrow('NEXT_REDIRECT');
      expect(mockRedirectFn).toHaveBeenCalledWith('/profile');
      expect(render).not.toHaveBeenCalled();
    });

    it('keeps the profile redirect for a missing organization', async () => {
      mockAuth.mockResolvedValue(denied({ status: 404, reason: null, isPlatformAdmin: true }));
      mockRedirectFn.mockImplementation(() => {
        throw new Error('NEXT_REDIRECT');
      });

      await expect(OrganizationByPageLayout({ params, render })).rejects.toThrow('NEXT_REDIRECT');
      expect(mockRedirectFn).toHaveBeenCalledWith('/profile');
    });
  });
});
