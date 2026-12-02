import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as HandoffTokenModule from '@/lib/app-shell/handoff-token';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as HandoffRouteModule from './route';
import { NextRequest } from 'next/server';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/handoff-token', () => ({
  consumeAppShellHandoff: jest.fn(),
}));
jest.mock('@/lib/app-shell/session', () => ({
  ...jest.requireActual<typeof SessionModule>('@/lib/app-shell/session'),
  loadAppShellUser: jest.fn(),
  readRequestUtsBrowserSession: jest.fn(),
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
  readRequestUtsBrowserSession,
} = jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { GET } = jest.requireActual<typeof HandoffRouteModule>('./route');

const mockConsume = jest.mocked(consumeAppShellHandoff);
const mockLoadUser = jest.mocked(loadAppShellUser);
const mockReadUtsSession = jest.mocked(readRequestUtsBrowserSession);

beforeEach(() => {
  mockConsume.mockReset();
  mockLoadUser.mockReset();
  mockReadUtsSession.mockReset();
  mockReadUtsSession.mockResolvedValue(null);
  mockLoadUser.mockResolvedValue({ status: 'active', user: shellUser('user-1') });
});

function handoffRequest(token?: string, origin = 'https://kilo.example'): NextRequest {
  const url = new URL(`${origin}/app-shell/handoff`);
  if (token !== undefined) url.searchParams.set('token', token);
  return new NextRequest(url);
}

describe('GET /app-shell/handoff', () => {
  test('sets a shell-scoped session cookie and redirects to the stored target', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/github-app?organizationId=org-1',
      webSessionPepper: 'pepper-at-consume',
      utsSessionId: null,
    });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/app-shell/github-app?organizationId=org-1');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');

    const session = bindAppShellSession('user-1', 'pepper-at-consume');
    expect(mockLoadUser).toHaveBeenCalledWith(session);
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
      utsSessionId: null,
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

    expect(mockConsume).toHaveBeenCalledWith('');
    expect(response.headers.get('location')).toBe('/app-shell/expired');
  });

  test('does not hand a blocked account a shell session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'blocked-user',
      targetPath: '/app-shell/github-app',
      webSessionPepper: null,
      utsSessionId: null,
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
      utsSessionId: null,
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
      utsSessionId: null,
    });
    mockLoadUser.mockResolvedValue({ status: 'revoked' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });
});

describe('GET /app-shell/handoff bound to a UTS browser session', () => {
  const UTS_SESSION_ID = '1be016e1-bc7b-46a9-b54c-4ca712177c4a';

  function utsHandoff(utsSessionId = UTS_SESSION_ID) {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/github-app',
      webSessionPepper: 'pepper-at-consume',
      utsSessionId,
    });
  }

  test('sets a shell session bound to the live UTS session the request carries', async () => {
    utsHandoff();
    mockReadUtsSession.mockResolvedValue({ sessionId: UTS_SESSION_ID, subject: 'user-1' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(mockReadUtsSession).toHaveBeenCalledWith(null);
    expect(response.headers.get('location')).toBe('/app-shell/github-app');
    const cookie = response.cookies.get(APP_SHELL_SESSION_COOKIE);
    expect(await verifyAppShellSessionToken(cookie?.value)).toEqual(
      bindAppShellSession('user-1', 'pepper-at-consume', UTS_SESSION_ID)
    );
    expect(mockLoadUser).toHaveBeenCalledWith(
      bindAppShellSession('user-1', 'pepper-at-consume', UTS_SESSION_ID),
      { currentUtsSessionId: UTS_SESSION_ID }
    );
  });

  test('sends a hand-off whose UTS session has ended to the expired page', async () => {
    utsHandoff();
    mockReadUtsSession.mockResolvedValue(null);

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
    expect(mockLoadUser).not.toHaveBeenCalled();
  });

  test('refuses a stale hand-off minted for a different UTS session', async () => {
    utsHandoff();
    mockReadUtsSession.mockResolvedValue({
      sessionId: '4b0a1a0e-2a3f-4f2c-9f0a-1c2d3e4f5a6b',
      subject: 'user-1',
    });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('refuses a UTS session that belongs to another account', async () => {
    utsHandoff();
    mockReadUtsSession.mockResolvedValue({ sessionId: UTS_SESSION_ID, subject: 'user-2' });

    const response = await GET(handoffRequest('one-time-token'));

    expect(response.headers.get('location')).toBe('/app-shell/expired');
    expect(response.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
  });

  test('keeps the legacy path for a hand-off minted without a UTS session', async () => {
    mockConsume.mockResolvedValue({
      userId: 'user-1',
      targetPath: '/app-shell/github-app',
      webSessionPepper: null,
      utsSessionId: null,
    });

    const response = await GET(handoffRequest('one-time-token'));

    expect(mockReadUtsSession).not.toHaveBeenCalled();
    expect(response.headers.get('location')).toBe('/app-shell/github-app');
  });
});
