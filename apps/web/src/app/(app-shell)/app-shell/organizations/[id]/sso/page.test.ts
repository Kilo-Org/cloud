import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as SsoStatusModule from '@/lib/organizations/sso-status';
import type * as SsoPageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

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
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));
jest.mock('@/lib/organizations/sso-status', () => ({
  readOrganizationSsoStatus: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
}));
jest.mock('../../../components/organization-cards', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AppShellSsoCard: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-card': 'sso' })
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
const { assertOrganizationSso, resolveEffectiveOrganizationSsoPolicy } = jest.requireMock<
  typeof SsoPolicyModule
>('@kilocode/web-shared/lib/organizations/organization-sso-policy');
const { readOrganizationSsoStatus } = jest.requireMock<typeof SsoStatusModule>(
  '@/lib/organizations/sso-status'
);
const mockDb = jest.requireMock<{ db: { select: jest.Mock } }>(
  '@kilocode/web-shared/lib/drizzle'
).db;
const { AppShellSsoCard } = jest.requireMock<{ AppShellSsoCard: jest.Mock }>(
  '../../../components/organization-cards'
);
const AppShellOrganizationSsoPage = jest.requireActual<typeof SsoPageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockResolvePolicy = jest.mocked(resolveEffectiveOrganizationSsoPolicy);
const mockReadSsoStatus = jest.mocked(readOrganizationSsoStatus);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: {},
} as unknown as Organization;

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function renderPage() {
  return AppShellOrganizationSsoPage({ params: Promise.resolve({ id: ORG_ID }) });
}

function mockDomainRows(domains: string[]) {
  mockDb.select.mockReturnValue({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        orderBy: jest.fn(async () => domains.map(domain => ({ domain }))),
      })),
    })),
  });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadMembership.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockResolvePolicy.mockReset();
  mockReadSsoStatus.mockReset();
  mockDb.select.mockReset();
  AppShellSsoCard.mockClear();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadMembership.mockResolvedValue([
    {
      role: 'owner',
      organizationId: ORG_ID,
      membershipOrganizationId: ORG_ID,
      organization,
    },
  ] as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationSsoPage', () => {
  it('fails closed without reading SSO data when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockResolvePolicy).not.toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockReadSsoStatus).not.toHaveBeenCalled();
    expect(AppShellSsoCard).not.toHaveBeenCalled();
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
    expect(mockResolvePolicy).not.toHaveBeenCalled();
    expect(AppShellSsoCard).not.toHaveBeenCalled();
  });

  it('forwards verified browser SSO provenance and renders the server-loaded policy', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));
    mockAssertOrganizationSso.mockResolvedValue(undefined);
    mockResolvePolicy.mockResolvedValue({
      status: 'required',
      organizationId: ORG_ID,
      source: 'self',
      sourceOrganizationId: ORG_ID,
      domains: ['example.com'],
    });
    mockDomainRows(['example.com']);
    mockReadSsoStatus.mockResolvedValue(false);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-card="sso"');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(AppShellSsoCard.mock.calls[0]?.[0]).toMatchObject({
      organization: {
        id: ORG_ID,
        sso_domains: ['example.com'],
        effectiveSsoPolicy: {
          required: true,
          source: 'self',
          domains: ['example.com'],
          configurationError: false,
        },
      },
      role: 'owner',
      initialSsoConfig: false,
    });
  });
});
