import { NextRequest } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

jest.mock('next/headers', () => ({
  headers: jest.fn().mockResolvedValue(new Headers()),
}));

jest.mock('@/lib/device-auth/device-auth', () => {
  const actual = jest.requireActual('@/lib/device-auth/device-auth');
  return {
    ...actual,
    createDeviceAuthRequest: jest.fn(),
  };
});

jest.mock('@/lib/auth/pending-link', () => ({
  getPendingLinkBySecret: jest.fn(),
}));

import {
  createDeviceAuthRequest,
  DeviceAuthPendingLimitError,
  DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
} from '@/lib/device-auth/device-auth';
import { headers } from 'next/headers';
import { POST } from './route';
import { getPendingLinkBySecret } from '@/lib/auth/pending-link';
import { eq } from 'drizzle-orm';
import { auth_audit_logs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';

const mockCreate = jest.mocked(createDeviceAuthRequest);
const mockHeaders = jest.mocked(headers);
const mockGetPendingLink = jest.mocked(getPendingLinkBySecret);

describe('POST /api/device-auth/codes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('refuses retired creation without accepting the pairing proof', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      RETIRE_LEGACY_DEVICE_ISSUANCE: 'on',
    });
    try {
      const request = new Request('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body: JSON.stringify({ pendingLinkToken: 'unused-test-proof' }),
      });
      const response = await POST(request);
      expect(response.status).toBe(410);
      expect(request.bodyUsed).toBe(false);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockGetPendingLink).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  test('refuses an unreadable body instead of opening the plain flow', async () => {
    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
      body: '{',
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await POST(req);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'INVALID_REQUEST_BODY',
      message: 'This sign-in request could not be read. Start the sign-in again.',
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test.each(['', '   '])('keeps the plain flow for a body of %j', async body => {
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ requestingClient: expect.anything() })
    );
  });

  test('keeps the plain flow for a payload a client serializes as literal null', async () => {
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body: 'null',
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ requestingClient: expect.anything() })
    );
  });

  test.each([
    ['a JSON string', '"ABCD-EFGH"'],
    ['an array', '[]'],
    ['a number', '42'],
  ])('refuses a body that is %s, which is not a pairing request', async (_label, body) => {
    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('INVALID_REQUEST_BODY');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test.each([
    ['an empty token', ''],
    ['an oversized token', 'a'.repeat(513)],
  ])('names the sign-in link when the request carries %s', async (_label, pendingLinkToken) => {
    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
      body: JSON.stringify({ pendingLinkToken }),
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await POST(req);

    expect(response.status).toBe(400);
    // The failing field is the pending-link token, so the refusal must not
    // blame the requesting client the caller never sent.
    expect(await response.json()).toEqual({
      error: 'PENDING_LINK_INVALID',
      message: 'This sign-in link could not be read. Start the sign-in again.',
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('refuses a pending link token that names no live pending link', async () => {
    mockGetPendingLink.mockResolvedValue(null);

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
      body: JSON.stringify({ pendingLinkToken: 'dead-secret' }),
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await POST(req);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'PENDING_LINK_EXPIRED',
      message: 'This sign-in link has expired. Start the sign-in again.',
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('stores a live pending link token with the device code', async () => {
    mockGetPendingLink.mockResolvedValue({ id: 'pending-1' } as never);
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'poll-secret',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
      body: JSON.stringify({ pendingLinkToken: 'live-secret' }),
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await POST(req);

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ pendingLinkToken: 'live-secret' })
    );
  });

  test('returns code as the poll secret plus user_code, device_code, verificationUrl, and expiresIn', async () => {
    const expiresAt = new Date(Date.now() + 600_000);
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'poll-secret-value-for-the-requesting-client',
      userCode: 'ABCD-EFGH',
      deviceCode: 'base64url-device-secret',
      expiresAt,
      requestingClient: null,
    });

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
    });

    const response = await POST(req);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(data.code).toBe('poll-secret-value-for-the-requesting-client');
    expect(data.user_code).toBe('ABCD-EFGH');
    expect(data.device_code).toBe('base64url-device-secret');
    expect(data.verificationUrl).toContain('/device-auth');
    expect(data.verificationUrl).toContain('ABCD-EFGH');
    // Neither secret may appear in the verification URL.
    expect(data.verificationUrl).not.toContain('base64url-device-secret');
    expect(data.verificationUrl).not.toContain('poll-secret-value-for-the-requesting-client');
    expect(data.expiresIn).toBeGreaterThan(0);
    expect(data.expiresIn).toBeLessThanOrEqual(600);
  });

  test('verificationUrl uses the user code, never the poll secret', async () => {
    const expiresAt = new Date(Date.now() + 600_000);
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'poll-secret-value-for-the-requesting-client',
      userCode: 'WXYZ-1234',
      deviceCode: 'super-long-secret-that-should-not-leak',
      expiresAt,
      requestingClient: null,
    });

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
    });

    const response = await POST(req);
    const data = await response.json();

    // The URL contains only the 9-char user code, never the 43+ char device secret.
    expect(data.verificationUrl).toMatch(/code=WXYZ-1234/);
    expect(data.verificationUrl).not.toContain('super-long-secret-that-should-not-leak');
    expect(data.verificationUrl).toEqual(
      expect.stringContaining(`${APP_URL}/device-auth?code=WXYZ-1234`)
    );
  });

  test('returns 429 with the rate-limited code, the message, and the retry advisory', async () => {
    mockCreate.mockRejectedValue(new DeviceAuthPendingLimitError(120));

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
    });

    const response = await POST(req);
    const data = await response.json();

    expect(response.status).toBe(429);
    expect(data.error).toBe('RATE_LIMITED');
    expect(data.message).toBe(DEVICE_AUTH_PENDING_LIMIT_MESSAGE);
    expect(data.retryAfterSeconds).toBe(120);
    expect(response.headers.get('Retry-After')).toBe('120');
  });

  test('keys the pending limit on the platform-observed caller address', async () => {
    mockHeaders.mockResolvedValueOnce(
      new Headers({
        'x-vercel-forwarded-for': '203.0.113.7, 70.41.3.18',
        'x-forwarded-for': '192.0.2.11, 10.0.0.1',
        'x-real-ip': '198.51.100.4',
      })
    );
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', { method: 'POST' })
    );

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: '203.0.113.7' }));
  });

  test('passes no address when neither platform header carries a hop', async () => {
    mockHeaders.mockResolvedValueOnce(new Headers({ 'x-forwarded-for': '192.0.2.11' }));
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    await POST(new NextRequest('http://localhost:3000/api/device-auth/codes', { method: 'POST' }));

    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: undefined }));
  });

  test('keeps a pairing the device creates out of the audit table, as one log line', async () => {
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    try {
      const response = await POST(
        new NextRequest('http://localhost:3000/api/device-auth/codes', { method: 'POST' })
      );
      expect(response.status).toBe(200);
    } finally {
      setAuthActionSinkForTest(null);
    }

    // No one has approved the pairing yet, so it names no account.
    expect(
      await db
        .select()
        .from(auth_audit_logs)
        .where(eq(auth_audit_logs.action, 'auth.device_auth.create'))
    ).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.create',
        outcome: 'success',
        userId: null,
        stored: false,
        persisted: false,
      }),
    ]);
  });

  test('re-throws unexpected errors to the global 500 handler', async () => {
    mockCreate.mockRejectedValue(new Error('unexpected'));

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
    });

    await expect(POST(req)).rejects.toThrow('unexpected');
  });

  test('stores the requesting client named by the body and echoes it', async () => {
    const requestingClient = {
      clientId: 'client-abc',
      clientName: 'Claude Desktop',
      redirectOrigin: 'https://client.test',
    };
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient,
    });

    const req = new NextRequest('http://localhost:3000/api/device-auth/codes', {
      method: 'POST',
      body: JSON.stringify({
        requesting_client: {
          client_id: 'client-abc',
          client_name: 'Claude Desktop',
          redirect_origin: 'https://client.test',
        },
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await POST(req);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ requestingClient }));
    expect(data.requestingClient).toEqual(requestingClient);
  });

  test('opens a plain pairing for a body that names no client', async () => {
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: null,
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', { method: 'POST' })
    );

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ requestingClient: expect.anything() })
    );
    expect((await response.json()).requestingClient).toBeNull();
  });

  test.each([
    [
      'an empty client id',
      { client_id: '', client_name: 'Acme', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a control character in the name',
      { client_id: 'client-abc', client_name: 'Acme\u0007', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'an oversized redirect origin',
      {
        client_id: 'client-abc',
        client_name: 'Acme',
        redirect_origin: `https://${'a'.repeat(300)}`,
      },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a redirect origin with a path',
      { client_id: 'client-abc', client_name: 'Acme', redirect_origin: 'https://a.test/cb' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a relative redirect origin',
      { client_id: 'client-abc', client_name: 'Acme', redirect_origin: '/cb' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a redirect origin that is prose',
      { client_id: 'client-abc', client_name: 'Acme', redirect_origin: 'the trusted app' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a bare web scheme',
      { client_id: 'client-abc', client_name: 'Acme', redirect_origin: 'https:' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a bare script scheme',
      { client_id: 'client-abc', client_name: 'Acme', redirect_origin: 'javascript:' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a name of only invisible format controls',
      { client_id: 'client-abc', client_name: '\u202e\u2066', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a name of only a soft hyphen',
      { client_id: 'client-abc', client_name: '\u00ad', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a name of only a Hangul filler',
      { client_id: 'client-abc', client_name: '\u3164', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a name of only variation selectors',
      {
        client_id: 'client-abc',
        client_name: '\uFE00\uFE0F\u034F',
        redirect_origin: 'https://a.test',
      },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a client id with a layout format control',
      { client_id: 'cl\u202eient-abc', client_name: 'Acme', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a client id with leading whitespace',
      { client_id: ' client-abc', client_name: 'Acme', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
    [
      'a client id with trailing whitespace',
      { client_id: 'client-abc ', client_name: 'Acme', redirect_origin: 'https://a.test' },
      'INVALID_REQUESTING_CLIENT',
    ],
  ])('refuses a client description with %s', async (_label, requesting_client, code) => {
    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body: JSON.stringify({ requesting_client }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(code);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('accepts a native app scheme as the redirect origin', async () => {
    const requestingClient = {
      clientId: 'client-abc',
      clientName: 'Example App',
      redirectOrigin: 'cursor://anysphere.cursor',
    };
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient,
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body: JSON.stringify({
          requesting_client: {
            client_id: 'client-abc',
            client_name: 'Example App',
            redirect_origin: 'cursor://anysphere.cursor',
          },
        }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(200);
    expect((await response.json()).requestingClient).toEqual(requestingClient);
  });

  test.each([
    ['U+202E', '\u202e'],
    ['U+2066', '\u2066'],
  ])('accepts and strips %s from the displayed client fields', async (_label, bidi) => {
    const strippedClient = {
      clientName: 'Acme',
      redirectOrigin: 'https://a.test',
    };
    mockCreate.mockResolvedValue({
      requestId: 'device-auth-request-1',
      code: 'ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      deviceCode: 'device-secret',
      expiresAt: new Date(Date.now() + 600_000),
      requestingClient: { clientId: 'client-abc', ...strippedClient },
    });

    const response = await POST(
      new NextRequest('http://localhost:3000/api/device-auth/codes', {
        method: 'POST',
        body: JSON.stringify({
          requesting_client: {
            client_id: 'client-abc',
            client_name: `Ac${bidi}me`,
            redirect_origin: `https://a${bidi}.test`,
          },
        }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ requestingClient: { clientId: 'client-abc', ...strippedClient } })
    );
    expect((await response.json()).requestingClient).toEqual({
      clientId: 'client-abc',
      ...strippedClient,
    });
  });
});
