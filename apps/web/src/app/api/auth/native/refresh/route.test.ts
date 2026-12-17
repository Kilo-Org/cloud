import { NextRequest } from 'next/server';

jest.mock('@/lib/auth/device-sessions');
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: jest.fn(),
}));

import { POST } from './route';
import { rotateRefreshToken } from '@/lib/auth/device-sessions';
import { isNativeTokenAddressRateLimited } from '@/lib/auth/native-token-rate-limit';

const mockRotateRefreshToken = jest.mocked(rotateRefreshToken);
const mockAddressRateLimited = jest.mocked(isNativeTokenAddressRateLimited);

describe('POST /api/auth/native/refresh', () => {
  const createRequest = (body: unknown) =>
    new NextRequest('http://localhost:3000/api/auth/native/refresh', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });

  const createMalformedRequest = () =>
    new NextRequest('http://localhost:3000/api/auth/native/refresh', {
      method: 'POST',
      body: '{',
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    jest.clearAllMocks();
    mockAddressRateLimited.mockResolvedValue(false);
  });

  it('answers 429 to a limited address without touching the refresh token', async () => {
    mockAddressRateLimited.mockResolvedValue(true);

    const response = await POST(createRequest({ refreshToken: 'valid-refresh' }));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockRotateRefreshToken).not.toHaveBeenCalled();
  });

  it('returns 200 with new pair on successful rotation', async () => {
    mockRotateRefreshToken.mockResolvedValue({
      ok: true,
      token: 'new-access-token',
      refreshToken: 'new-refresh-token',
      expiresIn: 3600,
    });

    const response = await POST(createRequest({ refreshToken: 'valid-refresh' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'new-access-token',
      refreshToken: 'new-refresh-token',
      expiresIn: 3600,
    });
  });

  it('returns 401 for unknown refresh token', async () => {
    mockRotateRefreshToken.mockResolvedValue({
      ok: false,
      error: 'INVALID_REFRESH_TOKEN',
    });

    const response = await POST(createRequest({ refreshToken: 'bogus' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'INVALID_REFRESH_TOKEN' });
  });

  it('returns 401 for reused refresh token', async () => {
    mockRotateRefreshToken.mockResolvedValue({
      ok: false,
      error: 'INVALID_REFRESH_TOKEN',
    });

    const response = await POST(createRequest({ refreshToken: 'reused-refresh' }));
    expect(response.status).toBe(401);
  });

  it('returns 401 for revoked session', async () => {
    mockRotateRefreshToken.mockResolvedValue({
      ok: false,
      error: 'SESSION_REVOKED',
    });

    const response = await POST(createRequest({ refreshToken: 'revoked-session-refresh' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'SESSION_REVOKED' });
  });

  it('returns 401 for blocked user', async () => {
    mockRotateRefreshToken.mockResolvedValue({
      ok: false,
      error: 'USER_BLOCKED',
    });

    const response = await POST(createRequest({ refreshToken: 'blocked-user-refresh' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'USER_BLOCKED' });
  });

  it('answers a retryable 503 when a server secret cannot be read, even inside a query error', async () => {
    const unavailable = Object.assign(new Error('STS did not return a usable bundle'), {
      name: 'SecretUnavailableError',
      reason: 'unavailable',
    });
    mockRotateRefreshToken.mockRejectedValue(new Error('Failed query', { cause: unavailable }));

    const response = await POST(createRequest({ refreshToken: 'valid-refresh' }));

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(await response.json()).toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
  });

  it('keeps any other failure a server error', async () => {
    mockRotateRefreshToken.mockRejectedValue(new Error('Failed query'));

    await expect(POST(createRequest({ refreshToken: 'valid-refresh' }))).rejects.toThrow(
      'Failed query'
    );
  });

  it('returns 400 for missing refreshToken', async () => {
    const response = await POST(createRequest({}));
    expect(response.status).toBe(400);
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await POST(createMalformedRequest());
    expect(response.status).toBe(400);
  });
});
