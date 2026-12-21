import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as HandoffTokenModule from '@/lib/app-shell/handoff-token';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as HandoffRouteModule from './route';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import { NextRequest } from 'next/server';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  readScopedUtsBrowserSession: jest.fn(),
}));
jest.mock('@/lib/app-shell/handoff-token', () => ({
  consumeAppShellHandoff: jest.fn(),
}));
jest.mock('@/lib/app-shell/session', () => ({
  ...jest.requireActual<typeof SessionModule>('@/lib/app-shell/session'),
  loadAppShellUser: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked module and the modules under test are required here.
const { consumeAppShellHandoff } = jest.requireMock<typeof HandoffTokenModule>(
  '@/lib/app-shell/handoff-token'
);
const {
  APP_SHELL_SESSION_COOKIE,
  bindAppShellSession,
  verifyAppShellSessionToken,
  loadAppShellUser,
} = jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { GET } = jest.requireActual<typeof HandoffRouteModule>('./route');
const { readScopedUtsBrowserSession } = jest.requireMock<typeof UserServer>(
  '@kilocode/web-shared/lib/user/server'
);

const mockConsume = jest.mocked(consumeAppShellHandoff);
const mockLoadUser = jest.mocked(loadAppShellUser);

const browser = {
  status: 'active' as const,
  user: shellUser('user-1'),
  userId: 'user-1',
  sessionId: 'uts-session-1',
};

beforeEach(() => {
  mockConsume.mockReset();
  jest.mocked(readScopedUtsBrowserSession).mockReset();
  jest.mocked(readScopedUtsBrowserSession).mockResolvedValue(browser);
  mockLoadUser.mockReset();
  mockLoadUser.mockResolvedValue({ status: 'active', user: shellUser('user-1') });
});

function handoffRequest(
  token?: string,
  origin = 'https://kilo.example',
  headers: Record<string, string> = {}
): NextRequest {
  const url = new URL(`${origin}/app-shell/handoff`);
  if (token !== undefined) url.searchParams.set('token', token);
  return new NextRequest(url, {
    headers: {
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      ...headers,
    },
  });
}

describe('GET /app-shell/handoff', () => {
  test('sets a shell-scoped session cookie and redirects to the stored target', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/github-app?organizationId=org-1',
      webSessionPepper: 'pepper-at-consume',
      utsSessionId: 'uts-session-1',
    });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/app-shell/github-app?organizationId=org-1');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');

    const session = bindAppShellSession('user-1', 'pepper-at-consume', 'uts-session-1');
    expect(mockLoadUser).toHaveBeenCalledWith(session, { browser });
    const cookie = response.cookies.get(APP_SHELL_SESSION_COOKIE);
    expect(cookie?.path).toBe('/app-shell');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('lax');
    expect(await verifyAppShellSessionToken(cookie?.value)).toEqual(session);
  });

  test('redirects on the origin the browser requested, not the bind host', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/connected-accounts',
      webSessionPepper: null,
      utsSessionId: 'uts-session-1',
    });

    // The dev server binds 0.0.0.0, so a Location built from `request.url` would
    // send the browser to a different host than the one that holds the cookie.
    const response = await GET(handoffRequest('one-time-token', 'http://0.0.0.0:3000'));

    const location = response.headers.get('location');
    expect(location).toBe('/app-shell/connected-accounts');
    expect(location).not.toContain('0.0.0.0');
    expect(location).not.toContain('://');
  });

  test('sends a replayed or expired token to the terminal page instead of a page', async () => {
    mockConsume.mockResolvedValue(null);

    const response = await GET(handoffRequest('spent-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('sends a stripped token to the terminal page', async () => {
    mockConsume.mockResolvedValue(null);

    const response = await GET(handoffRequest());

    expect(mockConsume).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toBe('/app-shell/expired');
  });

  test('does not hand a blocked account a shell session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'blocked-user',
      targetPath: '/app-shell/github-app',
      webSessionPepper: null,
      utsSessionId: 'uts-session-1',
    });
    mockLoadUser.mockResolvedValue({ status: 'restricted' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/account-unavailable');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('does not hand a deleted account a shell session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'deleted-user',
      targetPath: '/app-shell/github-app',
      webSessionPepper: null,
      utsSessionId: 'uts-session-1',
    });
    mockLoadUser.mockResolvedValue({ status: 'gone' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('does not hand a session revoked after the token was spent a shell session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/github-app',
      webSessionPepper: 'pepper-before-reset',
      utsSessionId: 'uts-session-1',
    });
    mockLoadUser.mockResolvedValue({ status: 'revoked' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test.each([
    ['cross-site navigation', { 'sec-fetch-site': 'cross-site' }],
    ['subresource fetch', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }],
    ['iframe load', { 'sec-fetch-dest': 'iframe' }],
    ['speculative prefetch', { purpose: 'prefetch' }],
  ])('refuses a %s without spending the token', async (_name, headers) => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/connected-accounts',
      webSessionPepper: null,
      utsSessionId: 'uts-session-1',
    });

    const response = await GET(handoffRequest('one-time-token', 'https://kilo.example', headers));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mockConsume).not.toHaveBeenCalled();
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('refuses a hand-off with no bound UTS session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/connected-accounts',
      webSessionPepper: null,
      utsSessionId: '',
    });

    const response = await GET(handoffRequest('legacy-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('refuses to redeem without a live UTS browser session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/connected-accounts',
      webSessionPepper: null,
      utsSessionId: 'uts-session-1',
    });
    jest.mocked(readScopedUtsBrowserSession).mockResolvedValue(null);

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(mockConsume).not.toHaveBeenCalled();
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('refuses a hand-off bound to a different UTS session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/connected-accounts',
      webSessionPepper: null,
      utsSessionId: 'other-uts-session',
    });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });
});
