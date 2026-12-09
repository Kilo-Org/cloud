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
const APP = 'http://localhost:3000';
function revoke(cookie: string, headers: Record<string, string> = {}, body?: unknown) {
  return POST(
    new Request(`${APP}/api/auth/revoke-web-session`, {
      method: 'POST',
      headers: {
        cookie,
        'sec-fetch-site': 'same-origin',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
}

beforeEach(() => jest.resetAllMocks());

const entryRefusals: Array<[string, Record<string, string>]> = [
  ['a bearer', { authorization: 'Bearer synthetic-bearer' }],
  ['a cross-site submission', { 'sec-fetch-site': 'cross-site' }],
  ['another origin', { origin: 'https://attacker.example', 'sec-fetch-site': 'same-origin' }],
];

test.each(entryRefusals)(
  '%s is refused before any cookie is read and revokes nothing',
  async (_name, headers) => {
    const response = await revoke(
      '__Host-kilo-web-binding-fixture=fixture; next-auth.session-token=fixture',
      headers
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
  }
);

test('a submission with neither Origin nor Fetch Metadata is refused', async () => {
  const response = await POST(
    new Request(`${APP}/api/auth/revoke-web-session`, {
      method: 'POST',
      headers: { cookie: 'next-auth.session-token=fixture' },
    })
  );
  expect(response.status).toBe(403);
  expect(getUserFromAuth).not.toHaveBeenCalled();
});

test('without a UTS app origin the legacy flow still requires same-origin', async () => {
  const saved = {
    vercel: process.env.VERCEL,
    environment: process.env.VERCEL_ENV,
    target: process.env.VERCEL_TARGET_ENV,
  };
  // A deployment UTS serves no `kilo-web` callback for: the guard compares the Origin with the
  // address the request reached instead of a registered app origin.
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  delete process.env.VERCEL_TARGET_ENV;
  try {
    const crossSite = await revoke('next-auth.session-token=fixture', {
      origin: 'https://attacker.example',
    });
    expect(crossSite.status).toBe(403);
    expect(getUserFromAuth).not.toHaveBeenCalled();

    jest.mocked(getUserFromAuth).mockResolvedValueOnce({ user, authFailedResponse: null });
    expect((await revoke('next-auth.session-token=fixture')).status).toBe(200);
    expect(revokeWebSessions).toHaveBeenCalledWith(user.id, undefined, true);
  } finally {
    if (saved.vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = saved.vercel;
    if (saved.environment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = saved.environment;
    if (saved.target === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = saved.target;
  }
});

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

test('a revocation bound to another account is refused without revoking either', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null });
  const changed = await revoke('next-auth.session-token=fixture', {}, {
    expectedUserId: 'synthetic-other-account',
  });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: 'session_changed' });
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a revocation bound to the current account revokes it', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null });
  const revoked = await revoke('next-auth.session-token=fixture', {}, {
    expectedUserId: user.id,
  });
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ success: true, revoked: true });
  expect(revokeWebSessions).toHaveBeenCalledWith(user.id, undefined, true);
});

test('a revocation with no live session says so instead of reporting a revoked one', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json({ success: false, error: 'unauthorized' }, { status: 401 }),
  });
  const empty = await revoke('next-auth.session-token=fixture');
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ success: true, revoked: false });
  expect(revokeWebSessions).not.toHaveBeenCalled();
});
