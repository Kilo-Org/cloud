import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as ServiceAccountServiceModule from '@/lib/service-accounts/service-account-service';
import type * as PanelModule from './service-account-credentials-panel';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockHeaders = jest.fn<() => Promise<Headers>>();

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@/lib/app-shell/guards', () => ({
  loadAppShellOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: jest.fn(),
}));
jest.mock('@/lib/service-accounts/service-account-service', () => ({
  listOrganizationServiceAccounts: jest.fn(),
}));
jest.mock('./service-account-credentials-panel', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ServiceAccountCredentialsShellPanel: jest.fn((props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-panel': 'service-account-credentials',
        'data-org': String(props.organizationId),
        'data-bot-user': String(props.botUserId),
        'data-session-ref': String(props.sessionRef),
      })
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
const { getUserFromSessionForCredentialIssuance } = jest.requireMock<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
);
const { getCredentialCardReference } = jest.requireMock<typeof CredentialManagementModule>(
  '@kilocode/web-shared/lib/uts-bff/credential-management'
);
const { listOrganizationServiceAccounts } = jest.requireMock<typeof ServiceAccountServiceModule>(
  '@/lib/service-accounts/service-account-service'
);
const { ServiceAccountCredentialsShellPanel } = jest.requireMock<typeof PanelModule>(
  './service-account-credentials-panel'
);
const AppShellOrganizationServiceAccountsPage =
  jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetCardReference = jest.mocked(getCredentialCardReference);
const mockListServiceAccounts = jest.mocked(listOrganizationServiceAccounts);
const mockPanel = jest.mocked(ServiceAccountCredentialsShellPanel);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const USER = shellUser(USER_ID);
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: {},
} as unknown as Organization;
const SERVICE_ACCOUNT = {
  id: '00000000-0000-4000-8000-000000000003',
  organizationId: ORG_ID,
  kiloUserId: '00000000-0000-4000-8000-000000000004',
  name: 'Deploy bot',
  description: null,
  status: 'active',
  createdByUserId: USER_ID,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  dailyLimitUsd: null,
  dailyUsageUsd: 0,
  monthlyLimitUsd: null,
  monthlyUsageUsd: 0,
};

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' },
    user: USER,
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(
    await AppShellOrganizationServiceAccountsPage({ params: Promise.resolve({ id: ORG_ID }) })
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHeaders.mockResolvedValue(new Headers({ cookie: 'kilo_session=browser-cookie' }));
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockLoadOrganization.mockResolvedValue({ organization, role: 'owner' });
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetAuth.mockResolvedValue({
    user: USER,
    browserSessionFamily: 'uts',
    utsBrowserSession: { sessionId: 'uts-session', userId: USER_ID },
  } as never);
  mockGetCardReference.mockResolvedValue('session-ref-1' as never);
  mockListServiceAccounts.mockResolvedValue([SERVICE_ACCOUNT] as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationServiceAccountsPage', () => {
  it('renders service accounts with the verified browser session reference', async () => {
    const html = await renderPage();

    expect(html).toContain('Service accounts');
    expect(html).toContain('Deploy bot');
    expect(html).toContain('data-panel="service-account-credentials"');
    expect(html).toContain(`data-org="${ORG_ID}"`);
    expect(html).toContain('data-bot-user="00000000-0000-4000-8000-000000000004"');
    expect(html).toContain('data-session-ref="session-ref-1"');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders: expect.any(Headers) });
    expect(mockGetCardReference).toHaveBeenCalledWith(USER_ID, expect.any(Object));
    expect(mockListServiceAccounts).toHaveBeenCalledWith(ORG_ID);
    expect(mockPanel).toHaveBeenCalledTimes(1);
  });

  it('admits organization admins as well as owners', async () => {
    mockLoadOrganization.mockResolvedValue({ organization, role: 'admin' });

    const html = await renderPage();

    expect(html).toContain('data-panel="service-account-credentials"');
    expect(mockListServiceAccounts).toHaveBeenCalledWith(ORG_ID);
  });

  it('renders an empty state when the organization has no service accounts', async () => {
    mockListServiceAccounts.mockResolvedValue([]);

    const html = await renderPage();

    expect(html).toContain('No service accounts in this organization yet.');
    expect(mockPanel).not.toHaveBeenCalled();
  });

  it('fails closed when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null as never);

    const html = await renderPage();

    expect(html).toContain('Start again from the Kilo App');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when the caller is not a member of the organization', async () => {
    mockLoadOrganization.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('No access to this organization');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed for a role that cannot manage organization settings', async () => {
    mockLoadOrganization.mockResolvedValue({ organization, role: 'member' });

    const html = await renderPage();

    expect(html).toContain('Only organization owners and admins can manage service accounts');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when the live SSO policy requires SSO sign-in', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = await renderPage();

    expect(html).toContain('SSO sign-in required');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when the live SSO policy cannot be verified', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const html = await renderPage();

    expect(html).toContain('Could not verify organization access');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session check is unavailable', async () => {
    mockGetAuth.mockResolvedValue({
      sessionCheckUnavailable: { retryAfterSeconds: 12 },
    } as never);

    const html = await renderPage();

    expect(html).toContain('Kilo could not check this browser');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session belongs to another account or is not UTS', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: 'web',
    } as never);

    const html = await renderPage();

    expect(html).toContain('Start again from the Kilo App');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
  });

  it('fails closed when no credential session reference can be minted', async () => {
    mockGetCardReference.mockResolvedValue(null as never);

    const html = await renderPage();

    expect(html).toContain('Start again from the Kilo App');
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(mockPanel).not.toHaveBeenCalled();
  });
});
