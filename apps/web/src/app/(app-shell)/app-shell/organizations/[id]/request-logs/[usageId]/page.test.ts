import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as RequestLogQueriesModule from '@/lib/request-logs/request-log-queries';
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
jest.mock('@/lib/request-logs/request-log-queries', () => ({
  getRequestLogDetails: jest.fn(),
}));
jest.mock('@/components/organizations/request-logs/RoutingDecisionFlow', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    RoutingDecisionFlow: jest.fn(() =>
      ReactActual.createElement('output', { 'data-section': 'routing-decision' })
    ),
  };
});
jest.mock('@/components/organizations/request-logs/RouteFailoverSection', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    RouteFailoverSection: jest.fn(() =>
      ReactActual.createElement('output', { 'data-section': 'route-failover' })
    ),
  };
});
jest.mock('@/components/organizations/request-logs/EnkryptReportSection', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    EnkryptReportSection: jest.fn(() =>
      ReactActual.createElement('output', { 'data-section': 'enkrypt' })
    ),
    EnkryptOutputReportSection: jest.fn(() =>
      ReactActual.createElement('output', { 'data-section': 'enkrypt-output' })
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
const { loadAppShellOrganization } =
  jest.requireMock<typeof GuardsModule>('@/lib/app-shell/guards');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { getRequestLogDetails } = jest.requireMock<typeof RequestLogQueriesModule>(
  '@/lib/request-logs/request-log-queries'
);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const AppShellOrganizationRequestLogDetailsPage =
  jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockGetRequestLogDetails = jest.mocked(getRequestLogDetails);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USAGE_ID = '00000000-0000-4000-8000-000000000002';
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

function details() {
  return {
    request: {
      model: 'example/model',
      requested_model: 'example/model',
      provider: 'vercel',
      inference_provider: 'example-provider',
      cache_write_tokens: 12,
      status_code: 200,
      finish_reason: 'stop',
      api_kind: 'chat_completions',
      streamed: true,
      auto_model: null,
      session_id: 'session-1',
      editor_name: 'Kilo Code',
      mode: 'code',
      inference_region: 'fra1',
      reasoning_setting: null,
      parent_session_id: null,
      auto_routing: null,
    },
    metadata: {
      status: 'available',
      routing: {
        requested_model: 'example/model',
        api_kind: 'chat_completions',
        owner_type: 'org',
        steps: [],
        byok_candidates: [],
        result: null,
        enkrypt: { verdict: 'allowed' },
        enkrypt_output: { verdict: 'allowed' },
        byok_failover_attempts: [
          { provider_type: 'vercel', byok_provider_ids: ['openai'], outcome: 'served' },
        ],
      },
    },
    upstream_id: 'gen-upstream-1',
    gateway_region: 'sfo1',
  };
}

function renderPage(id = ORG_ID, usageId = USAGE_ID) {
  return AppShellOrganizationRequestLogDetailsPage({ params: Promise.resolve({ id, usageId }) });
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockLoadOrganization.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockGetRequestLogDetails.mockReset();
  mockActiveSession.mockResolvedValue(activeSession());
  mockLoadOrganization.mockResolvedValue({ organization, role: 'owner' });
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetRequestLogDetails.mockResolvedValue(details() as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellOrganizationRequestLogDetailsPage', () => {
  it('fails closed without an active shell session', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
  });

  it('rejects malformed organization and usage ids before reading data', async () => {
    const badOrg = renderToStaticMarkup(await renderPage('not-a-uuid', USAGE_ID));
    expect(badOrg).toContain('No access to this organization');
    expect(mockLoadOrganization).not.toHaveBeenCalled();

    const badUsage = renderToStaticMarkup(await renderPage(ORG_ID, 'not-a-uuid'));
    expect(badUsage).toContain('Request not found');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
  });

  it('fails closed when the caller is not a member of the organization', async () => {
    mockLoadOrganization.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('No access to this organization');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
  });

  it('refuses a member without a billing role', async () => {
    mockLoadOrganization.mockResolvedValue({ organization, role: 'member' });

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Billing access required');
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
  });

  it('fails closed without reading details when the shell session fails the SSO policy', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('SSO sign-in required');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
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
    expect(mockGetRequestLogDetails).not.toHaveBeenCalled();
  });

  it('names a missing request without rendering detail sections', async () => {
    mockGetRequestLogDetails.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Request not found');
    expect(html).not.toContain('Provider selection');
  });

  it('forwards verified browser SSO provenance and renders request details with routing sections', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    mockActiveSession.mockResolvedValue(activeSession(browserSso));

    const html = renderToStaticMarkup(await renderPage());

    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
    expect(mockGetRequestLogDetails).toHaveBeenCalledWith(
      { kind: 'organization', organizationId: ORG_ID },
      USAGE_ID
    );
    expect(html).toContain('Acme');
    expect(html).toContain('Request details');
    expect(html).toContain('Requested model');
    expect(html).toContain('example/model');
    expect(html).toContain('Gateway region');
    expect(html).toContain('sfo1');
    expect(html).toContain('Upstream ID');
    expect(html).toContain('gen-upstream-1');
    expect(html).toContain('data-section="routing-decision"');
    expect(html).toContain('data-section="route-failover"');
    expect(html).toContain('data-section="enkrypt"');
    expect(html).toContain('data-section="enkrypt-output"');
  });
});
