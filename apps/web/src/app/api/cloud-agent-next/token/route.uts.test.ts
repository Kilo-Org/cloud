import { NextResponse, NextRequest } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { fixtureBrowserMintClaims } from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import {
  createControlTokenForRequest,
  isModernResourceDelegationRequest,
} from '@/lib/auth/resource-delegation';
import { POST } from './route';

const WEB_SESSION_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const SESSION_EXPIRES_AT = Math.floor(Date.now() / 1000) + 60 * 60;
const originalEnv = process.env;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isResourceTokenIssuanceEnabled: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  mintFromRequestSession: jest.fn(),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(),
  isModernResourceDelegationRequest: jest.fn(),
  TypedResourceDelegationError: class TypedResourceDelegationError extends Error {
    status = 403;
  },
}));

const user = { id: 'user-1' } as User;
const mint = jest.mocked(mintFromRequestSession);

function request(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://example.test/api/cloud-agent-next/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function authenticated(overrides: Record<string, unknown> = {}) {
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user,
    authFailedResponse: null,
    scopedUtsBrowserSession: true,
    webSessionId: WEB_SESSION_ID,
    utsBrowserSession: {
      handle: 'synthetic-handle',
      expiresAt: SESSION_EXPIRES_AT,
      generation: crypto.randomUUID(),
      reservationLive: false,
      sso: null,
    },
    ...overrides,
  } as never);
}

function issued() {
  return {
    kind: 'issued' as const,
    token: 'minted-token',
    expiresAt: new Date((SESSION_EXPIRES_AT - 60) * 1000).toISOString(),
    claims: fixtureBrowserMintClaims({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: user.id,
      sid: WEB_SESSION_ID,
      exp: SESSION_EXPIRES_AT - 60,
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  authenticated();
  mint.mockResolvedValue(issued());
});

it('mints exactly the read scope for a personal browser session and never the legacy token', async () => {
  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    token: 'minted-token',
    expiresAt: new Date((SESSION_EXPIRES_AT - 60) * 1000).toISOString(),
    scope: 'cloud-agent-next:sessions.read',
  });
  expect(mint).toHaveBeenCalledTimes(1);
  expect(mint).toHaveBeenCalledWith({
    session: {
      handle: 'synthetic-handle',
      expiresAt: SESSION_EXPIRES_AT,
      generation: expect.any(String),
      reservationLive: false,
      sso: null,
    },
    userId: user.id,
    webSessionId: WEB_SESSION_ID,
    target: { scope: 'cloud-agent-next:sessions.read' },
  });
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it.each(['sessions.write', 'sessions.terminal', 'sessions.preview', 'sessions.delete'])(
  'refuses to mint a token for the unsupported %s operation',
  async operation => {
    expect((await POST(request({ operation }))).status).toBe(400);
    expect(mint).not.toHaveBeenCalled();
    expect(createControlTokenForRequest).not.toHaveBeenCalled();
  }
);

it('binds an organization operation to the requested organization', async () => {
  const org = crypto.randomUUID();

  const response = await POST(request({ operation: 'sessions.read', organizationId: org }));

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith(
    expect.objectContaining({ target: { scope: 'cloud-agent-next:sessions.read', org } })
  );
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('binds the organization the header alone names', async () => {
  const org = crypto.randomUUID();

  const response = await POST(
    request({ operation: 'sessions.read' }, { [ORGANIZATION_ID_HEADER]: org })
  );

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith(
    expect.objectContaining({ target: { scope: 'cloud-agent-next:sessions.read', org } })
  );
});

it('canonicalizes a mixed-case organization id in both the header and the body', async () => {
  const org = crypto.randomUUID();

  const response = await POST(
    request(
      { operation: 'sessions.read', organizationId: org.toUpperCase() },
      {
        [ORGANIZATION_ID_HEADER]: org.toUpperCase(),
      }
    )
  );

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith(
    expect.objectContaining({ target: { scope: 'cloud-agent-next:sessions.read', org } })
  );
});

it('refuses a body organization that conflicts with the header', async () => {
  const response = await POST(
    request(
      { operation: 'sessions.read', organizationId: crypto.randomUUID() },
      { [ORGANIZATION_ID_HEADER]: crypto.randomUUID() }
    )
  );

  expect(response.status).toBe(400);
  expect(mint).not.toHaveBeenCalled();
});

it('refuses an organization header that is not an organization id', async () => {
  const response = await POST(
    request({ operation: 'sessions.read' }, { [ORGANIZATION_ID_HEADER]: 'not-an-organization' })
  );

  expect(response.status).toBe(400);
  expect(mint).not.toHaveBeenCalled();
});

it('keeps the bearer exchange in front of the browser arm', async () => {
  jest.mocked(isModernResourceDelegationRequest).mockResolvedValue(false);
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user,
    organizationId: undefined,
  } as never);
  jest
    .mocked(createControlTokenForRequest)
    .mockResolvedValue({ token: 'legacy-control', expiresAt: '2026-12-02T00:00:00.000Z', user });

  const response = await POST(request({}, { authorization: 'Bearer legacy-token' }));

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ token: 'legacy-control' });
  expect(mint).not.toHaveBeenCalled();
});

it.each([{}, { operation: 'sessions.unknown' }, { operation: 'sessions.read', extra: true }])(
  'refuses a body without exactly one known operation: %j',
  async body => {
    const response = await POST(request(body));

    expect(response.status).toBe(400);
    expect(mint).not.toHaveBeenCalled();
    expect(createControlTokenForRequest).not.toHaveBeenCalled();
  }
);

it('refuses a request with no live scoped browser session', async () => {
  authenticated({ scopedUtsBrowserSession: undefined });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(401);
  expect(mint).not.toHaveBeenCalled();
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('refuses a session the auth resolver did not return', async () => {
  authenticated({ utsBrowserSession: undefined });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(401);
  expect(mint).not.toHaveBeenCalled();
});

it('returns the auth refusal unchanged', async () => {
  authenticated({
    user: undefined,
    authFailedResponse: NextResponse.json({ error: 'refused' }, { status: 401 }),
  });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mint).not.toHaveBeenCalled();
});

it('refuses an ended UTS session without falling back', async () => {
  mint.mockResolvedValue({ kind: 'invalid_session' });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(401);
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('refuses an organization the account cannot act in', async () => {
  mint.mockResolvedValue({ kind: 'refused', reason: 'denied' });
  const response = await POST(
    request({ operation: 'sessions.read', organizationId: crypto.randomUUID() })
  );

  expect(response.status).toBe(403);
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('answers a retryable UTS failure as 503 with its Retry-After', async () => {
  mint.mockResolvedValue({ kind: 'retryable', retryAfterSeconds: 7 });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('7');
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('answers an unavailable refusal as 503 without falling back', async () => {
  mint.mockResolvedValue({ kind: 'refused', reason: 'unavailable' });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(503);
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('keeps the legacy exchange when the issuer switch is off', async () => {
  process.env = { ...originalEnv };
  jest.mocked(createControlTokenForRequest).mockResolvedValue({
    token: 'legacy-token',
    expiresAt: '2026-12-02T00:00:00.000Z',
    user,
  });

  const response = await POST(request({}, { authorization: 'Bearer legacy-source' }));

  expect(response.status).toBe(200);
  expect(mint).not.toHaveBeenCalled();
  expect(createControlTokenForRequest).toHaveBeenCalledTimes(1);
});
