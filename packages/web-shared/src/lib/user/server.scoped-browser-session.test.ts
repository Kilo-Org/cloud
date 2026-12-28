import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { resetRetiredNextAuthCookieReportForTest } from '@kilocode/web-shared/lib/user/retired-nextauth-cookie';
import type { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type {
  BrowserAuthority,
  BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as ServerModule from './server';

const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockReadBrowserAuthority =
  jest.fn<(cookieHeader: string | null, secure: boolean) => Promise<BrowserAuthorityRead>>();
const mockFindUserById = jest.fn<typeof findUserById>();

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
      result.authority.family !== 'uts' || result.authority.user_id === null
        ? null
        : ((await mockFindUserById(result.authority.user_id, db)) ?? null);
    return { ...result, user };
  },
}));

let server: typeof ServerModule;

beforeAll(async () => {
  server = await import('./server');
});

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
const liveMissingCredential: BrowserAuthority = { ...row(), state: 'live' };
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
});
afterEach(() => {
  jest.restoreAllMocks();
});

test.each(['missing_credential', 'ended'] as const)(
  'an established %s binding signs the browser out',
  async kind => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
    mockReadBrowserAuthority.mockResolvedValue({ kind, authority: authorityFor[kind] });
    expect(await server.getUserFromSession()).toBeNull();
    expect(await server.getBrowserSessionState()).toEqual({ status: 'signed_out' });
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

test('an unknown binding fails closed and gives an unavailable status', async () => {
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getBrowserSessionState()).toEqual({
    status: 'unavailable',
    retryAfterSeconds: null,
  });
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
});

test('a retired NextAuth cookie signs no browser in and logs per window', async () => {
  resetReportWindowsForTest();
  resetRetiredNextAuthCookieReportForTest();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const logged = () => warn.mock.calls.map(([line]) => JSON.parse(String(line)));

  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getUserFromSession()).toBeNull();
  expect(logged()).toEqual([{ event: 'retired_nextauth_cookie_ignored', count: 1 }]);

  clock.mockReturnValue(1_000_000 + REPORT_WINDOW_MS);
  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  expect(await server.getUserFromSession()).toBeNull();
  expect(logged()).toEqual([
    { event: 'retired_nextauth_cookie_ignored', count: 1 },
    { event: 'retired_nextauth_cookie_ignored', count: 1 },
  ]);
});

test('a retired scoped nextauth authority row is rejected', async () => {
  const original = { ...row(), family: 'nextauth' as const };
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockReadBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority: original,
    credential: 'retired-jwt',
  });
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getBrowserSessionState()).toEqual({ status: 'signed_out' });
});
