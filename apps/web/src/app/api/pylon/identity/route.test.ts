import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));

import { GET } from './route';
import {
  getUserFromAuth,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

const IDENTITY_URL = 'https://example.test/api/pylon/identity';
const SECRET = '00112233445566778899aabbccddeeff';
const user = {
  id: 'user-1',
  google_user_email: 'pylon@example.test',
  google_user_name: 'Pylon User',
};

const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockDefaultAuth = jest.mocked(getUserFromAuth);
const mockReadSecret = jest.mocked(readServerSecret);

function authFailure(status: number, headers?: HeadersInit) {
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false, error: status === 403 ? 'Forbidden' : 'Unauthorized' },
      { status, headers }
    ),
  } as never;
}

function authenticated() {
  return { user, authFailedResponse: null } as never;
}

describe('GET /api/pylon/identity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue(SECRET);
    mockDefaultAuth.mockResolvedValue(authenticated());
    mockSession.mockImplementation(async options => {
      const headers = options?.requestHeaders;
      if (headers?.has('authorization')) return authFailure(401);
      if (headers?.has('cookie')) return authenticated();
      return authFailure(401);
    });
  });

  it('mints the Pylon identity HMAC for a browser session without caching it', async () => {
    const response = await GET(
      new Request(IDENTITY_URL, { headers: { cookie: 'kilocode-session=session-cookie' } })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      email: 'pylon@example.test',
      name: 'Pylon User',
      emailHash: createHmac('sha256', Buffer.from(SECRET, 'hex'))
        .update('pylon@example.test')
        .digest('hex'),
    });
    expect(mockSession).toHaveBeenCalledWith({ requestHeaders: expect.any(Headers) });
    expect(mockSession.mock.calls[0]?.[0]?.requestHeaders?.get('cookie')).toBe(
      'kilocode-session=session-cookie'
    );
  });

  it('rejects unauthenticated requests with 401', async () => {
    const response = await GET(new Request(IDENTITY_URL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, error: 'Unauthorized' });
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  const headerCases: Record<string, string>[] = [
    { authorization: 'header-value' },
    { authorization: '' },
    { authorization: 'header-value', cookie: 'kilocode-session=session-cookie' },
  ];

  it.each(headerCases)(
    'rejects requests with an authorization header: %j',
    async (headers: Record<string, string>) => {
      const response = await GET(new Request(IDENTITY_URL, { headers }));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ success: false, error: 'Unauthorized' });
      expect(mockSession).toHaveBeenCalledWith({ requestHeaders: expect.any(Headers) });
      expect(mockSession.mock.calls[0]?.[0]?.requestHeaders?.get('authorization')).toBe(
        headers.authorization
      );
      expect(mockDefaultAuth).not.toHaveBeenCalled();
      expect(mockReadSecret).not.toHaveBeenCalled();
    }
  );

  it('propagates a blocked account refusal', async () => {
    mockSession.mockResolvedValueOnce(authFailure(403));

    const response = await GET(
      new Request(IDENTITY_URL, { headers: { cookie: 'kilocode-session=session' } })
    );

    expect(response.status).toBe(403);
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('propagates an unavailable session check', async () => {
    mockSession.mockResolvedValueOnce(authFailure(503, { 'Retry-After': '30' }));

    const response = await GET(
      new Request(IDENTITY_URL, { headers: { cookie: 'kilocode-session=session' } })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('returns 503 without minting an HMAC when the identity secret is missing', async () => {
    mockReadSecret.mockResolvedValueOnce('');

    const response = await GET(
      new Request(IDENTITY_URL, { headers: { cookie: 'kilocode-session=session' } })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Pylon not configured' });
  });
});
