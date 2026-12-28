const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn();
const mockApproveDeviceAuthRequest = jest.fn();

jest.mock('@vercel/firewall', () => ({
  checkRateLimit: jest.fn(async () => ({ rateLimited: false })),
}));
jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock('@/lib/device-auth/device-auth', () => {
  const actual = jest.requireActual('@/lib/device-auth/device-auth');
  return {
    ...actual,
    approveDeviceAuthRequest: (...args: unknown[]) => mockApproveDeviceAuthRequest(...args),
  };
});

import { POST } from './route';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';

function createRequest(headers: Record<string, string> = {}) {
  return new Request(`${APP_URL}/api/device-auth/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(APP_URL).origin, ...headers },
    body: JSON.stringify({ code: 'ABCD-EFGH' }),
  });
}

describe('POST /api/device-auth/tokens integration', () => {
  beforeEach(() => {
    mockHeaders.mockReset();
    mockGetServerSession.mockReset();
    mockApproveDeviceAuthRequest.mockReset();
  });

  test('approves with a valid same-origin current session', async () => {
    const user = await insertTestUser({ web_session_pepper: 'current-session-pepper' });
    const cookie = await scopedWebSessionCookie(user);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    mockApproveDeviceAuthRequest.mockResolvedValue({
      id: crypto.randomUUID(),
      requestingClientName: null,
      userAgent: null,
      ipAddress: null,
    });

    const response = await POST(createRequest({ Cookie: cookie }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mockApproveDeviceAuthRequest).toHaveBeenCalledWith('ABCD-EFGH', user.id, {});
  });

  test.each(['valid bearer', 'empty authorization'])(
    'never approves with %s and a cookie',
    async kind => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const authorization =
        kind === 'valid bearer'
          ? `Bearer ${await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })}`
          : '';
      const cookie = await scopedWebSessionCookie(user);
      mockHeaders.mockResolvedValue(
        new Headers({
          Authorization: authorization,
          Cookie: cookie,
        })
      );
      mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, webSessionPepper: null });

      const response = await POST(createRequest({ Authorization: authorization, Cookie: cookie }));

      expect(response.status).toBe(401);
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(mockApproveDeviceAuthRequest).not.toHaveBeenCalled();
    }
  );
});
