jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
  getAuthorizedOrgContextOrSupport: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-name', () => ({
  getLiveOrganizationName: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-trial-status', () => ({
  getOrganizationTrialStatusForAuthorizedOrg: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    organizations: {
      trialStatus: {
        queryOptions: ({ organizationId }: { organizationId: string }) => ({
          queryKey: ['organizations', 'trialStatus', { organizationId }],
        }),
      },
    },
  }),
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
  return {
    OrganizationTrialWrapper: ({
      children,
      role,
      organizationId,
      organizationName,
    }: {
      children: React.ReactNode;
      role: string;
      organizationId: string;
      organizationName: string;
    }) =>
      ReactActual.createElement(
        'section',
        { 'data-role': role, 'data-org': organizationId, 'data-org-name': organizationName },
        children
      ),
  };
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
import type { SupportAccessReason } from '@kilocode/web-shared/lib/admin/support-access';
import type * as OrganizationTrialStatus from '@/lib/organizations/organization-trial-status';
import type * as Sentry from '@sentry/nextjs';

import type * as NextNavigation from 'next/navigation';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationByPageLayout as Layout } from './OrganizationByPageLayout';

type PageRenderProps = Parameters<Parameters<typeof Layout>[0]['render']>[0];

const previousReact = Reflect.get(globalThis, 'React');

const {
  getAuthorizedOrgContext: mockGetAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport: mockGetAuthorizedOrgContextOrSupport,
} = jest.requireMock<typeof OrganizationAuth>('@/lib/organizations/organization-auth');

const { getLiveOrganizationName: mockGetLiveOrganizationName } = jest.requireMock<
  typeof OrganizationName
>('@/lib/organizations/organization-name');
const { getOrganizationTrialStatusForAuthorizedOrg: mockGetTrialStatusForAuthorizedOrg } =
  jest.requireMock<typeof OrganizationTrialStatus>('@/lib/organizations/organization-trial-status');
const { captureException: mockCapture } = jest.requireMock<typeof Sentry>('@sentry/nextjs');
const { redirect: mockRedirect } = jest.requireMock<typeof NextNavigation>('next/navigation');
const mockAuth = jest.mocked(mockGetAuthorizedOrgContext);
const mockSupportAuth = jest.mocked(mockGetAuthorizedOrgContextOrSupport);

const mockOrganizationName = jest.mocked(mockGetLiveOrganizationName);
const mockRedirectFn = jest.mocked(mockRedirect);
const mockGetTrialStatus = jest.mocked(mockGetTrialStatusForAuthorizedOrg);
const mockCaptureExceptionFn = jest.mocked(mockCapture);
let OrganizationByPageLayout: typeof Layout;

function renderWithClient(element: React.ReactElement) {
  return renderToStaticMarkup(
    React.createElement(QueryClientProvider, { client: new QueryClient() }, element)
  );
}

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

describe('OrganizationByPageLayout', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetTrialStatus.mockResolvedValue(null);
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

      const html = renderWithClient(await OrganizationByPageLayout({ params, render }));

      expect(mockAuth).toHaveBeenCalledWith('org-1', undefined, {
        surface: 'server-component',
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

      const html = renderWithClient(
        await OrganizationByPageLayout({ params, render, supportRead })
      );

      expect(mockSupportAuth).toHaveBeenCalledWith('org-1', supportRead, undefined, {
        surface: 'server-component',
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

    const html = renderWithClient(await OrganizationByPageLayout({ params, render }));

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

    const html = renderWithClient(await OrganizationByPageLayout({ params, render }));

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

    const html = renderWithClient(await OrganizationByPageLayout({ params, render }));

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

      const html = renderWithClient(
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

      const html = renderWithClient(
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

      const html = renderWithClient(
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

      const html = renderWithClient(
        await OrganizationByPageLayout({ params, render, supportRead: '/organizations/[id]' })
      );

      expect(html).toContain('was revoked');
      expect(html).toContain('Request access');
    });

    it('does not offer a request for a page that is never available through support', async () => {
      mockAuth.mockResolvedValue(
        denied({ status: 403, reason: 'support_access_not_allowlisted', isPlatformAdmin: true })
      );

      const html = renderWithClient(await OrganizationByPageLayout({ params, render }));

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

      const html = renderWithClient(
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

  describe('trial status hydration', () => {
    const trialStatus = {
      status: 'trial_ending_soon' as const,
      daysRemaining: 7,
      trialEndsAt: '2026-06-08T00:00:00.000Z',
      plan: 'teams' as const,
      isParentManaged: false,
      checkoutOrganization: { id: 'org-1', name: 'Org One', plan: 'teams' as const },
    };
    function makeRender() {
      return jest.fn(() => React.createElement('div', null, 'organization content'));
    }

    function memberAuth(organizationId = 'org-1') {
      return {
        user: { role: 'owner', is_admin: false },
        organization: { ...organization, id: organizationId },
        access: { kind: 'member' as const, role: 'owner' as const },
      } as unknown as PageRenderProps['auth'];
    }

    function hydratedData(element: Awaited<ReturnType<typeof OrganizationByPageLayout>>) {
      expect(element.type).toBe(HydrationBoundary);
      const state = (element as React.ReactElement<{ state: Parameters<typeof hydrate>[1] }>).props
        .state;
      const client = new QueryClient();
      hydrate(client, state);
      return client;
    }

    it('seeds trial status under the client query key before hydration', async () => {
      const render = makeRender();
      const auth = memberAuth();
      mockAuth.mockResolvedValue({
        success: true,
        data: auth,
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      mockGetTrialStatus.mockResolvedValue(trialStatus);

      const element = await OrganizationByPageLayout({ params, render });
      const client = hydratedData(element);

      expect(mockGetTrialStatus).toHaveBeenCalledWith({
        organization: auth.organization,
        access: auth.access,
      });
      expect(
        client.getQueryData(['organizations', 'trialStatus', { organizationId: 'org-1' }])
      ).toEqual(trialStatus);
      expect(renderWithClient(element)).toContain('organization content');
    });

    it('hydrates the decoded URL organizationId when its case differs', async () => {
      const render = makeRender();
      const auth = memberAuth('org-1');
      mockAuth.mockResolvedValue({
        success: true,
        data: auth,
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      mockGetTrialStatus.mockResolvedValue(trialStatus);

      const element = await OrganizationByPageLayout({
        params: Promise.resolve({ id: 'ORG-1' }),
        render,
      });
      const client = hydratedData(element);

      expect(
        client.getQueryData(['organizations', 'trialStatus', { organizationId: 'org-1' }])
      ).toEqual(trialStatus);
      expect(
        client.getQueryData(['organizations', 'trialStatus', { organizationId: 'ORG-1' }])
      ).toEqual(trialStatus);
    });

    it('skips trial status hydration on the support usage-details early return', async () => {
      const render = makeRender();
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
      mockSupportAuth.mockResolvedValue({
        success: true,
        data: {
          user: { role: 'member', is_admin: true },
          organization,
          access,
        },
      } as unknown as Awaited<ReturnType<typeof getAuthorizedOrgContextOrSupport>>);

      const element = await OrganizationByPageLayout({
        params,
        render,
        supportRead: '/organizations/[id]/usage-details',
      });

      expect(mockGetTrialStatus).not.toHaveBeenCalled();
      expect(element.type).not.toBe(HydrationBoundary);
      expect(renderWithClient(element)).not.toContain('data-role');
    });

    it('does not block past the timeout when the trial read is slow', async () => {
      const render = makeRender();
      jest.useFakeTimers();
      try {
        mockAuth.mockResolvedValue({
          success: true,
          data: memberAuth(),
        } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
        mockGetTrialStatus.mockReturnValue(new Promise(() => {}));

        const pending = OrganizationByPageLayout({ params, render });
        await jest.advanceTimersByTimeAsync(1500);
        const element = await pending;
        const client = hydratedData(element);

        expect(
          client.getQueryData(['organizations', 'trialStatus', { organizationId: 'org-1' }])
        ).toBeUndefined();
        expect(mockCaptureExceptionFn).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports a trial status failure without failing the render', async () => {
      const render = makeRender();
      const failure = new Error('trial lookup unavailable');
      mockAuth.mockResolvedValue({
        success: true,
        data: memberAuth(),
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      mockGetTrialStatus.mockRejectedValue(failure);

      const element = await OrganizationByPageLayout({ params, render });
      const client = hydratedData(element);

      expect(mockCaptureExceptionFn).toHaveBeenCalledWith(failure);
      expect(
        client.getQueryData(['organizations', 'trialStatus', { organizationId: 'org-1' }])
      ).toBeUndefined();
      expect(renderWithClient(element)).toContain('organization content');
    });
  });
});
