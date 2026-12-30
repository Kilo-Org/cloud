import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type {
  AutoRoutingModeResponse,
  CustomRouterListResponse,
} from '@kilocode/auto-routing-contracts';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as AutoRoutingAdminClientModule from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import type * as CustomRoutersModule from '@/lib/auto-routing-custom-routers';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('next/headers', () => ({
  headers: jest.fn(async () => new Headers()),
}));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembership>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRowsWithOrganization: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  addAdminAuditMetadata: jest.fn(),
  adminActionContextFromHeaders: jest.fn(),
  runElevatedOrganizationWrite: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client', () => ({
  getAutoRoutingMode: jest.fn(),
  updateAutoRoutingMode: jest.fn(),
}));
jest.mock('@/lib/auto-routing-custom-routers', () => ({
  deleteCustomRouterCore: jest.fn(),
  listCustomRoutersCore: jest.fn(),
}));
jest.mock('./auto-routing-panel', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AutoRoutingPanel: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-panel': 'auto-routing' })
    ),
  };
});
jest.mock('../../../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({ title, description }: { title: string; description: string }) =>
      ReactActual.createElement(
        'output',
        { 'data-outcome': 'failure' },
        `${title}: ${description}`
      ),
  };
});

const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { loadEffectiveMembershipRowsWithOrganization } = jest.requireMock<
  typeof EffectiveMembership
>('@kilocode/web-shared/lib/organizations/effective-membership');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { getAutoRoutingMode } = jest.requireMock<typeof AutoRoutingAdminClientModule>(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client'
);
const { listCustomRoutersCore } = jest.requireMock<typeof CustomRoutersModule>(
  '@/lib/auto-routing-custom-routers'
);
const { AutoRoutingPanel } = jest.requireMock<{ AutoRoutingPanel: jest.Mock }>(
  './auto-routing-panel'
);
const AppShellOrganizationAutoRoutingPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockGetAutoRoutingMode = jest.mocked(getAutoRoutingMode);
const mockListCustomRoutersCore = jest.mocked(listCustomRoutersCore);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: {},
} as unknown as Organization;
const MODE_RESPONSE: AutoRoutingModeResponse = {
  ownerType: 'org',
  ownerId: ORG_ID,
  mode: 'cheapest',
  configuredMode: 'cheapest',
  defaultMode: 'cost_per_accuracy',
};
const ROUTERS_RESPONSE = { routers: [], canCreate: false };

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function membership(role: 'owner' | 'member' = 'owner') {
  return [
    {
      role,
      organizationId: ORG_ID,
      membershipOrganizationId: ORG_ID,
      organization,
    },
  ];
}

function renderPage() {
  return AppShellOrganizationAutoRoutingPage({ params: Promise.resolve({ id: ORG_ID }) });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadMembership.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockGetAutoRoutingMode.mockReset();
  mockListCustomRoutersCore.mockReset();
  AutoRoutingPanel.mockClear();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadMembership.mockResolvedValue(membership() as never);
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetAutoRoutingMode.mockResolvedValue({ status: 200, body: MODE_RESPONSE });
  mockListCustomRoutersCore.mockResolvedValue(ROUTERS_RESPONSE);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationAutoRoutingPage', () => {
  it('fails closed without reading settings when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toMatch(/This page(?:'|&#x27;)s session has ended\./);
    expect(mockLoadMembership).not.toHaveBeenCalled();
    expect(mockGetAutoRoutingMode).not.toHaveBeenCalled();
    expect(mockListCustomRoutersCore).not.toHaveBeenCalled();
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });

  it('fails closed without reading settings when organization membership is missing', async () => {
    mockLoadMembership.mockResolvedValue([]);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('No access to this organization');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetAutoRoutingMode).not.toHaveBeenCalled();
    expect(mockListCustomRoutersCore).not.toHaveBeenCalled();
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });

  it('fails closed without reading settings when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockGetAutoRoutingMode).not.toHaveBeenCalled();
    expect(mockListCustomRoutersCore).not.toHaveBeenCalled();
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the SSO policy cannot be verified', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Could not verify organization access');
    expect(mockGetAutoRoutingMode).not.toHaveBeenCalled();
    expect(mockListCustomRoutersCore).not.toHaveBeenCalled();
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });

  it('forwards verified browser SSO provenance and renders the server-loaded panel with one authorization pass', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-panel="auto-routing"');
    expect(mockActiveSession).toHaveBeenCalledTimes(1);
    expect(mockLoadMembership).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(mockGetAutoRoutingMode).toHaveBeenCalledTimes(1);
    expect(mockGetAutoRoutingMode).toHaveBeenCalledWith({
      ownerType: 'org',
      ownerId: ORG_ID,
    });
    expect(mockListCustomRoutersCore).toHaveBeenCalledTimes(1);
    expect(AutoRoutingPanel.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      initialMode: MODE_RESPONSE,
      initialRouters: ROUTERS_RESPONSE,
      initialCanEdit: true,
    });
  });

  it('keeps only org-scoped custom routers and derives canEdit from billing role', async () => {
    const orgRouter = { scope: 'org', slug: 'org-router' };
    const userRouter = { scope: 'user', slug: 'user-router' };
    mockLoadMembership.mockResolvedValue(membership('member') as never);
    mockListCustomRoutersCore.mockResolvedValue({
      routers: [orgRouter, userRouter],
      canCreate: true,
    } as unknown as CustomRouterListResponse);

    renderToStaticMarkup(await renderPage());

    expect(mockListCustomRoutersCore).toHaveBeenCalledWith(
      expect.objectContaining({
        verifiedOrganizationId: ORG_ID,
        organization: expect.objectContaining({ id: ORG_ID, canEdit: false }),
      })
    );
    expect(AutoRoutingPanel.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      initialMode: MODE_RESPONSE,
      initialRouters: { routers: [orgRouter], canCreate: true },
      initialCanEdit: false,
    });
  });

  it('renders a failure outcome when the server load is refused', async () => {
    mockGetAutoRoutingMode.mockRejectedValue(new Error('mode unavailable'));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Could not load Auto routing');
    expect(html).toContain('mode unavailable');
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });
});
