const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn();
const mockCreateDeviceSessionWithAttestedKey = jest.fn();
const mockCreateDeviceSessionWithCredentials = jest.fn();
const mockVerifyAdmissionAsync = jest.fn();
const mockAddressRateLimited = jest.fn<Promise<boolean>, [Request]>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock('@/lib/auth/device-sessions', () => ({
  createDeviceSessionWithAttestedKey: (...args: unknown[]) =>
    mockCreateDeviceSessionWithAttestedKey(...args),
  createDeviceSessionWithCredentials: (...args: unknown[]) =>
    mockCreateDeviceSessionWithCredentials(...args),
}));

// The route refuses a request with no verified proof, and a real proof needs a
// live App Attest or Play Integrity verdict. This suite covers the credential
// exchange behind that gate, so the gate is stubbed as passing.
jest.mock('@/lib/auth/native-admission', () => ({
  ...jest.requireActual('@/lib/auth/native-admission'),
  requireAdmissionPayload: () => ({
    platform: 'android',
    kind: 'assertion',
    challenge: 'challenge',
    payload: 'integrity-token',
  }),
  verifyAdmissionAsync: (...args: unknown[]) => mockVerifyAdmissionAsync(...args),
}));

// The caller-address firewall rule needs a live Vercel firewall, so the suite
// answers it here. Every case defaults to `allowed`; the limited case covers
// the 429 answer and that no session row is written.
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: (request: Request) => mockAddressRateLimited(request),
  checkNativeTokenUserRateLimit: async () => 'allowed' as const,
}));

import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import { POST } from './route';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';

const credentials = {
  token: 'short-lived-token',
  refreshToken: 'refresh-token',
  expiresIn: 3600,
};

function createRequest(headers: Record<string, string> = {}) {
  return new NextRequest(`${APP_URL}/api/auth/native/exchange`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ admission: { platform: 'android' } }),
  });
}

function setCurrentSession(userId: string, webSessionPepper: string | null) {
  mockHeaders.mockResolvedValue(new Headers({ Cookie: 'next-auth.session-token=valid-cookie' }));
  mockGetServerSession.mockResolvedValue({ kiloUserId: userId, webSessionPepper });
}

function expectNoCredentialsIssued() {
  expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
}

describe('POST /api/auth/native/exchange integration', () => {
  beforeEach(() => {
    mockHeaders.mockReset();
    mockGetServerSession.mockReset();
    mockCreateDeviceSessionWithAttestedKey.mockReset();
    mockCreateDeviceSessionWithCredentials.mockReset();
    mockVerifyAdmissionAsync.mockReset();
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'android' });
    mockAddressRateLimited.mockReset();
    mockAddressRateLimited.mockResolvedValue(false);
  });

  test('answers 429 to a limited address and writes no device session', async () => {
    const user = await insertTestUser({ api_token_pepper: null });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    mockAddressRateLimited.mockResolvedValue(true);

    const response = await POST(createRequest({ Authorization: `Bearer ${token}` }));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockAddressRateLimited).toHaveBeenCalledTimes(1);
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
    expectNoCredentialsIssued();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('exchanges a legacy generated API token with a null pepper and device authorization code', async () => {
    const user = await insertTestUser({ api_token_pepper: null });
    const token = await generateApiToken(
      user,
      { deviceAuthRequestCode: 'ABCD-EFGH' },
      { expiresIn: TOKEN_EXPIRY.thirtyDays }
    );
    mockCreateDeviceSessionWithCredentials.mockResolvedValue({
      ...credentials,
      sessionId: 'device-session-id',
    });

    const response = await POST(createRequest({ Authorization: `Bearer ${token}` }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(credentials);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockCreateDeviceSessionWithCredentials).toHaveBeenCalledWith({
      userId: user.id,
      userAgent: undefined,
      user: expect.objectContaining({ id: user.id }),
    });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test.each([
    [
      'one-hour legacy token',
      (user: Awaited<ReturnType<typeof insertTestUser>>) =>
        generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.oneHour }),
    ],
    [
      'device-session access token',
      (user: Awaited<ReturnType<typeof insertTestUser>>) =>
        generateApiToken(
          user,
          { deviceSessionId: crypto.randomUUID() },
          { expiresIn: TOKEN_EXPIRY.oneHour }
        ),
    ],
    [
      'worker audience token',
      (user: Awaited<ReturnType<typeof insertTestUser>>) =>
        jwt.sign(
          {
            version: 3,
            kiloUserId: user.id,
            apiTokenPepper: user.api_token_pepper,
            env: process.env.NODE_ENV,
            aud: KILO_GATEWAY_AUDIENCE,
          },
          getEnvVariable('NEXTAUTH_SECRET'),
          { algorithm: 'HS256', expiresIn: TOKEN_EXPIRY.oneHour }
        ),
    ],
    [
      'cloud-agent token',
      (user: Awaited<ReturnType<typeof insertTestUser>>) =>
        generateApiToken(
          user,
          { tokenSource: 'cloud-agent' },
          { expiresIn: TOKEN_EXPIRY.thirtyDays }
        ),
    ],
  ])('rejects a %s without issuing credentials', async (_name, createToken) => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const response = await POST(
      createRequest({ Authorization: `Bearer ${await createToken(user)}` })
    );

    expect(response.status).toBe(401);
    expectNoCredentialsIssued();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test.each([
    ['empty', ''],
    ['malformed', 'Basic not-a-bearer-token'],
  ])(
    'does not fall back to a valid cookie for an %s authorization header',
    async (_name, authorization) => {
      const user = await insertTestUser({ web_session_pepper: 'current-session-pepper' });
      setCurrentSession(user.id, user.web_session_pepper);

      const response = await POST(
        createRequest({
          Authorization: authorization,
          Cookie: 'next-auth.session-token=valid-cookie',
        })
      );

      expect(response.status).toBe(401);
      expectNoCredentialsIssued();
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test('does not issue credentials for a same-origin revoked session', async () => {
    const user = await insertTestUser({ web_session_pepper: 'current-session-pepper' });
    setCurrentSession(user.id, 'revoked-session-pepper');

    const response = await POST(
      createRequest({
        Origin: new URL(APP_URL).origin,
        Cookie: 'next-auth.session-token=valid-cookie',
      })
    );

    expect(response.status).toBe(401);
    expectNoCredentialsIssued();
  });

  test('does not issue credentials for a same-origin request holding only the retired cookie', async () => {
    const user = await insertTestUser({ blocked_reason: 'blocked for integration test' });
    setCurrentSession(user.id, null);

    const response = await POST(
      createRequest({
        Origin: new URL(APP_URL).origin,
        Cookie: 'next-auth.session-token=valid-cookie',
      })
    );

    expect(response.status).toBe(401);
    expectNoCredentialsIssued();
  });

  test('binds a verified iOS key and returns the pair from the same call', async () => {
    const user = await insertTestUser({ api_token_pepper: null });
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: 'ios-key',
      publicKey: 'spki',
    });
    mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
      ...credentials,
      sessionId: 'device-session-id',
    });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await POST(createRequest({ Authorization: `Bearer ${token}` }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(credentials);
    expect(mockCreateDeviceSessionWithAttestedKey).toHaveBeenCalledWith({
      userAgent: undefined,
      user: expect.objectContaining({ id: user.id }),
      verification: { ok: true, platform: 'ios', keyId: 'ios-key', publicKey: 'spki' },
    });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  test('refuses a key bound to a different account', async () => {
    const user = await insertTestUser({ api_token_pepper: null });
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: 'ios-key',
      existingKeyUserId: 'another-account',
    });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await POST(createRequest({ Authorization: `Bearer ${token}` }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
    expectNoCredentialsIssued();
  });
});
