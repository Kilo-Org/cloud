import { NextResponse } from 'next/server';
import { POST } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  revokeWebSessions: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  auditAuthRoute: (_request: unknown, _attempt: unknown, run: () => Promise<Response>) => run(),
  authAuditRequestFromHeaders: () => ({ route: '/api/auth/revoke-web-session', ip: null }),
}));

const user = defineTestUser({ id: 'synthetic-viewer' });
function revoke(cookie: string) {
  return POST(
    new Request('https://app.example.test/api/auth/revoke-web-session', {
      method: 'POST',
      headers: { cookie },
    })
  );
}

beforeEach(() => jest.resetAllMocks());

test.each(['__Host-kilo-web-binding-fixture=fixture', '__Host-kilo-web-authority-fixture=fixture'])(
  'a scoped marker cannot use legacy revoke or inspect an older cookie: %s',
  async marker => {
    const response = await revoke(`${marker}; next-auth.session-token=older`);
    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
  }
);

test('a resolved UTS family cannot rotate an account through the legacy route', async () => {
  jest
    .mocked(getUserFromAuth)
    .mockResolvedValue({ user, authFailedResponse: null, browserSessionFamily: 'uts' });
  expect((await revoke('kilo-web-session=fixture')).status).toBe(409);
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('untagged email/NextAuth revocation and the existing unavailable result are unchanged', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({ user, authFailedResponse: null });
  const legacy = 'next-auth.session-token=fixture';
  expect((await revoke(legacy)).status).toBe(200);
  expect(revokeWebSessions).toHaveBeenCalledWith(user.id, undefined, true);
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false as const, error: 'session_unavailable' },
      { status: 503, headers: { 'retry-after': '7' } }
    ),
    sessionCheckUnavailable: { retryAfterSeconds: 7 },
  });
  const unavailable = await revoke(legacy);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('retry-after')).toBe('7');
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});
