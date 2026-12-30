import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as IntegrationOutcomeModule from '@/lib/app-shell/integration-outcome';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('next/navigation', () => ({
  notFound: jest.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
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
jest.mock('@/lib/app-shell/integration-outcome', () => ({
  resolveAppShellIntegrationOutcome: jest.fn(),
}));
jest.mock('../../../../components/integration-detail', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AppShellIntegrationDetails: jest.fn(() =>
      ReactActual.createElement('output', { 'data-integration': 'details' })
    ),
  };
});
jest.mock('../../../../components/shell-outcome', () => {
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
const { resolveAppShellIntegrationOutcome } = jest.requireMock<typeof IntegrationOutcomeModule>(
  '@/lib/app-shell/integration-outcome'
);
const { AppShellIntegrationDetails } = jest.requireMock<{
  AppShellIntegrationDetails: jest.Mock;
}>('../../../../components/integration-detail');
const AppShellOrganizationIntegrationPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockResolveOutcome = jest.mocked(resolveAppShellIntegrationOutcome);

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

function renderPage(search: Record<string, string | string[] | undefined> = {}) {
  return AppShellOrganizationIntegrationPage({
    params: Promise.resolve({ id: ORG_ID, platform: 'github' }),
    searchParams: Promise.resolve(search),
  });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadMembership.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockResolveOutcome.mockReset();
  AppShellIntegrationDetails.mockClear();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadMembership.mockResolvedValue([
    {
      role: 'owner',
      organizationId: ORG_ID,
      membershipOrganizationId: ORG_ID,
      organization,
    },
  ] as never);
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockResolveOutcome.mockReturnValue(null);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationIntegrationPage', () => {
  it('fails closed without resolving or rendering when the session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage({ success: 'true' }));

    expect(html).toContain('This page');
    expect(mockLoadMembership).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockResolveOutcome).not.toHaveBeenCalled();
    expect(AppShellIntegrationDetails).not.toHaveBeenCalled();
  });

  it('fails closed without resolving or rendering when membership is missing', async () => {
    mockLoadMembership.mockResolvedValue([]);

    const html = renderToStaticMarkup(await renderPage({ success: 'true' }));

    expect(html).toContain('No access to this organization');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockResolveOutcome).not.toHaveBeenCalled();
    expect(AppShellIntegrationDetails).not.toHaveBeenCalled();
  });

  it('fails closed before resolving org details when the SSO policy rejects a legacy session', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage({ success: 'true' }));

    expect(html).toContain('SSO sign-in required');
    expect(html).not.toContain('Acme');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockResolveOutcome).not.toHaveBeenCalled();
    expect(AppShellIntegrationDetails).not.toHaveBeenCalled();
  });

  it('fails closed when the SSO policy cannot be verified', async () => {
    mockAssertOrganizationSso.mockRejectedValue(new Error('policy lookup failed'));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Could not verify organization access');
    expect(mockResolveOutcome).not.toHaveBeenCalled();
    expect(AppShellIntegrationDetails).not.toHaveBeenCalled();
  });

  it('forwards verified browser SSO provenance and renders the integration details', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));
    mockResolveOutcome.mockReturnValue({
      kind: 'success',
      title: 'GitHub connected',
      description: 'Acme can now use this GitHub connection.',
    });

    const html = renderToStaticMarkup(await renderPage({ success: 'true' }));

    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(mockResolveOutcome).toHaveBeenCalledWith({
      platform: 'github',
      search: { success: 'true' },
      organizationName: 'Acme',
    });
    expect(html).toContain('GitHub connected');
  });
});
