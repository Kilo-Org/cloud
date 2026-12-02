import jwt from 'jsonwebtoken';
import { NextResponse, NextRequest } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  browserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { POST } from './route';

const ENV_KEY = 'CLOUD_AGENT_CONTROL_TOKEN_ISSUER';
const WEB_SESSION_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const SESSION_EXPIRES_AT = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const originalEnv = process.env;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isResourceTokenIssuanceEnabled: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: jest.fn(),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(),
  isModernResourceDelegationRequest: jest.fn(),
  TypedResourceDelegationError: class TypedResourceDelegationError extends Error {
    status = 403;
  },
}));

const user = { id: 'user-1' } as User;

const mint = jest.fn();
const setup = () => ({
  environment: 'development',
  issuer: 'http://localhost:8794',
  redirectUri: 'https://example.test/api/auth/uts/callback',
  appOrigin: 'https://example.test',
  cookies: { session: 'kilo-web-session', transaction: 'kilo-web-transaction' },
  client: { mintAccountToken: mint },
});

function token(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: 'http://localhost:8794',
      env: 'development',
      client_id: 'kilo-web',
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sid: WEB_SESSION_ID,
      sub: user.id,
      iat: now,
      exp: now + 600,
      jti: crypto.randomUUID(),
      ...overrides,
    },
    'synthetic-signing-key'
  );
}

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
    utsBrowserSession: { handle: 'synthetic-handle', expiresAt: SESSION_EXPIRES_AT },
    ...overrides,
  } as never);
}

beforeEach(() => {
  process.env = { ...originalEnv, [ENV_KEY]: 'uts' };
  jest.clearAllMocks();
  authenticated();
  jest.mocked(browserSessionSetup).mockReturnValue(setup() as unknown as BrowserSessionSetup);
  mint.mockResolvedValue({ kind: 'ok', value: token() });
});

afterEach(() => {
  process.env = originalEnv;
});

it('mints exactly the read scope for a personal browser session and never the legacy token', async () => {
  const value = token();
  mint.mockResolvedValue({ kind: 'ok', value });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  expect(body).toEqual({
    token: value,
    expiresAt: expect.any(String),
    scope: 'cloud-agent-next:sessions.read',
  });
  expect(mint).toHaveBeenCalledTimes(1);
  expect(mint).toHaveBeenCalledWith('synthetic-handle', {
    scope: 'cloud-agent-next:sessions.read',
  });
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it.each([
  ['sessions.write', 'cloud-agent-next:sessions.write'],
  ['sessions.terminal', 'cloud-agent-next:sessions.terminal'],
  ['sessions.preview', 'cloud-agent-next:sessions.preview'],
  ['sessions.delete', 'cloud-agent-next:sessions.delete'],
])('mints the %s operation scope', async (operation, scope) => {
  mint.mockResolvedValue({ kind: 'ok', value: token({ scope }) });
  const response = await POST(request({ operation }));

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ scope });
  expect(mint).toHaveBeenCalledWith('synthetic-handle', { scope });
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('binds an organization operation to the requested organization', async () => {
  const org = crypto.randomUUID();
  mint.mockResolvedValue({
    kind: 'ok',
    value: token({ org, scope: 'cloud-agent-next:sessions.write' }),
  });

  const response = await POST(request({ operation: 'sessions.write', organizationId: org }));

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith('synthetic-handle', {
    scope: 'cloud-agent-next:sessions.write',
    org,
  });
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('binds the organization the header alone names', async () => {
  const org = crypto.randomUUID();
  mint.mockResolvedValue({ kind: 'ok', value: token({ org }) });

  const response = await POST(
    request({ operation: 'sessions.read' }, { [ORGANIZATION_ID_HEADER]: org })
  );

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith('synthetic-handle', {
    scope: 'cloud-agent-next:sessions.read',
    org,
  });
});

it('canonicalizes a mixed-case organization id in both the header and the body', async () => {
  const org = crypto.randomUUID();
  mint.mockResolvedValue({ kind: 'ok', value: token({ org }) });

  const response = await POST(
    request(
      { operation: 'sessions.read', organizationId: org.toUpperCase() },
      {
        [ORGANIZATION_ID_HEADER]: org.toUpperCase(),
      }
    )
  );

  expect(response.status).toBe(200);
  expect(mint).toHaveBeenCalledWith('synthetic-handle', {
    scope: 'cloud-agent-next:sessions.read',
    org,
  });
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

it('retires a bearer caller with 410 and mints nothing', async () => {
  const response = await POST(
    request({ operation: 'sessions.read' }, { authorization: 'Bearer legacy-token' })
  );

  expect(response.status).toBe(410);
  expect(await response.json()).toMatchObject({ error: 'use_uts_direct' });
  expect(mint).not.toHaveBeenCalled();
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
  expect(getUserFromAuth).not.toHaveBeenCalled();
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
  mint.mockResolvedValue({
    kind: 'failed',
    reason: 'refused',
    error: 'access_denied',
    httpStatus: 403,
  });

  const response = await POST(
    request({ operation: 'sessions.read', organizationId: crypto.randomUUID() })
  );

  expect(response.status).toBe(403);
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('answers a retryable UTS failure as 503 with its Retry-After', async () => {
  mint.mockResolvedValue({ kind: 'retryable', reason: 'rate_limited', retryAfterSeconds: 7 });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('7');
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('refuses a mint whose claims do not bind this request', async () => {
  mint.mockResolvedValue({ kind: 'ok', value: token({ sid: crypto.randomUUID() }) });

  const response = await POST(request({ operation: 'sessions.read' }));

  expect(response.status).toBe(503);
  expect(createControlTokenForRequest).not.toHaveBeenCalled();
});

it('refuses a mint that outlives the browser session', async () => {
  const now = Math.floor(Date.now() / 1000);
  const deadline = now + 300;
  authenticated({
    utsBrowserSession: {
      handle: 'synthetic-handle',
      expiresAt: new Date(deadline * 1000).toISOString(),
    },
  });
  mint.mockResolvedValue({ kind: 'ok', value: token({ iat: now, exp: deadline + 60 }) });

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
