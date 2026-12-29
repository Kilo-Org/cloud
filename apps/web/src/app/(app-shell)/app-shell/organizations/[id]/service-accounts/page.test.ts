import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as ServiceAccountServiceModule from '@/lib/service-accounts/service-account-service';
import type * as ActionsModule from './actions';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@/lib/app-shell/guards', () => ({
  loadAppShellOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganization: jest.fn(),
}));
jest.mock('./actions', () => ({
  loadOrganizationServiceAccounts: jest.fn(),
}));
jest.mock('./service-accounts-panel', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ServiceAccountsPanel: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-panel': 'service-accounts' })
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
const { loadAppShellOrganization } =
  jest.requireMock<typeof GuardsModule>('@/lib/app-shell/guards');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { canManageOrganization } = jest.requireMock<typeof OrganizationsModule>(
  '@kilocode/app-shared/organizations'
);
const { loadOrganizationServiceAccounts } = jest.requireMock<typeof ActionsModule>('./actions');
const { ServiceAccountsPanel } = jest.requireMock<{ ServiceAccountsPanel: jest.Mock }>(
  './service-accounts-panel'
);
const AppShellOrganizationServiceAccountsPage =
  jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockCanManageOrganization = jest.mocked(canManageOrganization);
const mockLoadServiceAccounts = jest.mocked(loadOrganizationServiceAccounts);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: {},
} as unknown as Organization;
const ACCOUNTS: ServiceAccountServiceModule.ServiceAccountSummary[] = [
  {
    id: '00000000-0000-4000-8000-000000000011',
    organizationId: ORG_ID,
    kiloUserId: 'sa_00000000-0000-4000-8000-000000000011',
    name: 'CI Runner',
    description: null,
    status: 'active',
    createdByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    dailyLimitUsd: 10,
    dailyUsageUsd: 1,
    monthlyLimitUsd: null,
    monthlyUsageUsd: 2,
  },
];

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function renderPage() {
  return AppShellOrganizationServiceAccountsPage({ params: Promise.resolve({ id: ORG_ID }) });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadOrganization.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockCanManageOrganization.mockReset();
  mockLoadServiceAccounts.mockReset();
  ServiceAccountsPanel.mockClear();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadOrganization.mockResolvedValue({ organization, role: 'owner' });
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockCanManageOrganization.mockImplementation(role => role === 'owner' || role === 'admin');
  mockLoadServiceAccounts.mockResolvedValue({ ok: true, accounts: ACCOUNTS });
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationServiceAccountsPage', () => {
  it('fails closed when the shell session has ended', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
    expect(ServiceAccountsPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the caller is not an organization member', async () => {
    mockLoadOrganization.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('No access to this organization');
    expect(mockLoadServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountsPanel).not.toHaveBeenCalled();
  });

  it('fails closed without reading accounts when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockLoadServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountsPanel).not.toHaveBeenCalled();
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
    expect(mockLoadServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountsPanel).not.toHaveBeenCalled();
  });

  it.each(['member', 'billing_manager'] as const)(
    'fails closed for a %s role without reading accounts',
    async role => {
      mockLoadOrganization.mockResolvedValue({ organization, role });

      const html = renderToStaticMarkup(await renderPage());

      expect(html).toContain('Only organization owners and admins can manage service accounts.');
      expect(mockLoadServiceAccounts).not.toHaveBeenCalled();
      expect(ServiceAccountsPanel).not.toHaveBeenCalled();
    }
  );

  it('forwards verified browser SSO provenance and renders the server-loaded panel', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-panel="service-accounts"');
    expect(html).toContain('requires a full browser session');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(mockLoadServiceAccounts).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(ServiceAccountsPanel.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      initialAccounts: ACCOUNTS,
    });
  });

  it('admits organization admins', async () => {
    mockLoadOrganization.mockResolvedValue({ organization, role: 'admin' });

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-panel="service-accounts"');
    expect(ServiceAccountsPanel).toHaveBeenCalledTimes(1);
  });

  it('renders a failure outcome when the server load is refused', async () => {
    mockLoadServiceAccounts.mockResolvedValue({
      ok: false,
      error: 'Could not load service accounts. Try again.',
    });

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Could not load service accounts');
    expect(ServiceAccountsPanel).not.toHaveBeenCalled();
  });
});
