import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as NextHeaders from 'next/headers';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as DomainGates from '@kilocode/web-shared/lib/user/domain-gates';
import type * as SessionModule from './session';
import type * as SignedToken from '@/lib/signed-token';
import type * as AppShellFlow from '@/lib/integrations/oauth/app-shell-flow';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('next/headers', () => ({ cookies: jest.fn(), headers: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  readScopedUtsBrowserSession: jest.fn(),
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
const { readScopedUtsBrowserSession } = jest.requireMock<typeof UserServer>(
  '@kilocode/web-shared/lib/user/server'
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
const { createAppShellFlowToken, verifyAppShellFlowToken } = jest.requireActual<
  typeof AppShellFlow
>('@/lib/integrations/oauth/app-shell-flow');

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

  test('keeps the unbound shell and OAuth payloads in the pre-UTS wire format', async () => {
    const session = bindAppShellSession('user-1', 'pepper-at-mint');
    const legacy = { userId: session.userId, webSessionBinding: session.webSessionBinding };
    const state = 'synthetic-oauth-state';
    const sessionPayload = { purpose: 'app-shell-session', ...legacy };
    const flowPayload = {
      purpose: 'app-shell-flow',
      ...legacy,
      stateHash: createHash('sha256').update(state).digest('hex'),
    };
    const payloadWithoutFreshness = (token: string) => {
      const {
        iat: _iat,
        nonce: _nonce,
        ...payload
      } = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
      return JSON.stringify(payload);
    };
    expect(payloadWithoutFreshness(await createAppShellSessionToken(session))).toBe(
      JSON.stringify(sessionPayload)
    );
    expect(payloadWithoutFreshness(await createAppShellFlowToken({ session, state }))).toBe(
      JSON.stringify(flowPayload)
    );
    await expect(
      verifyAppShellSessionToken(await createSignedToken(sessionPayload))
    ).resolves.toEqual(session);
    const callback = new NextRequest('http://localhost:3000/api/integrations/github/callback', {
      headers: { cookie: `kilo_app_shell_flow=${await createSignedToken(flowPayload)}` },
    });
    await expect(verifyAppShellFlowToken(callback, state)).resolves.toEqual(session);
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

  function liveUtsSession(sessionId = UTS_SESSION_ID, user = shellUser('user-1')) {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'kilo-web-authority-generation=credential' })
    );
    jest.mocked(readScopedUtsBrowserSession).mockResolvedValue({
      status: 'active',
      sessionId,
      userId: user.id,
      user,
    });
  }

  test('accepts a shell session while the request carries the same live UTS session', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', 'pepper-1', UTS_SESSION_ID),
    });
    liveUtsSession(UTS_SESSION_ID, { ...shellUser('user-1'), web_session_pepper: 'pepper-1' });

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
  });

  test('refuses a shell session whose UTS session no longer answers', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    mockHeaders.mockResolvedValue(new Headers());
    jest.mocked(readScopedUtsBrowserSession).mockResolvedValue(null);

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a shell session whose request carries a different UTS session', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    liveUtsSession('4b0a1a0e-2a3f-4f2c-9f0a-1c2d3e4f5a6b');

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('refuses a UTS-bound shell session when the request carries no UTS cookie', async () => {
    requestWithCookies({
      [APP_SHELL_SESSION_COOKIE]: await shellTokenWithUts('user-1', null, UTS_SESSION_ID),
    });
    mockHeaders.mockResolvedValue(new Headers());
    jest.mocked(readScopedUtsBrowserSession).mockResolvedValue(null);

    await expect(requireAppShellUser()).resolves.toBeNull();
  });

  test('opens a legacy shell session without any browser credential', async () => {
    requestWithCookies({ [APP_SHELL_SESSION_COOKIE]: await shellToken('user-1') });
    mockFindUserById.mockResolvedValue(shellUser('user-1'));

    await expect(requireAppShellUser()).resolves.toMatchObject({ id: 'user-1' });
  });

  test('carries verified UTS browser SSO provenance on the active lookup', async () => {
    const user = shellUser('user-1');
    const session = bindAppShellSession('user-1', user.web_session_pepper, UTS_SESSION_ID);

    await expect(
      loadAppShellUser(session, {
        browser: {
          status: 'active',
          sessionId: UTS_SESSION_ID,
          userId: 'user-1',
          user,
          ssoSourceOrganizationId: 'org_kilo',
          browserSessionSsoOrganization: 'org_workos',
        },
      })
    ).resolves.toEqual({
      status: 'active',
      user,
      browserSso: {
        ssoOrganizationId: 'org_kilo',
        workosOrganizationId: 'org_workos',
      },
    });
  });

  test('presents an empty browserSso for a UTS-backed session without SSO provenance', async () => {
    const user = shellUser('user-1');
    const session = bindAppShellSession('user-1', user.web_session_pepper, UTS_SESSION_ID);

    await expect(
      loadAppShellUser(session, {
        browser: {
          status: 'active',
          sessionId: UTS_SESSION_ID,
          userId: 'user-1',
          user,
        },
      })
    ).resolves.toEqual({ status: 'active', user, browserSso: {} });
  });

  test('omits browserSso for a legacy pepper-only shell session', async () => {
    const user = shellUser('user-1');
    mockFindUserById.mockResolvedValue(user);

    await expect(loadAppShellUser(bindAppShellSession('user-1', null))).resolves.toEqual({
      status: 'active',
      user,
    });
  });

  test('refuses when the request resolved to a different current UTS session', async () => {
    await expect(
      loadAppShellUser(bindAppShellSession('user-1', null, UTS_SESSION_ID), {
        browser: {
          status: 'active',
          sessionId: 'different-session',
          userId: 'user-1',
          user: shellUser('user-1'),
        },
      })
    ).resolves.toEqual({ status: 'revoked' });
  });
});
