// @jest-needs-db
process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

import { NextRequest } from 'next/server';

jest.mock('@/lib/device-auth/device-auth', () => ({
  ...jest.requireActual('@/lib/device-auth/device-auth'),
  pollDeviceAuthRequest: jest.fn(),
  denyDeviceAuthRequest: jest.fn(),
  cancelDeviceAuthRequest: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/device-auth/device-auth-viewer-token');
jest.mock('@vercel/firewall');
jest.mock('@sentry/nextjs');

import {
  pollDeviceAuthRequest,
  denyDeviceAuthRequest,
  cancelDeviceAuthRequest,
  DEVICE_AUTH_REFUSAL_CODES,
  DeviceAuthRefusalError,
} from '@/lib/device-auth/device-auth';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { verifyDeviceAuthViewerToken } from '@/lib/device-auth/device-auth-viewer-token';
import { checkRateLimit } from '@vercel/firewall';
import * as Sentry from '@sentry/nextjs';
import { GET, DELETE } from './route';

const mockPoll = jest.mocked(pollDeviceAuthRequest);
const mockDeny = jest.mocked(denyDeviceAuthRequest);
const mockCancel = jest.mocked(cancelDeviceAuthRequest);
const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockVerifyToken = jest.mocked(verifyDeviceAuthViewerToken);
const mockCheckRateLimit = jest.mocked(checkRateLimit);

const fakeUser = { id: 'user-1' } as never;

describe('GET /api/device-auth/codes/[code] (legacy poll)', () => {
  const pollSecret = 'poll-secret-value-for-the-requesting-client';

  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false } as never);
  });

  test('answers 429 to a limited poll without looking up the code', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true } as never);

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: pollSecret }),
    });

    expect(response.status).toBe(429);
    expect(mockPoll).not.toHaveBeenCalled();
  });

  test('returns 202 for pending', async () => {
    mockPoll.mockResolvedValue({ status: 'pending' });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: pollSecret }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'pending' });
    expect(mockPoll).toHaveBeenCalledWith(pollSecret);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  test('returns 200 with token for approved', async () => {
    mockPoll.mockResolvedValue({
      status: 'approved',
      token: 'jwt',
      userId: 'user-1',
      userEmail: 'user@example.com',
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: pollSecret }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'approved',
      token: 'jwt',
      userId: 'user-1',
      userEmail: 'user@example.com',
      requestingClient: null,
      clientConfirmed: false,
    });
  });

  test('returns the confirmed client with an approved pairing', async () => {
    mockPoll.mockResolvedValue({
      status: 'approved',
      token: 'jwt',
      userId: 'user-1',
      userEmail: 'user@example.com',
      requestingClient: {
        clientId: 'client-abc',
        clientName: 'Claude Desktop',
        redirectOrigin: 'https://client.test',
      },
      clientConfirmed: true,
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: 'ABCD-EFGH' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'approved',
      requestingClient: {
        clientId: 'client-abc',
        clientName: 'Claude Desktop',
        redirectOrigin: 'https://client.test',
      },
      clientConfirmed: true,
    });
  });

  test('returns 403 for denied', async () => {
    mockPoll.mockResolvedValue({ status: 'denied' });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: pollSecret }),
    });
    expect(response.status).toBe(403);
  });

  test('returns 410 for expired', async () => {
    mockPoll.mockResolvedValue({ status: 'expired' });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: pollSecret }),
    });
    expect(response.status).toBe(410);
  });

  test('returns 400 for missing code', async () => {
    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ code: '' }),
    });
    expect(response.status).toBe(400);
  });
});

describe('DELETE /api/device-auth/codes/[code] (deny with viewer token)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false } as never);
    mockDeny.mockResolvedValue({ requestId: 'device-auth-request-1' });
  });

  function createRequest(code: string, headers?: Record<string, string>) {
    return new NextRequest(`http://localhost:3000/api/device-auth/codes/${code}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }

  test('returns 200 on successful deny', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'ABCD-EFGH', userId: 'user-1' });

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mockDeny).toHaveBeenCalledWith('ABCD-EFGH');
  });

  test('returns 403 when the viewer token cannot be verified', async () => {
    mockVerifyToken.mockResolvedValue(null);

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'expired-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Invalid or expired viewer token' });
    expect(mockDeny).not.toHaveBeenCalled();
  });

  test('returns 403 when viewer token code does not match route code', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'DIFFERENT', userId: 'user-1' });

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(403);
    expect(mockDeny).not.toHaveBeenCalled();
  });

  test('returns 403 when viewer token userId does not match authenticated user', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'ABCD-EFGH', userId: 'different-user' });

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(403);
    expect(mockDeny).not.toHaveBeenCalled();
  });

  test('returns 401 when user is not authenticated', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    } as never);

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(401);
  });

  test('returns 429 when rate limited', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'ABCD-EFGH', userId: 'user-1' });
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true } as never);

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(429);
    expect(mockDeny).not.toHaveBeenCalled();
  });

  test('returns 400 for missing code', async () => {
    const response = await DELETE(createRequest(''), { params: Promise.resolve({ code: '' }) });
    expect(response.status).toBe(400);
  });

  test('returns 409 on second deny (controlled refusal, not 500)', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'ABCD-EFGH', userId: 'user-1' });
    mockDeny.mockRejectedValue(
      new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending)
    );

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
      message: 'Device authorization request can no longer be denied',
    });
    expect(mockDeny).toHaveBeenCalledWith('ABCD-EFGH');
  });

  test('returns 404 when deny targets a non-existent request', async () => {
    mockVerifyToken.mockResolvedValue({ code: 'ABCD-EFGH', userId: 'user-1' });
    mockDeny.mockRejectedValue(
      new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotFound)
    );

    const response = await DELETE(
      createRequest('ABCD-EFGH', { 'x-device-auth-viewer-token': 'valid-token' }),
      { params: Promise.resolve({ code: 'ABCD-EFGH' }) }
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: DEVICE_AUTH_REFUSAL_CODES.requestNotFound,
      message: 'Not found',
    });
  });
});

describe('DELETE /api/device-auth/codes/[code] (cancel from the device)', () => {
  const pollSecret = 'poll-secret-9f8e7d6c5b4a3210fedcba9876543210abc';

  beforeEach(() => {
    jest.clearAllMocks();
    mockCancel.mockResolvedValue({ requestId: 'device-auth-request-1', changed: true });
  });

  function createRequest(code: string) {
    return new NextRequest(`http://localhost:3000/api/device-auth/codes/${code}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });
  }

  test('cancels by poll secret without a browser session', async () => {
    const response = await DELETE(createRequest(pollSecret), {
      params: Promise.resolve({ code: pollSecret }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mockCancel).toHaveBeenCalledWith(pollSecret);
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockDeny).not.toHaveBeenCalled();
  });

  test('returns 404 for a poll secret that matches no request', async () => {
    mockCancel.mockRejectedValue(
      new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotFound)
    );

    const response = await DELETE(createRequest(pollSecret), {
      params: Promise.resolve({ code: pollSecret }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: DEVICE_AUTH_REFUSAL_CODES.requestNotFound,
      message: 'Not found',
    });
  });

  test('returns 409 when the request was already approved', async () => {
    mockCancel.mockRejectedValue(
      new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending)
    );

    const response = await DELETE(createRequest(pollSecret), {
      params: Promise.resolve({ code: pollSecret }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
      message: 'Device authorization request can no longer be cancelled',
    });
  });

  test('returns 429 when a device cancel is rate limited', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true } as never);

    const response = await DELETE(createRequest(pollSecret), {
      params: Promise.resolve({ code: pollSecret }),
    });

    expect(response.status).toBe(429);
    expect(mockCancel).not.toHaveBeenCalled();
  });
});
