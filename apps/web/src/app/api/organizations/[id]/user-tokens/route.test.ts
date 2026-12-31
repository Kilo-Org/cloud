const mockGetAuthorizedOrgContext = jest.fn();

import { NextRequest, NextResponse } from 'next/server';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { fixtureBrowserMintClaims } from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { POST } from './route';

const ORG_RESOURCE_SCOPES = [
  'kilo-gateway:inference',
  'kilo-api:organizations.read',
  'kilo-api:organizations.write',
];

jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: (...args: unknown[]) => mockGetAuthorizedOrgContext(...args),
}));
jest.mock('@kilocode/uts-contracts', () => {
  const actual = jest.requireActual('@kilocode/uts-contracts');
  return { ...actual, utsScopeEntry: jest.fn(actual.utsScopeEntry) };
});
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
    orgResourceScopes,
    isOrgResourceScope: (value: unknown) =>
      typeof value === 'string' && orgResourceScopes().includes(value),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  mintFromRequestSession: jest.fn(),
}));

const utsBrowserSession = {
  handle: 'handle',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: 'generation',
  reservationLive: false,
  sso: null,
};

const defaultUser = {
  id: 'oauth/test-user',
  role: 'member',
  google_user_name: 'Test User',
  google_user_email: 'test@example.com',
};

function orgContext(overrides: { role?: string; membershipSource?: 'direct' | 'inherited' } = {}) {
  return {
    success: true as const,
    data: {
      user: { ...defaultUser, ...overrides },
      organization: { id: 'org', name: 'Test' },
      webSessionId: 'session-1',
      utsBrowserSession,
      browserSessionFamily: 'uts',
      membershipSso: { status: 'not_required' },
      access: { kind: 'member', role: overrides.role ?? 'member' },
      membershipSource: overrides.membershipSource ?? 'direct',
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
  delete process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY;
  mockGetAuthorizedOrgContext.mockResolvedValue(orgContext());
  jest
    .mocked(utsScopeEntry)
    .mockImplementation(jest.requireActual('@kilocode/uts-contracts').utsScopeEntry);
});

describe('UTS issuer', () => {
  it('refuses the retired signed body and mints only the scoped contract', async () => {
    const retired = await post(JSON.stringify({ resource: 'api' }));
    expect(retired.status).toBe(400);
    expect(await retired.json()).toEqual({ error: 'scope_required', scopes: ORG_RESOURCE_SCOPES });

    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    const minted = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(minted.status).toBe(200);
  });

  it.each([1025, 4096])('accepts and mints a valid %i-byte JSON body', async maxBytes => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    const json = JSON.stringify({ scope: 'kilo-gateway:inference' });
    const body = ' '.repeat(maxBytes - json.length) + json;

    const response = await post(body);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      token: 'uts-token',
      organizationId: 'org',
      scope: 'kilo-gateway:inference',
    });
    expect(mockGetAuthorizedOrgContext).toHaveBeenCalled();
    expect(mintFromRequestSession).toHaveBeenCalled();
  });

  it('refuses an oversized body before authorizing or minting', async () => {
    const response = await post(JSON.stringify({ scope: 'x'.repeat(5_000) }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('accepts a valid JSON body padded to exactly 1024 UTF-8 bytes', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    const json = JSON.stringify({ scope: 'kilo-gateway:inference' });
    const body = `${json}${' '.repeat(1024 - Buffer.byteLength(json, 'utf8'))}`;
    expect(Buffer.byteLength(body, 'utf8')).toBe(1024);

    const response = await post(body);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ scope: 'kilo-gateway:inference' });
    expect(mintFromRequestSession).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { scope: 'kilo-gateway:inference', org: 'org' },
      })
    );
  });

  it('refuses a valid JSON body of exactly 4097 UTF-8 bytes before authorizing or minting', async () => {
    const json = JSON.stringify({ scope: 'kilo-gateway:inference' });
    const body = `${json}${' '.repeat(4097 - Buffer.byteLength(json, 'utf8'))}`;
    expect(Buffer.byteLength(body, 'utf8')).toBe(4097);

    const response = await post(body);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a 128-character unknown scope as unsupported_scope before authenticating', async () => {
    const scope = 'x'.repeat(128);
    expect(scope).toHaveLength(128);

    const response = await post(JSON.stringify({ scope }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'unsupported_scope',
      scopes: ORG_RESOURCE_SCOPES,
    });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a 129-character scope as scope_required before authenticating', async () => {
    const scope = 'x'.repeat(129);
    expect(scope).toHaveLength(129);

    const response = await post(JSON.stringify({ scope }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'scope_required', scopes: ORG_RESOURCE_SCOPES });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('mints one exact scope with the organization and audits it', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: '2026-01-01T00:00:00.000Z',
    });

    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
      cookie: 'kilo-web-authority=abc',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      token: 'uts-token',
      expiresAt: '2026-01-01T00:00:00.000Z',
      organizationId: 'org',
      scope: 'kilo-gateway:inference',
    });
    expect(mintFromRequestSession).toHaveBeenCalledWith({
      session: utsBrowserSession,
      userId: 'oauth/test-user',
      webSessionId: 'session-1',
      target: { scope: 'kilo-gateway:inference', org: 'org' },
      requireSessionDeadline: true,
    });
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        details: { id: 'token.resource', scope: 'kilo-gateway:inference' },
      })
    );
  });

  it.each(ORG_RESOURCE_SCOPES)('accepts the registered organization scope %s', async scope => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    expect((await post(JSON.stringify({ scope }))).status).toBe(200);
  });

  it.each([
    ['no body', undefined],
    ['an empty body', '{}'],
    ['the retired resource name', '{"resource":"gateway"}'],
    ['a repeated scope field', '{"scope":"kilo-gateway:inference","resource":"gateway"}'],
  ])('refuses %s as scope_required before authenticating', async (_label, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'scope_required', scopes: ORG_RESOURCE_SCOPES });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a scope outside the organization list', async () => {
    const response = await post(JSON.stringify({ scope: 'kilo-api:profile.read' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'unsupported_scope',
      scopes: ORG_RESOURCE_SCOPES,
    });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a bearer before authenticating and never mints a UTS token', async () => {
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
      authorization: 'Bearer legacy',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'bearer_not_supported' });
    expect(mockGetAuthorizedOrgContext).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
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
      expect(mintFromRequestSession).not.toHaveBeenCalled();
      expect(createAuditLog).not.toHaveBeenCalled();
    }
  );

  it.each(['owner', 'admin'])(
    'admits an inherited %s for a general organization scope',
    async role => {
      mockGetAuthorizedOrgContext.mockResolvedValue(
        orgContext({ role, membershipSource: 'inherited' })
      );
      jest.mocked(mintFromRequestSession).mockResolvedValue({
        kind: 'issued',
        token: 'uts-token',
        claims: fixtureBrowserMintClaims(),
        expiresAt: 'expiry',
      });
      const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
      expect(response.status).toBe(200);
      expect(mintFromRequestSession).toHaveBeenCalledWith(
        expect.objectContaining({
          target: {
            scope: 'kilo-gateway:inference',
            org: 'org',
            inheritedMembership: { source: 'inherited', role },
          },
        })
      );
    }
  );

  it.each(['member', 'billing_manager'])('refuses an inherited %s before the mint', async role => {
    mockGetAuthorizedOrgContext.mockResolvedValue(
      orgContext({ role, membershipSource: 'inherited' })
    );
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(403);
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses an inherited admin for the attribution scope', async () => {
    process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY = 'on';
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    mockGetAuthorizedOrgContext.mockResolvedValue(
      orgContext({ role: 'admin', membershipSource: 'inherited' })
    );
    const response = await post(JSON.stringify({ scope: 'ai-attribution:identity.read' }));
    expect(response.status).toBe(403);
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('enforces the registered scope subjects for organization roles', async () => {
    const actual = jest.requireActual('@kilocode/uts-contracts') as {
      utsScopeEntry: typeof utsScopeEntry;
    };
    jest.mocked(utsScopeEntry).mockImplementation(scope => {
      const entry = actual.utsScopeEntry(scope);
      if (scope !== 'kilo-gateway:inference' || entry === null) return entry;
      return { ...entry, subjects: { kind: 'org_member', roles: ['member'] } };
    });
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    mockGetAuthorizedOrgContext.mockResolvedValue(
      orgContext({ role: 'admin', membershipSource: 'inherited' })
    );
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(403);
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('admits an inherited owner and member for the attribution scope', async () => {
    process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY = 'on';
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    for (const role of ['owner', 'member']) {
      mockGetAuthorizedOrgContext.mockResolvedValue(
        orgContext({ role, membershipSource: role === 'owner' ? 'inherited' : 'direct' })
      );
      const response = await post(JSON.stringify({ scope: 'ai-attribution:identity.read' }));
      expect(response.status).toBe(200);
    }
    expect(mintFromRequestSession).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ kind: 'invalid_session' }, 401],
    [
      {
        kind: 'refused',
        reason: 'unavailable',
        error: 'resource_token_unavailable',
      },
      503,
    ],
    [{ kind: 'refused', reason: 'denied', error: 'org_denied', httpStatus: 403 }, 403],
    [
      {
        kind: 'refused',
        reason: 'invalid_request',
        error: 'invalid_scope',
        httpStatus: 400,
      },
      403,
    ],
    [{ kind: 'retryable', retryAfterSeconds: 20 }, 503],
  ] as const)('maps a mint refusal to its status without auditing', async (minted, status) => {
    jest.mocked(mintFromRequestSession).mockResolvedValue(minted);
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(status);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('mints and audits the authorized canonical organization id, not the raw path id', async () => {
    mockGetAuthorizedOrgContext.mockResolvedValue({
      ...orgContext(),
      data: { ...orgContext().data, organization: { id: 'canonical-org', name: 'Test' } },
    });
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ organizationId: 'canonical-org' });
    expect(mintFromRequestSession).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ org: 'canonical-org' }) })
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
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('offers the attribution scopes only when the receiver is ready', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      claims: fixtureBrowserMintClaims(),
      expiresAt: 'expiry',
    });
    const body = JSON.stringify({ scope: 'ai-attribution:identity.read' });
    expect((await post(body)).status).toBe(400);
    process.env.AI_ATTRIBUTION_UTS_RECEIVER_READY = 'on';
    expect((await post(body)).status).toBe(200);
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

  it.each([
    [undefined, '5'],
    ['25', '25'],
  ])(
    'keeps the auth-time 503 body and supplies Retry-After when absent (%s)',
    async (delay, expected) => {
      mockGetAuthorizedOrgContext.mockResolvedValue({
        success: false,
        nextResponse: NextResponse.json(
          { error: 'Auth unavailable' },
          { status: 503, headers: delay === undefined ? {} : { 'Retry-After': delay } }
        ),
      });
      const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(expected);
      expect(await response.json()).toEqual({ error: 'Auth unavailable' });
    }
  );

  it('adds a default Retry-After to an unavailable mint', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      error: 'resource_token_unavailable',
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it.each([
    [20, '20'],
    [null, '5'],
  ])(
    'propagates Retry-After for a retryable mint refusal without auditing (%s)',
    async (retryAfterSeconds, expected) => {
      jest.mocked(mintFromRequestSession).mockResolvedValue({
        kind: 'retryable',
        retryAfterSeconds,
      });
      const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(expected);
      expect(await response.json()).toEqual({ error: 'resource_token_unavailable' });
      expect(createAuditLog).not.toHaveBeenCalled();
    }
  );

  it('normalizes a stale session refusal to 401 uts_session_stale', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({ kind: 'invalid_session' });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });

  it('proves the organization claim is not optional: UTS invalid_scope is a 403', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'refused',
      reason: 'invalid_request',
      error: 'invalid_scope',
    });
    const response = await post(JSON.stringify({ scope: 'kilo-gateway:inference' }));
    expect(response.status).toBe(403);
    expect(mintFromRequestSession).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ org: 'org' }) })
    );
  });
});
