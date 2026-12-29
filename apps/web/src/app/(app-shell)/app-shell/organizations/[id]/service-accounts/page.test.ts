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
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';
import { appShellHandoffStartPath } from '@/lib/app-shell/shell-paths';
import { utsStartHref } from '@/lib/auth/uts-start-path';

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
jest.mock('./service-account-credentials-shell', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ServiceAccountCredentialsShell: jest.fn((props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-shell': 'service-account-credentials',
        'data-session-ref': String(props.sessionRef),
        'data-account-count': Array.isArray(props.serviceAccounts)
          ? String(props.serviceAccounts.length)
          : '0',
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
const { ServiceAccountCredentialsShell } = jest.requireMock<{
  ServiceAccountCredentialsShell: jest.Mock;
}>('./service-account-credentials-shell');
const AppShellOrganizationServiceAccountsPage =
  jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetCardReference = jest.mocked(getCredentialCardReference);
const mockListServiceAccounts = jest.mocked(listOrganizationServiceAccounts);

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

let requestHeaders: Headers;

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' },
    user: USER,
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function renderPage() {
  return AppShellOrganizationServiceAccountsPage({ params: Promise.resolve({ id: ORG_ID }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  requestHeaders = new Headers({ cookie: 'kilo_session=browser-cookie' });
  mockHeaders.mockResolvedValue(requestHeaders);
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockLoadOrganization.mockResolvedValue({ organization, role: 'owner' });
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetAuth.mockResolvedValue({
    user: USER,
    browserSessionFamily: 'uts',
    utsBrowserSession: { sessionId: 'uts-session', userId: USER_ID },
  } as never);
  mockGetCardReference.mockResolvedValue('session-ref-1' as never);
  mockListServiceAccounts.mockResolvedValue([
    {
      id: 'sa-1',
      organizationId: ORG_ID,
      kiloUserId: 'bot-1',
      name: 'Prod CI',
      description: null,
      status: 'active',
      createdByUserId: USER_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      dailyLimitUsd: null,
      dailyUsageUsd: 0,
      monthlyLimitUsd: null,
      monthlyUsageUsd: 0,
    },
    {
      id: 'sa-2',
      organizationId: ORG_ID,
      kiloUserId: 'bot-2',
      name: 'Paused CI',
      description: null,
      status: 'suspended',
      createdByUserId: USER_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      dailyLimitUsd: null,
      dailyUsageUsd: 0,
      monthlyLimitUsd: null,
      monthlyUsageUsd: 0,
    },
  ] as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationServiceAccountsPage', () => {
  it('loads active service accounts for an owner with a matching UTS session and SSO policy', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso) as never);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-shell="service-account-credentials"');
    expect(html).toContain('data-session-ref="session-ref-1"');
    expect(html).toContain('data-account-count="1"');
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
    expect(mockGetCardReference).toHaveBeenCalledWith(USER_ID, expect.any(Object));
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(mockListServiceAccounts).toHaveBeenCalledWith(ORG_ID);
    expect(ServiceAccountCredentialsShell.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      sessionRef: 'session-ref-1',
      serviceAccounts: [{ id: 'sa-1', name: 'Prod CI', kiloUserId: 'bot-1' }],
    });
  });

  it('fails closed when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-outcome="failure"');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('refuses roles that cannot manage the organization', async () => {
    mockLoadOrganization.mockResolvedValue({ organization, role: 'member' });

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Organization owners and admins only');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('keeps a retry message when the browser session cannot be checked', async () => {
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('role="status"');
    expect(html).toContain('Try again in 7 seconds.');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session belongs to another user', async () => {
    mockGetAuth.mockResolvedValue({
      user: shellUser('00000000-0000-4000-8000-000000000003'),
      browserSessionFamily: 'uts',
    } as never);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-outcome="failure"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session is not a UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: undefined,
    } as never);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-outcome="failure"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('fails closed when the credential card reference is not live', async () => {
    mockGetCardReference.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-outcome="failure"');
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('renders a same-origin SSO step-up form when SSO is required and a live session exists', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    const expectedAction = utsStartHref({
      callbackPath: appShellHandoffStartPath({
        page: 'organization-service-accounts',
        organizationId: ORG_ID,
      }),
      sso: true,
      reauth: 'session-ref-1',
    }).replaceAll('&', '&amp;');
    expect(html).toContain('method="POST"');
    expect(html).toContain(`action="${expectedAction}"`);
    expect(html).toContain('Sign in with SSO');
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });

  it('falls back to the failure outcome when SSO is required but no live session exists', async () => {
    mockGetCardReference.mockResolvedValue(null);
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(html).not.toContain('method="POST"');
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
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
    expect(mockListServiceAccounts).not.toHaveBeenCalled();
    expect(ServiceAccountCredentialsShell).not.toHaveBeenCalled();
  });
});
