import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { encode } from 'next-auth/jwt';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { resetRetiredNextAuthCookieReportForTest } from '@kilocode/web-shared/lib/user/retired-nextauth-cookie';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import type { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type {
  BrowserAuthority,
  BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as ServerModule from './server';

// SWC does not hoist `jest.mock` in this module, so the factories are registered explicitly with
// `jest.doMock` before the deferred import; each factory only reads its mock when the subject
// calls it, so module evaluation order cannot leave the real implementation in place.
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockGetServerSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadBrowserAuthority =
  jest.fn<(cookieHeader: string | null, secure: boolean) => Promise<BrowserAuthorityRead>>();
const mockFindUserById = jest.fn<typeof findUserById>();

jest.doMock('next-auth', () => ({
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.doMock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.doMock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: Parameters<typeof findUserById>) => mockFindUserById(...args),
}));
jest.doMock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/domain-gates'),
  isUserBlacklistedByDomain: async () => false,
}));
jest.doMock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  ),
  readBrowserAuthority: (cookieHeader: string | null, secure: boolean) =>
    mockReadBrowserAuthority(cookieHeader, secure),
  readBrowserAuthorityWithUser: async (cookieHeader: string | null, secure: boolean) => {
    const result = await mockReadBrowserAuthority(cookieHeader, secure);
    if (result.kind !== 'current') return result;
    const user =
      result.authority.family === 'nextauth' || result.authority.user_id === null
        ? null
        : ((await mockFindUserById(result.authority.user_id, db)) ?? null);
    return { ...result, user };
  },
}));

// A static `import './server'` would evaluate the subject before these doMock factories are
// registered under SWC, so the subject loads after them; the dynamic import substitutes for the
// hoisting that `jest.mock` would have provided.
let server: typeof ServerModule;

beforeAll(async () => {
  server = await import('./server');
});

/** A stored credential digest, as the authority row carries for a browser that may still present one. */
const CREDENTIAL_DIGEST = '6a3f1c2d9b7e4058a1d6c3e9f2b0478c5d1e8a3b6c9f2d5e8a1b4c7d0e3f6a9b';
const row = (): BrowserAuthority => ({
  binding_hash: 'synthetic',
  generation: '6f1d2c3b-4a59-4e8f-9b07-1c2d3e4f5a6b',
  state: 'live',
  family: 'uts',
  credential_hash: CREDENTIAL_DIGEST,
  user_id: 'synthetic-user',
  expires_at: '2026-12-31T00:00:00.000Z',
  binding_expires_at: '2026-12-31T00:00:00.000Z',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
  last_end_hash: null,
});
/** A live row whose browser presents no credential for its generation. */
const liveMissingCredential: BrowserAuthority = { ...row(), state: 'live' };
/** The identity-free row an explicit end leaves behind. */
const endedIdentityFree: BrowserAuthority = {
  ...row(),
  state: 'ended',
  family: null,
  credential_hash: null,
  user_id: null,
};
const authorityFor = {
  missing_credential: liveMissingCredential,
  ended: endedIdentityFree,
} as const;

const legacy = 'next-auth.session-token=older-unscoped';
const bindingOnly = `kilo-web-binding-synthetic=fixture; ${legacy}`;

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    // An unregistered deployment serves no UTS browser sign-in while still admitting local cookies.
    VERCEL: undefined,
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
    KILO_BROWSER_SESSIONS: undefined,
  });
});
afterEach(() => {
  jest.restoreAllMocks();
});

test.each(['missing_credential', 'ended'] as const)(
  'an established %s binding excludes an older unscoped session when UTS browser sign-in is off',
  async kind => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
    mockReadBrowserAuthority.mockResolvedValue({ kind, authority: authorityFor[kind] });
    expect(await server.getUserFromSession()).toBeNull();
    expect(await server.getBrowserSessionState()).toEqual({ status: 'signed_out' });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  }
);

test('a supplied authority snapshot is reused without re-reading the authority row or headers', async () => {
  const authorityRead: BrowserAuthorityRead = { kind: 'ended', authority: endedIdentityFree };
  const requestHeaders = new Headers({ cookie: bindingOnly });
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'ended', authority: endedIdentityFree });
  mockHeaders.mockResolvedValue(requestHeaders);

  expect(await server.getBrowserSessionState({ authorityRead, requestHeaders })).toEqual({
    status: 'signed_out',
  });
  expect(mockReadBrowserAuthority).not.toHaveBeenCalled();
  expect(mockHeaders).not.toHaveBeenCalled();
});

test('an unknown binding fails closed and gives an unavailable status without legacy hydration', async () => {
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getBrowserSessionState()).toEqual({
    status: 'unavailable',
    retryAfterSeconds: null,
  });
  expect(mockGetServerSession).not.toHaveBeenCalled();
});

test('stale authority cookies are signed out, not a retry', async () => {
  mockHeaders.mockResolvedValue(
    new Headers({
      cookie: 'kilo-web-authority-00000000-0000-4000-8000-000000000001=fixture; ' + bindingOnly,
    })
  );
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'stale' });
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getBrowserSessionState()).toEqual({ status: 'signed_out' });
  expect(mockGetServerSession).not.toHaveBeenCalled();
});

test('an untagged stale binding falls back to the legacy read', async () => {
  // Only the binding and the older NextAuth cookie: no scoped generation claims the browser, so
  // the stale read must not refuse it before the unscoped session is read.
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'stale' });
  mockGetServerSession.mockResolvedValue({ kiloUserId: 'legacy-fixture' });
  expect(await server.getUserFromSession()).toEqual({ id: 'legacy-fixture' });
  expect(mockGetServerSession).toHaveBeenCalled();
});

test('a never-established untagged browser keeps the legacy read when UTS browser sign-in is off', async () => {
  resetReportWindowsForTest();
  resetRetiredNextAuthCookieReportForTest();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  mockGetServerSession.mockResolvedValue({ kiloUserId: 'legacy-fixture' });
  expect(await server.getUserFromSession()).toEqual({ id: 'legacy-fixture' });
  expect(mockReadBrowserAuthority).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

test('where UTS is selected the retired NextAuth cookie signs no browser in', async () => {
  delete process.env.VERCEL;
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL_TARGET_ENV;
  resetReportWindowsForTest();
  resetRetiredNextAuthCookieReportForTest();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const logged = () => warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  mockGetServerSession.mockResolvedValue({ kiloUserId: 'legacy-fixture' });

  // The app shell and the page guard read the session twice for one request.
  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getUserFromSession()).toBeNull();
  expect(mockGetServerSession).not.toHaveBeenCalled();
  expect(logged()).toEqual([{ event: 'retired_nextauth_cookie_ignored', count: 1 }]);

  // A later request is counted too, and reports on the next window.
  clock.mockReturnValue(1_000_000 + REPORT_WINDOW_MS);
  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  expect(await server.getUserFromSession()).toBeNull();
  expect(logged()).toEqual([
    { event: 'retired_nextauth_cookie_ignored', count: 1 },
    { event: 'retired_nextauth_cookie_ignored', count: 1 },
  ]);
});

test('scoped legacy identity, pepper, and provenance come from primary authority and strict claims', async () => {
  const original = { ...row(), family: 'nextauth' as const };
  const user = defineTestUser({
    id: original.user_id ?? '',
    web_session_pepper: 'original-pepper',
  });
  const sessionId = '083f7f90-b2b9-4a0a-8e73-83c9d3191c86';
  const claims = {
    webBridgeGeneration: original.generation,
    webBridgePepperBinding: browserSessionPepperBinding(user.web_session_pepper),
    webSessionId: sessionId,
    authenticatedAt: 10,
    authProvider: 'workos',
    ssoSourceOrganizationId: 'fixture-sso-org',
    isNewUser: true,
  };
  const present = async (extras: Record<string, unknown> = {}) => {
    const credential = await encode({
      secret: getEnvVariable('NEXTAUTH_SECRET'),
      token: { ...claims, ...extras },
    });
    mockReadBrowserAuthority.mockResolvedValue({
      kind: 'current',
      authority: original,
      credential,
    });
  };
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockFindUserById.mockResolvedValue(user);
  await present();
  expect(await server.getBrowserSignInOrRedirect('/users/sign_in')).toEqual({
    user,
    authProvider: 'workos',
    ssoSourceOrganizationId: 'fixture-sso-org',
  });
  expect(await server.getUserFromAuth({ adminOnly: false })).toMatchObject({
    user,
    webSessionId: sessionId,
    webSessionPepper: user.web_session_pepper,
    authenticatedAt: 10,
    isNewUser: true,
  });
  const calls = mockFindUserById.mock.calls;
  expect(calls.some(([id, conn]) => id === user.id && conn === db)).toBe(true);

  const guidedWorkos = {
    appOrganizationId: 'd63955f6-4253-4dd1-8977-71b147c46258',
    workosOrganizationId: 'org_fixture',
  };
  for (const extras of [{ guidedMethodKey: 'a'.repeat(64) }, { guidedWorkos }]) {
    await present(extras);
    expect(await server.getBrowserSignInOrRedirect('/users/sign_in')).toEqual({
      user,
      authProvider: 'workos',
      ssoSourceOrganizationId: 'fixture-sso-org',
    });
  }

  mockFindUserById.mockResolvedValueOnce({ ...user, web_session_pepper: 'rotated-pepper' });
  expect(await server.getUserFromSession()).toBeNull();
  mockFindUserById.mockResolvedValueOnce({
    ...user,
    blocked_reason: createDeletionInProgressBlockedReason(),
  });
  expect(await server.getUserFromSession()).toBeNull();
  mockFindUserById.mockClear();
  for (const extras of [
    { guidedWorkos, sub: 'unrecognized-subject' },
    { guidedMethodKey: 'invalid' },
    { guidedWorkos: { ...guidedWorkos, appOrganizationId: 'invalid' } },
  ]) {
    await present(extras);
    expect(await server.getUserFromAuth({ adminOnly: false })).toMatchObject({
      user: null,
      authFailedResponse: { status: 401 },
    });
  }
  await present({ webBridgeGeneration: 'aac859f3-d8bc-4236-9852-47a390534f43' });
  expect(await server.getUserFromSession()).toBeNull();
  expect(mockFindUserById).not.toHaveBeenCalled();
  expect(mockGetServerSession).not.toHaveBeenCalled();
});
