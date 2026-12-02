const mockGetAuthorizedOrgContext = jest.fn();

import { NextRequest, NextResponse } from 'next/server';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
import { createDelegatedResourceToken, ORG_RESOURCE_SCOPES } from '@/lib/auth/resource-delegation';
import { mintBrowserResourceToken } from '@/lib/auth/browser-resource-token';
import { generateOrganizationApiToken } from '@/lib/auth/kilo-token-signing';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isResourceTokenIssuanceEnabled: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: (...args: unknown[]) => mockGetAuthorizedOrgContext(...args),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));
jest.mock('@/lib/auth/resource-delegation', () => {
  const base = [
    'kilo-gateway:inference',
    'kilo-api:organizations.read',
    'kilo-api:organizations.write',
  ];
  const attribution = ['ai-attribution:identity.read', 'ai-attribution:attributions.write'];
  const orgResourceScopes = () =>
    process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY === 'on' ? [...base, ...attribution] : base;
  return {
    ORG_RESOURCE_SCOPES: base,
    orgResourceScopes,
    isOrgResourceScope: (value: unknown) =>
      typeof value === 'string' && orgResourceScopes().includes(value),
    isDelegableResource: (value: string) =>
      ['api', 'gateway', 'attribution', 'pages', 'pages-dev'].includes(value),
    isPagesResource: (value: string) => value === 'pages' || value === 'pages-dev',
    canIssueLegacyOrganizationToken: jest.fn(async () => true),
    createDelegatedResourceToken: jest.fn(async () => ({
      token: 'delegated',
      expiresAt: 'expiry',
    })),
  };
});
jest.mock('@/lib/auth/browser-resource-token', () => ({
  mintBrowserResourceToken: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(async () => ({
    status: 'not_required',
    organizationId: 'org',
  })),
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateOrganizationApiToken: jest.fn(async () => ({ token: 'legacy', expiresAt: 'expiry' })),
}));

const defaultUser = {
  id: 'oauth/test-user',
  role: 'member',
  google_user_name: 'Test User',
  google_user_email: 'test@example.com',
};

function orgContext(overrides: { role?: string } = {}) {
  return {
    success: true as const,
    data: {
      user: { ...defaultUser, ...overrides },
      organization: { id: 'org', name: 'Test' },
      webSessionId: 'session-1',
      access: { kind: 'member', role: overrides.role ?? 'member' },
    },
  };
}

function request(body?: string, headers?: Record<string, string>) {
  return new NextRequest('http://localhost/api/organizations/org/user-tokens', {
    method: 'POST',
    headers: { origin: 'http://localhost', ...headers },
    ...(body === undefined ? {} : { body }),
  });
}

async function post(body?: string, headers?: Record<string, string>) {
  return POST(request(body, headers), { params: Promise.resolve({ id: 'org' }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ORG_RESOURCE_TOKEN_ISSUER;
  delete process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY;
  jest
    .mocked(resolveEffectiveOrganizationSsoPolicy)
    .mockResolvedValue({ status: 'not_required', organizationId: 'org' });
  jest.mocked(isResourceTokenIssuanceEnabled).mockReturnValue(false);
  mockGetAuthorizedOrgContext.mockResolvedValue(orgContext());
});

afterEach(() => {
  delete process.env.ORG_RESOURCE_TOKEN_ISSUER;
});

it.each(['api', 'gateway', 'attribution'])(
  'requires the delegated-resource family for explicit %s issuance',
  async resource => {
    const body = () => JSON.stringify({ resource });
    expect((await post(body())).status).toBe(503);
    expect(isResourceTokenIssuanceEnabled).toHaveBeenCalledWith('delegated-resource');
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
    expect(generateOrganizationApiToken).not.toHaveBeenCalled();
    jest.mocked(isResourceTokenIssuanceEnabled).mockReturnValue(true);
    expect((await post(body())).status).toBe(200);
    expect(createDelegatedResourceToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'oauth/test-user' }),
      resource,
      expect.objectContaining({ organizationId: 'org', organizationRole: 'member' })
    );
    expect(generateOrganizationApiToken).not.toHaveBeenCalled();
  }
);

it('retains legacy session issuance while the family gate is false', async () => {
  const response = await post('{}');
  expect(response.status).toBe(200);
  expect(generateOrganizationApiToken).toHaveBeenCalled();
  expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith('org', undefined, {
    requestMethod: 'POST',
    membershipOnly: true,
  });
  expect(createDelegatedResourceToken).not.toHaveBeenCalled();
});

it.each(['pages', 'pages-dev'])('refuses %s tokens for organizations', async resource => {
  jest.mocked(isResourceTokenIssuanceEnabled).mockReturnValue(true);
  const response = await post(JSON.stringify({ resource }));
  expect(response.status).toBe(403);
  expect(createDelegatedResourceToken).not.toHaveBeenCalled();
  expect(generateOrganizationApiToken).not.toHaveBeenCalled();
});

describe('UTS issuer', () => {
  beforeEach(() => {
    process.env.ORG_RESOURCE_TOKEN_ISSUER = 'uts';
  });

  it('mints one exact scope with the organization and audits it', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      expiresAt: '2026-01-01T00:00:00.000Z',
    });

    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
      cookie: 'kilo-web-authority=abc',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'uts-token',
      expiresAt: '2026-01-01T00:00:00.000Z',
      organizationId: 'org',
      scope: 'kilo-gateway:inference',
    });
    expect(mintBrowserResourceToken).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: 'oauth/test-user', role: 'member' }),
      webSessionId: 'session-1',
      scope: 'kilo-gateway:inference',
      org: 'org',
      requireSso: false,
      cookieHeader: 'kilo-web-authority=abc',
    });
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
    expect(generateOrganizationApiToken).not.toHaveBeenCalled();
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        details: { id: 'token.resource', scope: 'kilo-gateway:inference' },
      })
    );
  });

  it.each(ORG_RESOURCE_SCOPES)('accepts the registered organization scope %s', async scope => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      expiresAt: 'expiry',
    });
    expect((await post(JSON.stringify({ scope }))).status).toBe(200);
  });

  it.each([
    ['no body', undefined],
    ['an empty body', '{}'],
    ['the retired resource name', '{"resource":"gateway"}'],
    ['a repeated scope field', '{"scope":"kilo-gateway:inference","resource":"gateway"}'],
  ])('refuses %s as scope_required without minting', async (_label, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'scope_required', scopes: ORG_RESOURCE_SCOPES });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
    expect(generateOrganizationApiToken).not.toHaveBeenCalled();
  });

  it('refuses a scope outside the organization list', async () => {
    const response = await post(JSON.stringify({ scope: 'kilo-api:profile.read' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'unsupported_scope',
      scopes: ORG_RESOURCE_SCOPES,
    });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it('refuses a bearer before authenticating and never mints a UTS token', async () => {
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
      authorization: 'Bearer legacy',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'bearer_not_supported' });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it.each(['billing_manager', 'attribution-admin'])(
    'refuses the %s role before the mint',
    async kind => {
      mockGetAuthorizedOrgContext.mockResolvedValue(
        orgContext({ role: kind === 'billing_manager' ? 'billing_manager' : 'admin' })
      );
      const scope =
        kind === 'billing_manager' ? 'kilo-gateway:inference' : 'ai-attribution:identity.read';
      if (kind !== 'billing_manager') process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY = 'on';
      const response = await post(JSON.stringify({ scope }));
      expect(response.status).toBe(403);
      expect(mintBrowserResourceToken).not.toHaveBeenCalled();
      expect(createAuditLog).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      {
        kind: 'refused',
        reason: 'no_session',
        error: 'uts_session_stale',
        retryAfterSeconds: null,
      },
      401,
    ],
    [
      {
        kind: 'refused',
        reason: 'unavailable',
        error: 'resource_token_unavailable',
        retryAfterSeconds: 20,
      },
      503,
    ],
    [{ kind: 'refused', reason: 'denied', error: 'org_denied', retryAfterSeconds: null }, 403],
    [
      {
        kind: 'refused',
        reason: 'invalid_request',
        error: 'invalid_scope',
        retryAfterSeconds: null,
      },
      403,
    ],
  ] as const)('maps a mint refusal to its status without auditing', async (minted, status) => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue(minted);
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(status);
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
    expect(generateOrganizationApiToken).not.toHaveBeenCalled();
  });

  it('mints and audits the authorized canonical organization id, not the raw path id', async () => {
    mockGetAuthorizedOrgContext.mockResolvedValue({
      ...orgContext(),
      data: { ...orgContext().data, organization: { id: 'canonical-org', name: 'Test' } },
    });
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      expiresAt: 'expiry',
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ organizationId: 'canonical-org' });
    expect(mintBrowserResourceToken).toHaveBeenCalledWith(
      expect.objectContaining({ org: 'canonical-org' })
    );
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ organization_id: 'canonical-org' })
    );
  });

  it('refuses a cross-origin request before authenticating', async () => {
    const response = await POST(
      new NextRequest('http://localhost/api/organizations/org/user-tokens', {
        method: 'POST',
        body: JSON.stringify({ scope: 'kilo-gateway:inference' }),
      }),
      { params: Promise.resolve({ id: 'org' }) }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'invalid_origin' });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it('offers the attribution scopes only when the receiver is ready', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      expiresAt: 'expiry',
    });
    const body = JSON.stringify({ scope: 'ai-attribution:identity.read' });
    expect((await post(body)).status).toBe(400);
    process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY = 'on';
    expect((await post(body)).status).toBe(200);
  });

  it('passes the organization effective SSO requirement to the mint', async () => {
    jest.mocked(resolveEffectiveOrganizationSsoPolicy).mockResolvedValue({
      status: 'required',
      organizationId: 'org',
      source: 'direct_parent',
      sourceOrganizationId: 'parent',
      domain: 'parent.example',
    });
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'refused',
      reason: 'denied',
      error: 'sso_required',
      retryAfterSeconds: null,
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(403);
    expect(mintBrowserResourceToken).toHaveBeenCalledWith(
      expect.objectContaining({ requireSso: true })
    );
  });

  it('normalizes an auth-time 401 to uts_session_stale', async () => {
    mockGetAuthorizedOrgContext.mockResolvedValue({
      success: false,
      nextResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });

  it('adds a default Retry-After to an unavailable mint', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      error: 'resource_token_unavailable',
      retryAfterSeconds: null,
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('normalizes a stale session refusal to 401 uts_session_stale', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'refused',
      reason: 'no_session',
      error: 'resource_token_denied',
      retryAfterSeconds: null,
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });

  it('proves the organization claim is not optional: UTS invalid_scope is a 403', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'refused',
      reason: 'invalid_request',
      error: 'invalid_scope',
      retryAfterSeconds: null,
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(403);
    expect(mintBrowserResourceToken).toHaveBeenCalledWith(expect.objectContaining({ org: 'org' }));
  });
});
