const mockGetUserFromAuth = jest.fn();

import { NextRequest, NextResponse } from 'next/server';
import { PERSONAL_RESOURCE_SCOPES } from '@/lib/auth/resource-delegation';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { fixtureBrowserMintClaims } from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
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
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  mintFromRequestSession: jest.fn(),
}));

const user = { id: 'oauth/test-user' };
const utsBrowserSession = {
  handle: 'handle',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: 'generation',
  reservationLive: false,
  sso: null,
};

function request(body?: string, headers: Record<string, string> = {}) {
  return new NextRequest('https://example.test/api/auth/resource-token', {
    method: 'POST',
    headers: { origin: 'https://example.test', ...headers },
    ...(body === undefined ? {} : { body }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserFromAuth.mockResolvedValue({ user, webSessionId: 'session-1', utsBrowserSession });
  jest.mocked(mintFromRequestSession).mockResolvedValue({
    kind: 'issued',
    token: 'uts-token',
    expiresAt: 'expiry',
    claims: fixtureBrowserMintClaims(),
  });
});

it('rejects personal attribution issuance because the reader requires organization claims', async () => {
  const response = await POST(request(JSON.stringify({ scope: 'attribution' })));
  expect(response.status).toBe(403);
});

describe('UTS issuer', () => {
  it('rejects oversized JSON without checking the session or minting a token', async () => {
    const response = await POST(
      request(' '.repeat(1024) + '{"scope":"kilo-api:notifications.read"}')
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('accepts a valid JSON body at the 1 KiB limit', async () => {
    const json = JSON.stringify({ scope: 'kilo-api:notifications.read' });
    const body = ' '.repeat(1024 - json.length) + json;

    const response = await POST(request(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'uts-token',
      expiresAt: 'expiry',
      scope: 'kilo-api:notifications.read',
    });
    expect(mockGetUserFromAuth).toHaveBeenCalled();
    expect(mintFromRequestSession).toHaveBeenCalled();
  });

  it('rejects a valid JSON body one byte over the 1 KiB limit', async () => {
    const json = JSON.stringify({ scope: 'kilo-api:notifications.read' });
    const body = ' '.repeat(1025 - json.length) + json;

    const response = await POST(request(body));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it.each(['kilo-api:notifications.read', 'kilo-api:auto-routing.write', 'kilo-gateway:inference'])(
    'mints exactly %s with no organization and no legacy signer',
    async scope => {
      const response = await POST(
        request(JSON.stringify({ scope }), { cookie: 'kilo-web-authority=abc' })
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ token: 'uts-token', expiresAt: 'expiry', scope });
      expect(mintFromRequestSession).toHaveBeenCalledWith({
        session: utsBrowserSession,
        userId: user.id,
        webSessionId: 'session-1',
        target: { scope },
        requireSessionDeadline: true,
      });
    }
  );

  it('keeps the organization off a personal mint even for an organization-bound session', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:organizations.read' })));
    expect(response.status).toBe(200);
    const [input] = jest.mocked(mintFromRequestSession).mock.calls[0];
    expect(input?.target).not.toHaveProperty('org');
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
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses an unknown scope', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:profile.read' })));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'unsupported_scope',
      scopes: PERSONAL_RESOURCE_SCOPES,
    });
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses attribution and names the organization route', async () => {
    const response = await POST(request(JSON.stringify({ scope: 'attribution' })));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Attribution requires an organization resource token',
    });
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it.each(['pages', 'pages-dev'])('refuses %s and names the Pages exchange', async scope => {
    const response = await POST(request(JSON.stringify({ scope })));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('/api/pages-auth/exchange'),
    });
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a bearer request and never mints', async () => {
    const response = await POST(
      request(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
        authorization: 'Bearer personal',
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'bearer_not_supported' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin request before authenticating', async () => {
    const response = await POST(
      request(JSON.stringify({ scope: 'kilo-gateway:inference' }), {
        origin: 'https://other.test',
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'invalid_origin' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('refuses an organization credential', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({ user, organizationId: 'org' });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-api:organizations.read' })));
    expect(response.status).toBe(403);
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'invalid_session' }, 401],
    [
      {
        kind: 'refused',
        reason: 'invalid_request',
        error: 'invalid_scope',
      },
      400,
    ],
    [
      {
        kind: 'refused',
        reason: 'denied',
        error: 'resource_token_denied',
      },
      403,
    ],
    [
      {
        kind: 'refused',
        reason: 'unavailable',
        error: 'resource_token_unavailable',
      },
      503,
    ],
    [{ kind: 'retryable', retryAfterSeconds: 15 }, 503],
  ] as const)('maps a mint refusal to its status', async (minted, status) => {
    jest.mocked(mintFromRequestSession).mockResolvedValue(minted);
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(status);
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

  it('prefers 401 uts_session_stale over 503 when an unavailable mint rejects the sid claim', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'sid',
      error: 'resource_token_unavailable',
    });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
    expect(response.headers.has('retry-after')).toBe(false);
  });

  it.each([
    ['an oversized body', ' '.repeat(1024) + '{"scope":"kilo-gateway:inference"}'],
    ['an invalid body', '{"scope":'],
    ['an empty body', undefined],
  ])('prefers invalid_origin over body validation for %s', async (_label, body) => {
    const response = await POST(
      new NextRequest('https://example.test/api/auth/resource-token', {
        method: 'POST',
        headers: { origin: 'https://other.test' },
        ...(body === undefined ? {} : { body }),
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'invalid_origin' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('prefers invalid_origin over body validation when the origin header is missing', async () => {
    const response = await POST(
      new NextRequest('https://example.test/api/auth/resource-token', {
        method: 'POST',
        body: '{"scope":',
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'invalid_origin' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it.each([
    ['an oversized body', ' '.repeat(1024) + '{"scope":"kilo-gateway:inference"}'],
    ['an invalid body', '{"scope":'],
    ['an empty body', undefined],
  ])('prefers bearer_not_supported over body validation for %s', async (_label, body) => {
    const response = await POST(request(body, { authorization: 'Bearer personal' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'bearer_not_supported' });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mintFromRequestSession).not.toHaveBeenCalled();
  });

  it('adds a default Retry-After to an unavailable mint', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      error: 'resource_token_unavailable',
    });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it.each([
    [15, '15'],
    [null, '5'],
  ])(
    'propagates Retry-After for a retryable mint refusal (%s)',
    async (retryAfterSeconds, expected) => {
      jest.mocked(mintFromRequestSession).mockResolvedValue({
        kind: 'retryable',
        retryAfterSeconds,
      });
      const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(expected);
      expect(await response.json()).toEqual({ error: 'resource_token_unavailable' });
    }
  );

  it('normalizes a stale session refusal to 401 uts_session_stale', async () => {
    jest.mocked(mintFromRequestSession).mockResolvedValue({ kind: 'invalid_session' });
    const response = await POST(request(JSON.stringify({ scope: 'kilo-gateway:inference' })));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  });
});
