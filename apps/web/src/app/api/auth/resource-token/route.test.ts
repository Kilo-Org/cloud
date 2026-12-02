const mockGetUserFromAuth = jest.fn();

import { NextRequest, NextResponse } from 'next/server';
import {
  createDelegatedResourceToken,
  PERSONAL_RESOURCE_SCOPES,
} from '@/lib/auth/resource-delegation';
import { mintBrowserResourceToken } from '@/lib/auth/browser-resource-token';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));
jest.mock('@/lib/auth/resource-delegation', () => {
  const scopes = [
    'kilo-api:notifications.read',
    'kilo-api:organizations.read',
    'kilo-api:auto-routing.read',
    'kilo-api:auto-routing.write',
    'kilo-api:sessions.write',
    'kilo-api:shell-security.analyze',
    'kilo-api:feedback.write',
    'kilo-api:credits.redeem',
    'kilo-gateway:inference',
  ];
  return {
    PERSONAL_RESOURCE_SCOPES: scopes,
    isPersonalResourceScope: (value: unknown) =>
      typeof value === 'string' && scopes.includes(value),
    isDelegableResource: (value: string) =>
      ['api', 'gateway', 'attribution', 'pages', 'pages-dev'].includes(value),
    createDelegatedResourceToken: jest.fn(async () => ({
      token: 'delegated',
      expiresAt: 'expiry',
    })),
  };
});
jest.mock('@/lib/auth/browser-resource-token', () => ({
  mintBrowserResourceToken: jest.fn(),
}));

const user = { id: 'oauth/test-user' };

function request(body?: string, headers: Record<string, string> = {}) {
  return new NextRequest('https://example.test/api/auth/resource-token', {
    method: 'POST',
    headers: { origin: 'https://example.test', ...headers },
    ...(body === undefined ? {} : { body }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PERSONAL_RESOURCE_TOKEN_ISSUER;
  mockGetUserFromAuth.mockResolvedValue({ user, webSessionId: 'session-1' });
  jest.mocked(mintBrowserResourceToken).mockResolvedValue({
    kind: 'issued',
    token: 'uts-token',
    expiresAt: 'expiry',
  });
});

afterEach(() => {
  delete process.env.PERSONAL_RESOURCE_TOKEN_ISSUER;
});

it('rejects personal attribution issuance because the reader requires organization claims', async () => {
  const response = await POST(request(JSON.stringify({ resource: 'attribution' })));
  expect(response.status).toBe(403);
  expect(createDelegatedResourceToken).not.toHaveBeenCalled();
});

it.each(['api', 'gateway', 'pages', 'pages-dev'])(
  'retains personal %s negotiation',
  async resource => {
    const response = await POST(request(JSON.stringify({ resource })));
    expect(response.status).toBe(200);
    expect(createDelegatedResourceToken).toHaveBeenCalledWith(
      user,
      resource,
      expect.objectContaining({ headers: expect.any(Headers) })
    );
  }
);

it('refuses Pages tokens for organization credentials', async () => {
  mockGetUserFromAuth.mockResolvedValueOnce({ user, organizationId: 'org' });
  const response = await POST(
    request(JSON.stringify({ resource: 'pages' }), { authorization: 'Bearer org-token' })
  );
  expect(response.status).toBe(403);
  expect(createDelegatedResourceToken).not.toHaveBeenCalled();
});

it('returns the token and its expiry for a Pages mint', async () => {
  const response = await POST(
    request(JSON.stringify({ resource: 'pages-dev' }), { authorization: 'Bearer personal' })
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ token: 'delegated', expiresAt: 'expiry' });
});

describe('UTS issuer', () => {
  beforeEach(() => {
    process.env.PERSONAL_RESOURCE_TOKEN_ISSUER = 'uts';
  });

  it.each(['kilo-api:notifications.read', 'kilo-api:auto-routing.write', 'kilo-gateway:inference'])(
    'mints exactly %s with no organization and no legacy signer',
    async scope => {
      const response = await POST(
        request(JSON.stringify({ scope }), { cookie: 'kilo-web-authority=abc' })
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'uts-token', expiresAt: 'expiry', scope });
      expect(mintBrowserResourceToken).toHaveBeenCalledWith({
        user,
        webSessionId: 'session-1',
        scope,
        cookieHeader: 'kilo-web-authority=abc',
      });
      expect(createDelegatedResourceToken).not.toHaveBeenCalled();
    }
  );

  it('keeps the organization off a personal mint even for an organization-bound session', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:organizations.read' })));
    expect(response.status).toBe(200);
    const [input] = jest.mocked(mintBrowserResourceToken).mock.calls[0];
    expect(input).not.toHaveProperty('org');
    expect(input).toMatchObject({ webSessionId: 'session-1' });
  });

  it.each([
    ['no body', undefined],
    ['an empty body', '{}'],
    ['the retired resource name', '{"resource":"api"}'],
    ['a scope plus a resource', '{"scope":"kilo-api:notifications.read","resource":"api"}'],
  ])('refuses %s as scope_required without minting', async (_label, body) => {
    const response = await POST(request(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'scope_required',
      scopes: PERSONAL_RESOURCE_SCOPES,
    });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
  });

  it('refuses an unknown scope', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:profile.read' })));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'unsupported_scope',
      scopes: PERSONAL_RESOURCE_SCOPES,
    });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it('refuses attribution and names the organization route', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'attribution' })));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Attribution requires an organization resource token',
    });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it.each(['pages', 'pages-dev'])('refuses %s and names the Pages exchange', async scope => {
    const response = await POST(request(JSON.stringify({ scope })));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('/api/pages-auth/exchange'),
    });
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it('refuses a bearer request and never mints', async () => {
    const response = await POST(
      request(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
        authorization: 'Bearer personal',
      })
    );
    expect(response.status).toBe(403);
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

  it('refuses an organization credential', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({ user, organizationId: 'org' });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:organizations.read' })));
    expect(response.status).toBe(403);
    expect(mintBrowserResourceToken).not.toHaveBeenCalled();
  });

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
        reason: 'invalid_request',
        error: 'invalid_scope',
        retryAfterSeconds: null,
      },
      400,
    ],
    [
      {
        kind: 'refused',
        reason: 'denied',
        error: 'resource_token_denied',
        retryAfterSeconds: null,
      },
      403,
    ],
    [
      {
        kind: 'refused',
        reason: 'unavailable',
        error: 'resource_token_unavailable',
        retryAfterSeconds: 15,
      },
      503,
    ],
  ] as const)('maps a mint refusal to its status', async (minted, status) => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue(minted);
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(status);
    expect(createDelegatedResourceToken).not.toHaveBeenCalled();
  });

  it('normalizes an auth-time 401 to uts_session_stale', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      authFailedResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });

  it.each([
    [undefined, '5'],
    ['25', '25'],
  ])(
    'keeps the auth-time 503 body and supplies Retry-After when absent (%s)',
    async (delay, expected) => {
      mockGetUserFromAuth.mockResolvedValue({
        authFailedResponse: NextResponse.json(
          { error: 'Auth unavailable' },
          { status: 503, headers: delay === undefined ? {} : { 'Retry-After': delay } }
        ),
      });
      const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(expected);
      expect(await response.json()).toEqual({ error: 'Auth unavailable' });
    }
  );

  it('adds a default Retry-After to an unavailable mint', async () => {
    jest.mocked(mintBrowserResourceToken).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      error: 'resource_token_unavailable',
      retryAfterSeconds: null,
    });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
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
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });
});
