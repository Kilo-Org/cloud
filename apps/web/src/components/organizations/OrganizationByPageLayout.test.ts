jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
  getAuthorizedOrgContextOrSupport: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-name', () => ({
  getLiveOrganizationName: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-trial-status', () => ({
  resolveOrganizationTrialStatus: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: jest.fn(() => ({
    organizations: {
      trialStatus: {
        queryKey: ({ organizationId }: { organizationId: string }) => [
          'organizations',
          'trialStatus',
          { organizationId },
        ],
      },
    },
  })),
}));
jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ...actual,
    HydrationBoundary: ({ children }: { children?: React.ReactNode; state?: unknown }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
  };
});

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
import { QueryClient, hydrate } from '@tanstack/react-query';
import type * as ReactQuery from '@tanstack/react-query';
import type {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
} from '@/lib/organizations/organization-auth';
import type * as OrganizationAuth from '@/lib/organizations/organization-auth';
import type * as OrganizationName from '@/lib/organizations/organization-name';
import type { SupportAccessReason } from '@kilocode/web-shared/lib/admin/support-access';

import type * as NextNavigation from 'next/navigation';
import type * as NextSentry from '@sentry/nextjs';
import type * as TrpcTanstack from '@trpc/tanstack-react-query';
import type { OrganizationTrialStatus } from '@/lib/organizations/organization-trial-status';
import type * as OrganizationTrialStatusModule from '@/lib/organizations/organization-trial-status';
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
const { redirect: mockRedirect } = jest.requireMock<typeof NextNavigation>('next/navigation');
const mockAuth = jest.mocked(mockGetAuthorizedOrgContext);
const mockSupportAuth = jest.mocked(mockGetAuthorizedOrgContextOrSupport);

const mockOrganizationName = jest.mocked(mockGetLiveOrganizationName);
const mockRedirectFn = jest.mocked(mockRedirect);
const { resolveOrganizationTrialStatus: mockResolveOrganizationTrialStatusFn } = jest.requireMock<
  typeof OrganizationTrialStatusModule
>('@/lib/organizations/organization-trial-status');
const mockResolveTrialStatus = jest.mocked(mockResolveOrganizationTrialStatusFn);
const { captureException: mockCaptureExceptionFn } =
  jest.requireMock<typeof NextSentry>('@sentry/nextjs');
const mockCaptureException = jest.mocked(mockCaptureExceptionFn);
const { createTRPCOptionsProxy: mockCreateTRPCOptionsProxyFn } = jest.requireMock<
  typeof TrpcTanstack
>('@trpc/tanstack-react-query');
const mockCreateTRPCOptionsProxy = jest.mocked(mockCreateTRPCOptionsProxyFn);
const { HydrationBoundary: MockHydrationBoundary } =
  jest.requireMock<typeof ReactQuery>('@tanstack/react-query');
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
const trialStatus: OrganizationTrialStatus = {
  status: 'trial_active',
  daysRemaining: 6,
  trialEndsAt: '2026-01-11T00:00:00.000Z',
  plan: 'teams',
  isParentManaged: false,
  checkoutOrganization: { id: 'org-1', name: 'Org One', plan: 'teams' },
};
const trialStatusQueryKey = ['organizations', 'trialStatus', { organizationId: 'org-1' }];

type ElementProps = {
  children?: React.ReactNode;
  state?: unknown;
  organizationName?: string;
};
type Element = React.ReactElement<ElementProps>;

function collectElements(node: React.ReactNode): Element[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === MockHydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

describe('OrganizationByPageLayout', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockCreateTRPCOptionsProxy.mockImplementation(
      () =>
        ({
          organizations: {
            trialStatus: {
              queryKey: ({ organizationId }: { organizationId: string }) => [
                'organizations',
                'trialStatus',
                { organizationId },
              ],
            },
          },
        }) as never
    );
    mockResolveTrialStatus.mockResolvedValue(trialStatus);
  });

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'forwards inherited %s access to the page and trial wrapper',
    async (role: OrganizationRole) => {
      mockAuth.mockResolvedValue({
        success: true,
        data: { user: { role, is_admin: false }, organization, access: { kind: 'member', role } },
      } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
      const render = jest.fn(({ role: pageRole, isGlobalAdmin }: PageRenderProps) =>
        React.createElement('div', null, `${pageRole}:${isGlobalAdmin}`)
      );

      const html = renderToStaticMarkup(await OrganizationByPageLayout({ params, render }));

      expect(mockAuth).toHaveBeenCalledWith('org-1', undefined, {
        surface: 'server-component',
      });
      expect(mockSupportAuth).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledWith({
        role,
        organization,
        isGlobalAdmin: false,
        isSupport: false,
      });
      expect(html).toContain(`data-role="${role}"`);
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
      mockSupportAuth.mockResolvedValue({
        success: true,
        data: { user: { role: 'member', is_admin: true }, organization, access },
      } as Awaited<ReturnType<typeof getAuthorizedOrgContextOrSupport>>);
      const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
        React.createElement('div', null, `${role}:${isGlobalAdmin}`)
      );

      const html = renderToStaticMarkup(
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
      });
      expect(html.includes('data-role="member"')).toBe(supportRead === '/organizations/[id]');
      expect(html).toContain('member:false');
      expect(html).toContain('Support read access');
      expect(html).not.toContain('data-role="owner"');
      if (supportRead === '/organizations/[id]/usage-details') {
        expect(mockResolveTrialStatus).not.toHaveBeenCalled();
        expect(html).not.toContain('data-org-name');
      } else {
        expect(mockResolveTrialStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            organization,
            organizationAccess: access,
            includeCheckoutTarget: true,
          })
        );
      }
    }
  );

  it('forwards a guarded legacy staff owner grant from the authorization result', async () => {
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { role: 'owner', is_admin: true },
        organization,
        access: { kind: 'legacy_admin', role: 'owner' },
      },
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
      React.createElement('div', null, `${role}:${isGlobalAdmin}`)
    );

    const html = renderToStaticMarkup(await OrganizationByPageLayout({ params, render }));

    expect(render).toHaveBeenCalledWith({
      role: 'owner',
      organization,
      isGlobalAdmin: true,
      isSupport: false,
    });
    expect(html).toContain('data-role="owner"');
    expect(html).toContain('owner:true');
    expect(html).not.toContain('Support read access');
  });

  it('keeps a staff member at their real role without a staff grant', async () => {
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { role: 'member', is_admin: true },
        organization,
        access: { kind: 'member', role: 'member' },
      },
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(({ role, isGlobalAdmin }: PageRenderProps) =>
      React.createElement('div', null, `${role}:${isGlobalAdmin}`)
    );

    const html = renderToStaticMarkup(await OrganizationByPageLayout({ params, render }));

    expect(render).toHaveBeenCalledWith({
      role: 'member',
      organization,
      isGlobalAdmin: true,
      isSupport: false,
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

  it('forwards the SSR organization name and hydrates its trial status under the client query key', async () => {
    const access = { kind: 'member', role: 'owner' } as const;
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { id: 'user-1', role: 'owner', is_admin: false },
        organization,
        access,
        webSessionId: 'session-1',
        ssoSourceOrganizationId: 'kilo-sso-1',
        browserSessionSsoOrganization: 'workos-1',
      },
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const tree = await OrganizationByPageLayout({ params, render });

    expect(mockResolveTrialStatus).toHaveBeenCalledTimes(1);
    expect(mockResolveTrialStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        organization,
        organizationAccess: access,
        includeCheckoutTarget: true,
        ctx: expect.objectContaining({
          user: { id: 'user-1', role: 'owner', is_admin: false },
          browserSso: { ssoOrganizationId: 'kilo-sso-1', workosOrganizationId: 'workos-1' },
        }),
      })
    );
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(tree, trialStatusQueryKey)).toEqual(trialStatus);
    const wrapper = collectElements(tree).find(
      element => element.props.organizationName !== undefined
    );
    expect(wrapper?.props.organizationName).toBe('Org One');
    expect(renderToStaticMarkup(tree)).toContain('organization content');
  });

  it('renders the page when SSR trial status resolution fails', async () => {
    const access = { kind: 'member', role: 'owner' } as const;
    mockAuth.mockResolvedValue({
      success: true,
      data: {
        user: { id: 'user-1', role: 'owner', is_admin: false },
        organization,
        access,
      },
    } as Awaited<ReturnType<typeof getAuthorizedOrgContext>>);
    const error = new Error('transient trial lookup failure');
    mockResolveTrialStatus.mockRejectedValueOnce(error);
    const render = jest.fn(() => React.createElement('div', null, 'organization content'));

    const tree = await OrganizationByPageLayout({ params, render });

    expect(mockCaptureException).toHaveBeenCalledWith(error);
    expect(hydratedQueryData(tree, trialStatusQueryKey)).toBeUndefined();
    expect(renderToStaticMarkup(tree)).toContain('organization content');
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
  });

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
