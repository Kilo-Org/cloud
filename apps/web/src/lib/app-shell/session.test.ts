import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as NextHeaders from 'next/headers';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as DomainGates from '@kilocode/web-shared/lib/user/domain-gates';
import type * as SessionModule from './session';
import type * as SignedToken from '@/lib/signed-token';
import type * as AppShellFlow from '@/lib/integrations/oauth/app-shell-flow';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('next/headers', () => ({ cookies: jest.fn(), headers: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: jest.fn(),
  decodeBrowserSessionCookie: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  cookieValues: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required here, after the
// mocks are registered.
const { cookies, headers } = jest.requireMock<typeof NextHeaders>('next/headers');
const { findUserById } = jest.requireMock<typeof FindUserById>(
  '@kilocode/web-shared/lib/user/find-user-by-id'
);
const { isUserBlacklistedByDomain } = jest.requireMock<typeof DomainGates>(
  '@kilocode/web-shared/lib/user/domain-gates'
);
const { browserSessionSetup, decodeBrowserSessionCookie } = jest.requireMock<{
  browserSessionSetup: jest.Mock;
  decodeBrowserSessionCookie: jest.Mock;
}>('@kilocode/web-shared/lib/uts-bff/browser-session');
const { cookieValues } = jest.requireMock<{ cookieValues: jest.Mock }>(
  '@kilocode/web-shared/lib/uts-bff/browser-session-config'
);
const {
  APP_SHELL_SESSION_COOKIE,
  APP_SHELL_SESSION_TTL_SECONDS,
  appShellSessionCookieOptions,
  bindAppShellSession,
  createAppShellSessionToken,
  loadAppShellUser,
  readAppShellSession,
  requireAppShellUser,
  verifyAppShellSessionToken,
} = jest.requireActual<typeof SessionModule>('./session');
const { createSignedToken } = jest.requireActual<typeof SignedToken>('@/lib/signed-token');
const { createAppShellFlowToken } = jest.requireActual<typeof AppShellFlow>(
  '@/lib/integrations/oauth/app-shell-flow'
);

const mockCookies = jest.mocked(cookies);
const mockHeaders = jest.mocked(headers);
const mockFindUserById = jest.mocked(findUserById);
const mockIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);

function requestWithCookies(values: Record<string, string>) {
  mockCookies.mockResolvedValue({
    get: (name: string) => (values[name] === undefined ? undefined : { name, value: values[name] }),
  } as Awaited<ReturnType<typeof cookies>>);
}

async function shellToken(userId: string, webSessionPepper: string | null = null): Promise<string> {
  return await createAppShellSessionToken(bindAppShellSession(userId, webSessionPepper));
}

async function shellTokenWithUts(
  userId: string,
  webSessionPepper: string | null,
  utsSessionId: string
): Promise<string> {
  return await createAppShellSessionToken(
    bindAppShellSession(userId, webSessionPepper, utsSessionId)
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  mockIsUserBlacklistedByDomain.mockResolvedValue(false);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('appShellSessionCookieOptions', () => {
  test('scopes the cookie to the shell path', () => {
    expect(appShellSessionCookieOptions()).toEqual({
      path: '/app-shell',
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      maxAge: APP_SHELL_SESSION_TTL_SECONDS,
    });
  });
});

describe('appShellSessionToken', () => {
  test('round-trips the user the hand-off named and its session binding', async () => {
    expect(await verifyAppShellSessionToken(await shellToken('user-1'))).toEqual({
      userId: 'user-1',
      webSessionBinding: null,
      utsSessionId: null,
    });
    expect(await verifyAppShellSessionToken(await shellToken('user-1', 'pepper-1'))).toEqual({
      userId: 'user-1',
      webSessionBinding: expect.any(String),
      utsSessionId: null,
    });
    expect(
      await verifyAppShellSessionToken(await shellTokenWithUts('user-1', 'pepper-1', 'uts-1'))
    ).toEqual({
      userId: 'user-1',
      webSessionBinding: expect.any(String),
      utsSessionId: 'uts-1',
    });
  });

  test('carries a digest of the web-session pepper, not the pepper', async () => {
    const token = await shellToken('user-1', 'pepper-1');
    const payload = Buffer.from(token.slice(0, token.indexOf('.')), 'base64url').toString('utf8');

    expect(payload).not.toContain('pepper-1');
  });

  test('refuses a tampered or missing token', async () => {
    const token = await shellToken('user-1');

    expect(await verifyAppShellSessionToken(`${token}x`)).toBeNull();
    expect(await verifyAppShellSessionToken(null)).toBeNull();
    expect(await verifyAppShellSessionToken('')).toBeNull();
  });

  test('refuses a token minted before sessions were bound to the pepper', async () => {
    const unbound = await createSignedToken({ purpose: 'app-shell-session', userId: 'user-1' });

    expect(await verifyAppShellSessionToken(unbound)).toBeNull();
  });

  test('refuses a signed token minted for another purpose', async () => {
    const session = bindAppShellSession('user-1', null);
    const flowToken = await createAppShellFlowToken({ session, state: 'oauth-state' });

    expect(await verifyAppShellSessionToken(flowToken)).toBeNull();
    // The same payload without the marker, as shell sessions were minted
    // before they carried one.
    expect(await verifyAppShellSessionToken(await createSignedToken({ ...session }))).toBeNull();
  });

  test('expires after the shell session lifetime', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const token = await shellToken('user-1');

    jest.setSystemTime(
      new Date(Date.parse('2026-01-01T00:00:00Z') + (APP_SHELL_SESSION_TTL_SECONDS + 1) * 1000)
    );

    expect(await verifyAppShellSessionToken(token)).toBeNull();
  });
});

describe('readAppShellSession', () => {
  test('reads only the shell cookie', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });

    await expect(readAppShellSession()).resolves.toEqual({
      userId: 'user-1',
      webSessionBinding: null,
      utsSessionId: null,
    });
  });

  test('does not accept a full web session as a shell session', async () => {
    // A signed-in browser on `/api/trpc` or `/credits` carries the NextAuth
    // cookie; the shell pages must not treat that as authority.
    requestWithCookies({ 'next-auth.session-token': 'web-session' });

    await expect(readAppShellSession()).resolves.toBeNull();
    await expect(requireAppShellUser()).resolves.toBeNull();
  });
});

describe('requireAppShellUser', () => {
  test('loads the user the shell cookie names', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
    expect(mockFindUserById).toHaveBeenCalledWith('user-1');
  });

  test('refuses a session whose account is gone', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('deleted-user') });
    mockFindUserById.mockResolvedValue(undefined);

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  // The web session path refuses these two accounts on every read (`R0` for the
  // domain, `R1` for the block). A shell credential lives for an hour after the
  // hand-off that minted it, so it repeats both checks instead of trusting the
  // mint.
  test('refuses a session whose account was blocked after the hand-off', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });
    mockFindUserById.mockResolvedValue({
      ...shellUser('user-1'),
      blocked_at: '2026-01-02T00:00:00.000Z',
      blocked_reason: 'abuse',
    });

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a session whose email domain is blocklisted', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));
    mockIsUserBlacklistedByDomain.mockResolvedValue(true);

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('accepts a session while the web-session pepper it was minted with is current', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1', 'pepper-1') });
    mockFindUserById.mockResolvedValue({ ...shellUser('user-1'), web_session_pepper: 'pepper-1' });

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
  });

  test('refuses a session after the web-session pepper rotates', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1', 'pepper-1') });
    mockFindUserById.mockResolvedValue({ ...shellUser('user-1'), web_session_pepper: 'pepper-2' });

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a session minted before the account had a pepper once one is set', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1', null) });
    mockFindUserById.mockResolvedValue({ ...shellUser('user-1'), web_session_pepper: 'pepper-1' });

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a session token minted before sessions were bound to the pepper', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await createSignedToken({
        purpose: 'app-shell-session',
        userId: 'user-1',
      }),
    });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));

    await expect(requireAppShellUser()).resolves.toBeNull();
    expect(mockFindUserById).not.toHaveBeenCalled();
  });
});

describe('UTS-bound shell sessions', () => {
  const UTS_SESSION_ID = '1be016e1-bc7b-46a9-b54c-4ca712177c4a';

  function liveUtsSession(sessionId = UTS_SESSION_ID, subject = 'user-1') {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'kilo-web-session=handle.binding' }));
    browserSessionSetup.mockReturnValue({
      cookies: { session: 'kilo-web-session' },
      client: {
        readSession: jest.fn(async () => ({
          kind: 'ok',
          value: { session_id: sessionId, subject },
        })),
      },
    });
    cookieValues.mockReturnValue(['handle.binding']);
    decodeBrowserSessionCookie.mockReturnValue({ handle: 'handle', binding: 'binding' });
  }

  test('accepts a shell session while the request carries the same live UTS session', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', 'pepper-1', UTS_SESSION_ID),
    });
    mockFindUserById.mockResolvedValue({ ...shellUser('user-1'), web_session_pepper: 'pepper-1' });
    liveUtsSession();

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
    expect(browserSessionSetup).toHaveBeenCalled();
  });

  test('refuses a shell session whose UTS session no longer answers', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));
    liveUtsSession();
    browserSessionSetup.mockReturnValue({
      cookies: { session: 'kilo-web-session' },
      client: { readSession: jest.fn(async () => ({ kind: 'invalid_session' })) },
    });

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a shell session whose request carries a different UTS session', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));
    liveUtsSession('4b0a1a0e-2a3f-4f2c-9f0a-1c2d3e4f5a6b');

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a UTS-bound shell session when the request carries no UTS cookie', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));
    liveUtsSession();
    cookieValues.mockReturnValue([]);

    await expect(requireAppShellUser()).resolves.toBeNull();
    expect(browserSessionSetup).toHaveBeenCalled();
  });

  test('does not read UTS for a shell session minted before the claim existed', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
    expect(browserSessionSetup).not.toHaveBeenCalled();
  });

  test('refuses when the caller reports a different current UTS session', async () => {
    mockFindUserById.mockResolvedValue(shellUser('user-1'));

    await expect(
      loadAppShellUser(bindAppShellSession('user-1', null, UTS_SESSION_ID), {
        currentUtsSessionId: '4b0a1a0e-2a3f-4f2c-9f0a-1c2d3e4f5a6b',
      })
    ).resolves.toEqual({ status: 'revoked' });
  });
});
