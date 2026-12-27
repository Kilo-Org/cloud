import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { AutoRoutingModeResponse } from '@kilocode/auto-routing-contracts';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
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
jest.mock('./actions', () => ({
  loadOrganizationAutoRouting: jest.fn(),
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
const { loadAppShellOrganization } =
  jest.requireMock<typeof GuardsModule>('@/lib/app-shell/guards');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { loadOrganizationAutoRouting } = jest.requireMock<typeof ActionsModule>('./actions');
const { AutoRoutingPanel } = jest.requireMock<{ AutoRoutingPanel: jest.Mock }>(
  './auto-routing-panel'
);
const AppShellOrganizationAutoRoutingPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockLoadAutoRouting = jest.mocked(loadOrganizationAutoRouting);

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

function renderPage() {
  return AppShellOrganizationAutoRoutingPage({ params: Promise.resolve({ id: ORG_ID }) });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadOrganization.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockLoadAutoRouting.mockReset();
  AutoRoutingPanel.mockClear();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadOrganization.mockResolvedValue({ organization, role: 'owner' });
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockLoadAutoRouting.mockResolvedValue({
    ok: true,
    mode: MODE_RESPONSE,
    routers: ROUTERS_RESPONSE,
    canEdit: true,
  });
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationAutoRoutingPage', () => {
  it('fails closed without reading settings when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockLoadAutoRouting).not.toHaveBeenCalled();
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
    expect(mockLoadAutoRouting).not.toHaveBeenCalled();
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });

  it('forwards verified browser SSO provenance and renders the server-loaded panel', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-panel="auto-routing"');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(AutoRoutingPanel.mock.calls[0]?.[0]).toMatchObject({
      organizationId: ORG_ID,
      initialMode: MODE_RESPONSE,
      initialRouters: ROUTERS_RESPONSE,
      initialCanEdit: true,
    });
  });

  it('renders a failure outcome when the server load is refused', async () => {
    mockLoadAutoRouting.mockResolvedValue({
      ok: false,
      error: 'Only organization owners can change this mode.',
    });

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Could not load Auto routing');
    expect(AutoRoutingPanel).not.toHaveBeenCalled();
  });
});
