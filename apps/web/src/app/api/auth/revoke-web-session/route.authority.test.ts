import { NextResponse } from 'next/server';
import { POST } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  endInitialBrowserSession,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  endUtsBrowserSessionsFor,
  endUtsBrowserSessionsOf,
} from '@/lib/auth/uts-sign-out-everywhere';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/web-session-revocation'),
  revokeWebSessions: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setup = jest.fn();
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  endInitialBrowserSession: jest.fn(),
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/uts-sign-out-everywhere', () => ({
  ...jest.requireActual('@/lib/auth/uts-sign-out-everywhere'),
  endUtsBrowserSessionsFor: jest.fn(),
  endUtsBrowserSessionsOf: jest.fn(),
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

const savedCopy = process.env.UTS_WEB_ACCOUNT_COPY;

beforeEach(() => {
  jest.resetAllMocks();
  // The copy-enabled deployment every UTS confirmation path requires.
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  // No UTS app origin by default: the legacy flow is the one under test.
  jest.mocked(browserSessionSetup).mockReturnValue(null);
  jest
    .mocked(endUtsBrowserSessionsFor)
    .mockImplementation(async (environment, userId, endedSession) =>
      endUtsBrowserSessionsOf(environment ?? 'development', userId, endedSession)
    );
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValue(true);
  jest.mocked(revokeWebSessions).mockResolvedValue({ user, rotationId: 'synthetic-rotation' });
});

afterEach(() => {
  if (savedCopy === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
  else process.env.UTS_WEB_ACCOUNT_COPY = savedCopy;
});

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
    expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
      'development',
      user.id,
      expect.any(String)
    );
    expect(revokeWebSessions).toHaveBeenCalledWith(user.id);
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
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith('development', user.id, expect.any(String));
  expect(revokeWebSessions).toHaveBeenCalledWith(user.id);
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
  const changed = await revoke(
    'next-auth.session-token=fixture',
    {},
    {
      expectedUserId: 'synthetic-other-account',
    }
  );
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: 'session_changed' });
  expect(revokeWebSessions).not.toHaveBeenCalled();
  // A refusal touches neither session nor cookie: the newer account stays signed in.
  expect(changed.headers.getSetCookie()).toEqual([]);
  expect(changed.headers.get('x-kilo-session-cleared')).toBeNull();
});

test('a revocation bound to the current account revokes it', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null });
  const revoked = await revoke(
    'next-auth.session-token=fixture',
    {},
    {
      expectedUserId: user.id,
    }
  );
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ success: true, revoked: true });
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith('development', user.id, expect.any(String));
  expect(revokeWebSessions).toHaveBeenCalledWith(user.id);
  // The confirmed answer clears this request's NextAuth cookie, so the caller needs no second,
  // unbound NextAuth sign-out request to discard its proof.
  expect(revoked.headers.get('x-kilo-session-cleared')).toBe('1');
  expect(revoked.headers.getSetCookie()).toEqual([
    'next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
  ]);
});

test('distinct browser sessions end UTS under distinct operation keys', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user,
    authFailedResponse: null,
    webSessionId: 'synthetic-session-a',
    webSessionPepper: 'synthetic-pepper-a',
  } as never);
  expect((await revoke('next-auth.session-token=fixture')).status).toBe(200);

  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user,
    authFailedResponse: null,
    webSessionId: 'synthetic-session-b',
    webSessionPepper: 'synthetic-pepper-b',
  } as never);
  expect((await revoke('next-auth.session-token=fixture')).status).toBe(200);

  // The operation id is keyed by this session, so a later sign-out never reuses a batch UTS
  // already ended for an earlier one.
  expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls.map(call => call[2])).toEqual([
    'synthetic-session-a',
    'synthetic-session-b',
  ]);
});

test('a whitespace-only body is malformed, not absent', async () => {
  const response = await POST(
    new Request(`${APP}/api/auth/revoke-web-session`, {
      method: 'POST',
      headers: {
        cookie: 'next-auth.session-token=fixture',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: '   ',
    })
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_request' });
  expect(getUserFromAuth).not.toHaveBeenCalled();
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a revocation with no live session says so instead of reporting a revoked one', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false, error: 'unauthorized' },
      { status: 401 }
    ),
  });
  const empty = await revoke('next-auth.session-token=fixture');
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ success: true, revoked: false });
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a malformed non-empty body is refused before any session is read', async () => {
  const response = await POST(
    new Request(`${APP}/api/auth/revoke-web-session`, {
      method: 'POST',
      headers: {
        cookie: 'next-auth.session-token=fixture',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: '{"expectedUserId":',
    })
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_request' });
  expect(getUserFromAuth).not.toHaveBeenCalled();
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a revocation whose UTS end is still pending answers retryable without rotating pepper', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null });
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

  const pending = await revoke('next-auth.session-token=fixture', {}, { expectedUserId: user.id });
  expect(pending.status).toBe(503);
  expect(await pending.json()).toEqual({
    error: 'uts_revocation_unavailable',
    retryable: true,
  });
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith('development', user.id, expect.any(String));
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a legacy-authority-only deployment still requires the UTS end', async () => {
  const saved = {
    copy: process.env.UTS_WEB_ACCOUNT_COPY,
    sessions: process.env.UTS_BROWSER_SESSIONS,
    scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
    outbox: process.env.UTS_WEB_AUTHORITY_OUTBOX,
  };
  delete process.env.UTS_WEB_ACCOUNT_COPY;
  delete process.env.UTS_BROWSER_SESSIONS;
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
  try {
    jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null } as never);
    jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

    // The copy is off, but the authority deployment still holds the account's UTS sessions, so
    // its pepper rotation may not pass for a confirmed revocation.
    const pending = await revoke(
      'next-auth.session-token=fixture',
      {},
      { expectedUserId: user.id }
    );
    expect(pending.status).toBe(503);
    expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
      'development',
      user.id,
      expect.any(String)
    );
    expect(revokeWebSessions).not.toHaveBeenCalled();
  } finally {
    if (saved.copy === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
    else process.env.UTS_WEB_ACCOUNT_COPY = saved.copy;
    if (saved.sessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = saved.sessions;
    if (saved.scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    else process.env.UTS_WEB_AUTHORITY_SCRUB = saved.scrub;
    if (saved.outbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    else process.env.UTS_WEB_AUTHORITY_OUTBOX = saved.outbox;
  }
});

test('a retry after a pending UTS end refuses an account the cookie now belongs to', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user, authFailedResponse: null });
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);
  const pending = await revoke('next-auth.session-token=fixture', {}, { expectedUserId: user.id });
  expect(pending.status).toBe(503);
  expect(revokeWebSessions).not.toHaveBeenCalled();

  // Another tab signed in as someone else before the retry: the newer account stays untouched.
  const other = defineTestUser({ id: 'synthetic-other-account' });
  jest.mocked(getUserFromAuth).mockResolvedValue({ user: other, authFailedResponse: null });
  const switched = await revoke('next-auth.session-token=fixture', {}, { expectedUserId: user.id });
  expect(switched.status).toBe(409);
  expect(await switched.json()).toEqual({ error: 'session_changed' });
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

describe('initial browser binding', () => {
  const BINDING = '__Host-kilo-web-binding-fixture=fixture';
  const savedSessions = process.env.UTS_BROWSER_SESSIONS;

  // The initial-binding branch exists only where this deployment does not serve UTS sign-in.
  beforeEach(() => {
    delete process.env.UTS_BROWSER_SESSIONS;
  });
  afterEach(() => {
    if (savedSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = savedSessions;
  });

  function initialBinding() {
    jest.mocked(browserSessionSetup).mockReturnValue({
      appOrigin: APP,
      cookies: { session: 'next-auth.session-token' },
    } as never);
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'initial',
      authority: { binding_hash: 'synthetic-binding', generation: 'synthetic-generation' },
    } as never);
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user,
      authFailedResponse: null,
      browserSessionFamily: 'nextauth',
      webSessionPepper: 'synthetic-pepper',
    } as never);
  }

  test('a binding for another account is refused without ending it', async () => {
    initialBinding();

    const changed = await revoke(BINDING, {}, { expectedUserId: 'synthetic-other-account' });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ error: 'session_changed' });
    expect(endInitialBrowserSession).not.toHaveBeenCalled();
    expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
  });

  test('a confirmed binding reports the revocation it completed', async () => {
    initialBinding();
    jest.mocked(endInitialBrowserSession).mockResolvedValue(true);

    const revoked = await revoke(BINDING, {}, { expectedUserId: user.id });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ success: true, revoked: true });
    expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
      'development',
      user.id,
      'pepper:synthetic-pepper'
    );
    expect(endInitialBrowserSession).toHaveBeenCalledWith(
      BINDING,
      false,
      { binding_hash: 'synthetic-binding', generation: 'synthetic-generation' },
      user.id,
      'synthetic-pepper',
      true
    );
  });

  test('a binding whose UTS end is still pending answers retryable without ending it', async () => {
    initialBinding();
    jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

    const pending = await revoke(BINDING, {}, { expectedUserId: user.id });
    expect(pending.status).toBe(503);
    expect(await pending.json()).toEqual({
      error: 'uts_revocation_unavailable',
      retryable: true,
    });
    expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
      'development',
      user.id,
      expect.any(String)
    );
    expect(endInitialBrowserSession).not.toHaveBeenCalled();
  });

  test('a registered rollback deployment with both flags off still requires the UTS end', async () => {
    const saved = {
      copy: process.env.UTS_WEB_ACCOUNT_COPY,
      scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
      outbox: process.env.UTS_WEB_AUTHORITY_OUTBOX,
      vercel: process.env.VERCEL,
      environment: process.env.VERCEL_ENV,
      target: process.env.VERCEL_TARGET_ENV,
    };
    // A rollback: no account copy, no legacy authority. The deployment is still registered, so
    // the account's UTS sessions can be live there even though this app serves no UTS copy.
    delete process.env.UTS_WEB_ACCOUNT_COPY;
    delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    try {
      initialBinding();
      jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

      const pending = await revoke(BINDING, {}, { expectedUserId: user.id });
      expect(pending.status).toBe(503);
      expect(await pending.json()).toEqual({
        error: 'uts_revocation_unavailable',
        retryable: true,
      });
      // The pepper did not rotate and the binding was not ended: the retry can still confirm.
      expect(endInitialBrowserSession).not.toHaveBeenCalled();
      expect(revokeWebSessions).not.toHaveBeenCalled();

      jest.mocked(endInitialBrowserSession).mockResolvedValue(true);
      const confirmed = await revoke(BINDING, {}, { expectedUserId: user.id });
      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toEqual({ success: true, revoked: true });
      expect(endUtsBrowserSessionsOf).toHaveBeenLastCalledWith(
        'development',
        user.id,
        'pepper:synthetic-pepper'
      );
    } finally {
      if (saved.copy === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
      else process.env.UTS_WEB_ACCOUNT_COPY = saved.copy;
      if (saved.scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
      else process.env.UTS_WEB_AUTHORITY_SCRUB = saved.scrub;
      if (saved.outbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
      else process.env.UTS_WEB_AUTHORITY_OUTBOX = saved.outbox;
      if (saved.vercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = saved.vercel;
      if (saved.environment === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = saved.environment;
      if (saved.target === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = saved.target;
    }
  });
});
