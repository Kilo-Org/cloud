import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as TrialMiddlewareModule from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type * as DataCollectionPageModule from './page';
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
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  readOrganizationEntitlementClassification: jest.fn(),
}));
jest.mock('../../../components/organization-cards', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AppShellDataCollectionCard: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-card': 'data-collection' })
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
const { readOrganizationEntitlementClassification } = jest.requireMock<
  typeof TrialMiddlewareModule
>('@kilocode/web-shared/lib/organizations/trial-middleware');
const { AppShellDataCollectionCard } = jest.requireMock<{
  AppShellDataCollectionCard: jest.Mock;
}>('../../../components/organization-cards');
const AppShellOrganizationDataCollectionPage =
  jest.requireActual<typeof DataCollectionPageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockReadEntitlement = jest.mocked(readOrganizationEntitlementClassification);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: { data_collection: 'deny' },
} as unknown as Organization;

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function renderPage() {
  return AppShellOrganizationDataCollectionPage({ params: Promise.resolve({ id: ORG_ID }) });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadMembership.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockReadEntitlement.mockReset();
  AppShellDataCollectionCard.mockClear();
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

describe('AppShellOrganizationDataCollectionPage', () => {
  it('fails closed without reading settings or entitlement when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockReadEntitlement).not.toHaveBeenCalled();
    expect(AppShellDataCollectionCard).not.toHaveBeenCalled();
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
    expect(mockReadEntitlement).not.toHaveBeenCalled();
    expect(AppShellDataCollectionCard).not.toHaveBeenCalled();
  });

  it('forwards verified browser SSO provenance and renders the server-loaded settings', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));
    mockAssertOrganizationSso.mockResolvedValue(undefined);
    mockReadEntitlement.mockResolvedValue({
      displayStatus: 'trial_expired_soft',
    } as never);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-card="data-collection"');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(AppShellDataCollectionCard.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      role: 'owner',
      initialDataCollection: 'deny',
      initialReadOnly: true,
    });
  });
});
