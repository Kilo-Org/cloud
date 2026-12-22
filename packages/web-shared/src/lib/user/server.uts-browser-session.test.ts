const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

const mockGetServerSession = jest.fn();

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  redirect: (url: string) => mockRedirect(url),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  return { ...actual, readDb: new Proxy(actual.readDb, {}) };
});
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<typeof UserLookup>(
    '@kilocode/web-shared/lib/user/find-user-by-id'
  );
  return { findUserById: jest.fn(actual.findUserById) };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/user-sso-authority', () => {
  const actual = jest.requireActual<typeof UserSsoAuthority>(
    '@kilocode/web-shared/lib/uts-bff/user-sso-authority'
  );
  return { ...actual, findUserWithSsoAuthority: jest.fn(actual.findUserWithSsoAuthority) };
});

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import type { Session } from 'next-auth';
import {
  kilocode_users,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import * as UserLookup from '@kilocode/web-shared/lib/user/find-user-by-id';
import * as UserSsoAuthority from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeSignIn,
  type FakeUts,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { admitStaff } from '@kilocode/web-shared/lib/admin/admin-guard';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  SessionCheckUnavailableError,
  sessionCheckResponseHeaders,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserSessionSetup,
  completeBrowserSignIn,
  endBrowserSession,
  resetBrowserSessionReadCacheForTest,
  startBrowserSignIn,
  type BrowserCallbackOutcome,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  adminProcedure,
  baseProcedure,
  contextAuthRefusal,
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
  requireStaffAuthority,
} from '@kilocode/web-shared/lib/trpc/init';
import { SESSION_CHECK_UNAVAILABLE_DIGEST } from '@kilocode/web-shared/lib/uts-bff/session-check';
import {
  getBrowserSessionState,
  getUserFromAuth,
  getUserFromAuthOrRedirect,
  getUserFromSessionForCredentialIssuance,
  getUserFromSessionForStepUp,
  requireStaffAuthorityForRequest,
  resetFreshStaffSessionReadsForTest,
} from './server';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const REDIRECT_URI = 'http://localhost:3000/api/auth/uts/callback';
const SWITCH_VARIABLES = ['UTS_KILO_WEB_CLIENT_KEY'] as const;
const READ_PATH = '/account/browser-sessions/read';
const DAY_SECONDS = 24 * 60 * 60;
const DEPLOYMENT_ENV_VARIABLES = ['VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
type DeploymentEnvironment = Record<(typeof DEPLOYMENT_ENV_VARIABLES)[number], string | undefined>;

function captureDeploymentEnvironment(): DeploymentEnvironment {
  return {
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
  };
}

function restoreDeploymentEnvironment(saved: DeploymentEnvironment): void {
  if (saved.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (saved.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = saved.VERCEL_ENV;
  if (saved.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = saved.VERCEL_TARGET_ENV;
}

const initialDeploymentEnvironment = captureDeploymentEnvironment();

let uts: FakeUts;
let fetchSpy: jest.SpyInstance;

beforeEach(async () => {
  resetBrowserSessionReadCacheForTest();
  mockHeaders.mockReset();
  mockGetServerSession.mockReset();
  mockRedirect.mockClear();
  const key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const name of SWITCH_VARIABLES) delete process.env[name];
  restoreDeploymentEnvironment(initialDeploymentEnvironment);
});

/** A real callback through the fake UTS and the app's own admission. */
async function callbackThroughUts(
  subject: string,
  signIn?: FakeSignIn
): Promise<BrowserCallbackOutcome> {
  const setup = browserSessionSetup();
  if (setup === null) throw new Error('expected a development setup');
  const { location, setCookie } = startBrowserSignIn(setup, '/');
  const transaction = setCookie.split(';')[0];
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const code = uts.issueCode(
    subject,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url'),
    signIn
  );
  return await completeBrowserSignIn(
    setup,
    new Request(
      `${REDIRECT_URI}?${new URLSearchParams({
        code,
        state: new URL(location).searchParams.get('state') ?? '',
        iss: uts.issuer,
      })}`,
      { headers: { cookie: transaction } }
    )
  );
}

/** The session cookie of an accepted sign-in. */
async function signInThroughUts(user: User, signIn?: FakeSignIn): Promise<string> {
  const outcome = await callbackThroughUts(user.id, signIn);
  if (outcome.kind !== 'signed_in') throw new Error(`expected signed_in, got ${outcome.kind}`);
  const setup = browserSessionSetup();
  if (setup === null) throw new Error('expected a development setup');
  return `${setup.cookies.session}=${outcome.credential}`;
}

function requestWith(cookie: string) {
  mockHeaders.mockResolvedValue(new Headers({ cookie, 'sec-fetch-site': 'same-origin' }));
}

type SessionCallback = (params: { session: object; token: object }) => Promise<Session>;

/**
 * A NextAuth session cookie of `user`, read as installed next-auth 4.24.15 reads it for
 * `getServerSession`: `core/routes/session.js` gives the session callback the token it decrypted
 * and verified with a rolling `expires`, then `next/index.js` deletes `expires` and sends no
 * cookie. The session read passes the captured request snapshot with the three-argument overload
 * when it has one.
 */
function legacySession(user: User, token: { exp?: number; isAdmin?: boolean } = {}) {
  const now = Math.floor(Date.now() / 1000);
  mockGetServerSession.mockImplementation(async (...args: unknown[]) => {
    const options = (args.length === 3 ? args[2] : args[0]) as {
      callbacks: { session: SessionCallback };
    };
    const verified = {
      name: user.google_user_name,
      email: user.google_user_email,
      picture: user.google_user_image_url,
      sub: user.id,
      kiloUserId: user.id,
      webSessionPepper: user.web_session_pepper,
      webSessionId: 'legacy-session',
      authenticatedAt: 1,
      iat: now - DAY_SECONDS,
      exp: now + 29 * DAY_SECONDS,
      ...token,
    };
    const session = await options.callbacks.session({
      session: {
        user: { name: verified.name, email: verified.email, image: verified.picture },
        expires: new Date((now + 30 * DAY_SECONDS) * 1000).toISOString(),
      },
      token: verified,
    });
    Reflect.deleteProperty(session, 'expires');
    return session;
  });
}

describe('the retired NextAuth cookie', () => {
  test('never authenticates a browser and is never read', async () => {
    const user = await insertTestUser();
    requestWith('next-auth.session-token=x');
    legacySession(user);
    fetchSpy.mockClear();

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(mockGetServerSession).not.toHaveBeenCalled();
    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('where the deployment serves no UTS browser sessions, a NextAuth session signs the browser in exactly as before', async () => {
    const bffUser = await insertTestUser();
    const legacyUser = await insertTestUser();
    const cookie = await signInThroughUts(bffUser);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    fetchSpy.mockClear();
    requestWith(`${cookie}; next-auth.session-token=x`);
    legacySession(legacyUser);

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user?.id).toBe(legacyUser.id);
    expect(await getBrowserSessionState()).toMatchObject({
      status: 'signed_in',
      family: 'nextauth',
      isNewUser: false,
    });
    expect(await getUserFromAuthOrRedirect()).toMatchObject({ id: legacyUser.id });
    expect(mockRedirect).not.toHaveBeenCalled();
    // The UTS cookie is not read where the deployment serves no UTS browser sessions.
    expect(fetchSpy).not.toHaveBeenCalled();

    // A rotated pepper still ends that NextAuth session.
    await revokeWebSessions(legacyUser.id);
    expect((await getUserFromAuth({ adminOnly: false })).authFailedResponse?.status).toBe(401);
    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out' });
  });
});

describe('one session family per browser', () => {
  test('a live UTS session signs the request in as its own family, without reading NextAuth', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user?.id).toBe(user.id);
    expect(result.credential).toBe('uts_session');
    expect(result.browserSessionFamily).toBe('uts');
    expect(result.scopedUtsBrowserSession).toBeUndefined();
    expect(result.webSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.utsBrowserRefusal).toBeUndefined();
    expect(result.userBearerFamily).toBeUndefined();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('only a successful scoped authority supplies scoped session provenance to tRPC', async () => {
    const user = await insertTestUser();
    const fixedCookie = await signInThroughUts(user);
    const credential = fixedCookie.slice(fixedCookie.indexOf('=') + 1);
    const bindingCookie = (await createBrowserBinding(false)).split(';')[0];
    const initial = await readBrowserAuthority(bindingCookie, false);
    if (initial.kind !== 'initial') throw new Error('Expected an initial browser authority');
    const operation = randomUUID();
    expect(
      await reserveBrowserAuthority(
        initial.authority.binding_hash,
        initial.authority.generation,
        operation,
        'issue'
      )
    ).toBe(true);
    const published = await publishBrowserAuthority(
      initial.authority,
      operation,
      {
        generation: randomUUID(),
        family: 'uts',
        userId: user.id,
        credential,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      false,
      bindingCookie
    );
    if (published === null) throw new Error('Expected published browser authority');
    const scopedCookie = published.map(value => value.split(';')[0]).join('; ');
    requestWith(scopedCookie);
    const scoped = await createTRPCContext({
      req: new Request('http://localhost:3000/api/trpc/session', {
        headers: { cookie: scopedCookie },
      }),
    });
    expect(scoped.user.id).toBe(user.id);
    expect(scoped.browserSessionFamily).toBe('uts');
    expect(scoped.scopedUtsBrowserSession).toBe(true);

    requestWith(fixedCookie);
    const fixed = await createTRPCContext({
      req: new Request('http://localhost:3000/api/trpc/session', {
        headers: { cookie: fixedCookie },
      }),
    });
    expect(fixed.user.id).toBe(user.id);
    expect(fixed.browserSessionFamily).toBe('uts');
    expect(fixed.scopedUtsBrowserSession).toBeUndefined();
  });

  test('the browser state exposes expiry and family without account or session identifiers', async () => {
    const user = await insertTestUser();
    const legacyUser = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(`${cookie}; next-auth.session-token=x`);
    legacySession(legacyUser);

    const state = await getBrowserSessionState();
    expect(state).toEqual({
      status: 'signed_in',
      family: 'uts',
      expires: expect.any(String),
      isNewUser: false,
    });
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain(user.id);
    expect(serialized).not.toContain(user.google_user_email);
    expect(serialized).not.toContain(cookie.split('=')[1].split('.')[0]);
    for (const session of uts.sessions.values()) {
      expect(serialized).not.toContain(session.session_id);
    }
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test.each([
    ['ended at UTS', 'ended', 'pending'],
    ['malformed', 'malformed', 'none'],
    ['duplicated', 'duplicate', 'pending'],
  ])('a UTS cookie %s is 401 and never falls back to NextAuth', async (_, kind, retirement) => {
    const bffUser = await insertTestUser();
    const legacyUser = await insertTestUser();
    const cookie = await signInThroughUts(bffUser);
    if (kind === 'ended') for (const session of uts.sessions.values()) session.ended = true;
    const header =
      kind === 'malformed'
        ? 'kilo-web-session=garbage'
        : kind === 'duplicate'
          ? `${cookie}; ${cookie}`
          : cookie;
    requestWith(`${header}; next-auth.session-token=x`);
    legacySession(legacyUser);

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.credentialsRejected).toBe(true);
    expect(result.utsBrowserRefusal).toBe(true);
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(mockGetServerSession).not.toHaveBeenCalled();
    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out', retirement });
  });

  test('a web-session pepper rotation ends the UTS session here; NextAuth does not answer', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    await revokeWebSessions(user.id);
    requestWith(cookie);
    legacySession(user);

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(result.utsBrowserRefusal).toBe(true);
    expect(mockGetServerSession).not.toHaveBeenCalled();
    // UTS still holds the session: its cookie must be ended there before it is cleared.
    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out', retirement: 'pending' });
    expect([...uts.sessions.values()].some(session => session.ended)).toBe(false);
  });

  test('an end UTS committed but answered 503 leaves the handle pending; NextAuth never answers', async () => {
    const user = await insertTestUser();
    const legacyUser = await insertTestUser();
    const cookie = `${await signInThroughUts(user)}; next-auth.session-token=x`;
    requestWith(cookie);
    legacySession(legacyUser);
    const setup = browserSessionSetup();
    if (setup === null) throw new Error('expected a development setup');
    const END_PATH = '/account/browser-sessions/end';

    // UTS commits the end, then cannot publish its feed entry and answers 503.
    for (const session of uts.sessions.values()) session.ended = true;
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(await endBrowserSession(setup, cookie)).toMatchObject({ kind: 'retry' });

    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out', retirement: 'pending' });
    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
    expect(mockGetServerSession).not.toHaveBeenCalled();

    // Only a repeated end that reaches UTS and is confirmed expires both families.
    expect(await endBrowserSession(setup, cookie)).toMatchObject({
      kind: 'ended',
      setCookies: [
        expect.stringMatching(/^kilo-web-session=;/),
        expect.stringMatching(/^next-auth\.session-token=;/),
      ],
    });
    expect(uts.calls.filter(call => call.path === END_PATH).map(call => call.status)).toEqual([
      503, 200,
    ]);
  });

  test('an account UTS created on its own has no app row and does not sign in', async () => {
    expect(await callbackThroughUts('uts_abcdefghijklmnopqrstuvwxyz')).toMatchObject({
      kind: 'failed',
      reason: 'account_refused',
      code: 'no_account',
    });
  });
});

describe('outage', () => {
  test.each([undefined, 'theme=dark', 'next-auth.session-token='])(
    'does not read the signer or turn sign-out into an outage without a credential (%s)',
    async cookie => {
      mockHeaders.mockResolvedValue(new Headers(cookie === undefined ? {} : { cookie }));
      const priorRead = globalThis.__kilocodeServerSecretRead;
      const read = jest
        .fn<Promise<string>, [string, string]>()
        .mockRejectedValue(new Error('denied'));
      installServerSecretRead(Object.assign(read, { fromSts: () => true }));
      try {
        const result = await getUserFromAuth({ adminOnly: false });
        expect(result.authFailedResponse?.status).toBe(401);
        expect(result.sessionCheckUnavailable).toBeUndefined();
        await expect(getBrowserSessionState()).resolves.toEqual({ status: 'signed_out' });
        expect(mockGetServerSession).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = priorRead;
      }
    }
  );

  test('a bare chunked NextAuth credential loads no signer and signs nobody in', async () => {
    const user = await insertTestUser();
    requestWith(
      '__Secure-next-auth.session-token.0=first; __Secure-next-auth.session-token.1=last'
    );
    legacySession(user);
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn<Promise<string>, [string, string]>(async (name, env) => env);
    installServerSecretRead(read);
    try {
      expect((await getUserFromAuth({ adminOnly: false })).user).toBeNull();
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(read.mock.calls.filter(([name]) => name === 'NEXTAUTH_SECRET')).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('the retired cookie never reaches the signer', async () => {
    requestWith('next-auth.session-token=legacy-cookie');
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn<Promise<string>, [string, string]>(async (name, env) => {
      if (name === 'NEXTAUTH_SECRET') throw new Error('synthetic signer supplier failure');
      return env;
    });
    installServerSecretRead(read);
    try {
      const result = await getUserFromAuth({ adminOnly: false });
      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(401);
      expect(result.sessionCheckUnavailable).toBeUndefined();
      expect(result.credentialsRejected).toBe(false);
      expect(read).not.toHaveBeenCalled();
      expect(mockGetServerSession).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a UTS outage is 503 with Retry-After, even with a NextAuth session present', async () => {
    const user = await insertTestUser();
    const legacyUser = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);
    legacySession(legacyUser);
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });

    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(503);
    expect(result.authFailedResponse?.headers.get('Retry-After')).toBe('7');
    expect(result.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 7 });
    expect(result.credentialsRejected).toBe(false);
    expect(result.utsBrowserRefusal).toBe(true);
    expect(result.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(mockGetServerSession).not.toHaveBeenCalled();

    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(await getBrowserSessionState()).toEqual({ status: 'unavailable', retryAfterSeconds: 7 });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('a held idle touch denies the current request retryably and evicts the cached session', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);
    // The first request caches the session; no touch is due yet.
    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);
    // Eleven minutes later the idle clock is due to move, so the next request reads the aged
    // session and touches it.
    uts.ageIdle(11 * 60);
    resetBrowserSessionReadCacheForTest();
    uts.failNext(
      '/account/browser-sessions/token',
      503,
      { error: 'account_held' },
      { 'Retry-After': '3' }
    );

    const held = await getUserFromAuth({ adminOnly: false });
    // The hold masks the account: this request is refused retryably, never answered as the user.
    expect(held.user).toBeNull();
    expect(held.authFailedResponse?.status).toBe(503);
    expect(held.authFailedResponse?.headers.get('Retry-After')).toBe('3');
    expect(held.authFailedResponse?.headers.get('set-cookie')).toBeNull();
    expect(held.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    expect(held.sessionCheckUnavailable).toEqual({ retryAfterSeconds: 3 });
    expect(held.credentialsRejected).toBe(false);
    expect(held.utsBrowserRefusal).toBe(true);
    expect(mockGetServerSession).not.toHaveBeenCalled();

    // The touch's hold dropped the cached positive read: once UTS sees the session ended, the
    // same still-sent cookie is refused instead of reusing the cached user.
    for (const session of uts.sessions.values()) session.ended = true;
    const after = await getUserFromAuth({ adminOnly: false });
    expect(after.user).toBeNull();
    expect(after.authFailedResponse?.status).toBe(401);
    expect(after.credentialsRejected).toBe(true);
    expect(await getBrowserSessionState()).toEqual({ status: 'signed_out', retirement: 'pending' });
  });

  test('a page never redirects to sign-in during an outage', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });

    const page = getUserFromAuthOrRedirect();
    await expect(page).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    await expect(page).rejects.toMatchObject({ digest: SESSION_CHECK_UNAVAILABLE_DIGEST });
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  test('tRPC answers SERVICE_UNAVAILABLE with Retry-After, never the sign-out error', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });

    const auth = await getUserFromAuth({ adminOnly: false });
    const refusal = contextAuthRefusal(auth, null);
    expect(refusal).toBeInstanceOf(TRPCError);
    expect(refusal?.code).toBe('SERVICE_UNAVAILABLE');
    expect(refusal?.cause).toBeInstanceOf(SessionCheckUnavailableError);
    expect(sessionCheckResponseHeaders(refusal ? [refusal] : [])).toEqual({ 'Retry-After': '7' });
    expect(sessionCheckResponseHeaders([new TRPCError({ code: 'UNAUTHORIZED' })])).toEqual({});
  });
});

describe('staff authority', () => {
  function setStepUpEnabled(enabled: boolean): void {
    setAdminStepUpEnabledForTest(enabled);
  }

  afterEach(() => {
    setAdminStepUpEnabledForTest(undefined);
  });

  test('a staff sign-in through UTS passes the existing staff checks and never reads NextAuth', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    const [session] = uts.sessions.values();
    requestWith(cookie);

    const result = await getUserFromAuth({ adminOnly: true });
    expect(result.user?.id).toBe(admin.id);
    expect(result.credential).toBe('uts_session');
    expect(result.webSessionId).toBe(session?.session_id);
    expect(mockGetServerSession).not.toHaveBeenCalled();

    // The step-up mint binds its proof to the same UTS session.
    const stepUp = await getUserFromSessionForStepUp();
    expect(stepUp.user?.id).toBe(admin.id);
    expect(stepUp.credential).toBe('uts_session');
    expect(stepUp.webSessionId).toBe(session?.session_id);
  });

  test('a UTS session of an account that is not staff is refused as before', async () => {
    const user = await insertTestUser();
    requestWith(await signInThroughUts(user));

    const result = await getUserFromAuth({ adminOnly: true });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(403);
    expect(await result.authFailedResponse?.json()).toMatchObject({
      error: 'Access denied (nonadmin)',
    });
  });

  test('an admin request asks the issuer, so a session UTS just ended is refused inside the read cache window', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(admin.id);

    for (const session of uts.sessions.values()) session.ended = true;
    // An ordinary request may still reuse the shared read inside its window.
    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(admin.id);

    const result = await getUserFromAuth({ adminOnly: true });
    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  const staffRouter = createTRPCRouter({
    ping: adminProcedure.query(() => 'ok'),
    write: adminProcedure
      .meta({ adminAudit: { kind: 'exempt', reason: 'fresh read fixture' } })
      .mutation(() => 'ok'),
    stepUp: createTRPCRouter({ getStatus: adminProcedure.query(() => 'status') }),
    // An organization helper's staff branch: no `adminProcedure` admission upstream.
    organization: baseProcedure.query(async ({ ctx }) => {
      const admission = await requireStaffAuthority(ctx, {
        actionClass: 'support_read',
        target: { kind: 'organization', id: 'org-fixture' },
      });
      return admission.user.id;
    }),
  });
  /** One HTTP request's tRPC caller: every procedure it calls shares the request's headers. */
  const staffRequest = async (cookie: string) =>
    createCallerFactory(staffRouter)(
      await createTRPCContext({
        req: new Request('http://localhost:3000/api/trpc/ping,organization', {
          headers: { cookie, 'x-http-method': 'GET', 'sec-fetch-site': 'same-origin' },
        }),
      })
    );
  const issuerReads = () =>
    fetchSpy.mock.calls.filter(([input]: [RequestInfo | URL]) =>
      new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(READ_PATH)
    ).length;
  /** Ends every UTS session, then lets the read-only confirmation lapse as five seconds would. */
  const endSessions = () => {
    for (const session of uts.sessions.values()) session.ended = true;
    resetFreshStaffSessionReadsForTest();
  };

  beforeEach(() => resetFreshStaffSessionReadsForTest());

  test('adminProcedure asks the issuer, so a session UTS just ended is refused on tRPC', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const before = await staffRequest(cookie);
    await expect(before.ping()).resolves.toBe('ok');

    endSessions();

    // The next request still authenticates from the shared read; its staff admission does not.
    const after = await staffRequest(cookie);
    await expect(after.ping()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('an organization staff admission asks the issuer, so a session UTS just ended is refused', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    await expect((await staffRequest(cookie)).organization()).resolves.toBe(admin.id);

    endSessions();

    const after = await staffRequest(cookie);
    await expect(after.organization()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('a REST staff admission asks the issuer, so a session UTS just ended is refused', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(admin.id);

    endSessions();

    // The route's own read reuses the shared answer inside its window.
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) throw new Error('expected the shared read to admit the request');
    expect(auth.user.id).toBe(admin.id);
    const admitted = await requireStaffAuthorityForRequest(auth, {
      actionClass: 'support_read',
      target: { kind: 'organization', id: 'org-fixture' },
      requestHeaders: new Headers({ cookie, 'x-http-method': 'GET' }),
    });
    expect(admitted.user).toBeNull();
    expect(admitted.authFailedResponse?.status).toBe(401);
  });

  test('every staff admission of one tRPC request shares one fresh issuer read', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const caller = await staffRequest(cookie);
    fetchSpy.mockClear();

    await expect(caller.ping()).resolves.toBe('ok');
    await expect(caller.organization()).resolves.toBe(admin.id);

    expect(issuerReads()).toBe(1);
  });

  test('a read reuses a confirmation for five seconds, while a write always asks the issuer', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    await expect((await staffRequest(cookie)).ping()).resolves.toBe('ok');

    for (const session of uts.sessions.values()) session.ended = true;
    fetchSpy.mockClear();

    // A polling read inside the window reuses the confirmation without spending an issuer read.
    await expect((await staffRequest(cookie)).ping()).resolves.toBe('ok');
    expect(issuerReads()).toBe(0);
    // A write asks the issuer, finds the session ended and forgets the confirmation.
    await expect((await staffRequest(cookie)).write()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(staffRequest(cookie).then(c => c.ping())).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('a read-only confirmation does not survive a session-read epoch bump', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    await expect((await staffRequest(cookie)).ping()).resolves.toBe('ok');

    fetchSpy.mockClear();
    // A local sign-out or hold bumps the epoch: the five-second confirmation
    // from before the bump must not answer this read, so the admission asks
    // the issuer again (and still admits the live session).
    bumpBrowserSessionReadEpoch();

    await expect((await staffRequest(cookie)).ping()).resolves.toBe('ok');
    expect(issuerReads()).toBeGreaterThan(0);
  });

  test('an epoch bump while the issuer check is in flight is not cached as a fresh confirmation', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const caller = await staffRequest(cookie);

    const readGate = Promise.withResolvers<void>();
    const readEntered = Promise.withResolvers<void>();
    fetchSpy.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith(READ_PATH)) {
        readEntered.resolve();
        await readGate.promise;
      }
      return uts.fetch(input, init);
    });

    const pending = caller.ping();
    // The issuer read is in flight and the epoch was already captured; a
    // revocation landing now must stop this confirmation from being cached.
    await readEntered.promise;
    bumpBrowserSessionReadEpoch();
    readGate.resolve();
    await expect(pending).resolves.toBe('ok');

    for (const session of uts.sessions.values()) session.ended = true;
    fetchSpy.mockClear();

    await expect((await staffRequest(cookie)).ping()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(issuerReads()).toBeGreaterThan(0);
  });

  test('stepUp.getStatus refuses an ended session but answers while the issuer is unreachable', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);

    const unreachable = await staffRequest(cookie);
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    await expect(unreachable.stepUp.getStatus()).resolves.toBe('status');

    const ended = await staffRequest(cookie);
    endSessions();
    await expect(ended.stepUp.getStatus()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('an issuer 503 does not poison later procedures in the same request', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const caller = await staffRequest(cookie);
    fetchSpy.mockClear();

    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    await expect(caller.ping()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(caller.ping()).resolves.toBe('ok');
    expect(issuerReads()).toBe(2);
  });

  test('a tRPC proof refresh reuses the successful fresh session from staff admission', async () => {
    setStepUpEnabled(true);

    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const caller = await staffRequest(cookie);
    const [session] = uts.sessions.values();
    if (session === undefined) throw new Error('expected a UTS session');
    session.amr = ['passkey'];
    session.auth_time = Math.floor(Date.now() / 1000);
    fetchSpy.mockClear();

    await expect(caller.ping()).resolves.toBe('ok');
    expect(issuerReads()).toBe(1);
  });

  test('a warm cached context recovers a UTS passkey step-up and still refuses an ended session for both staff paths', async () => {
    for (const path of ['adminProcedure', 'requireStaffAuthority'] as const) {
      setStepUpEnabled(true);
      const admin = await insertTestUser({ is_admin: true });
      const cookie = await signInThroughUts(admin);
      requestWith(cookie);
      // The context read predates the passkey step-up; its cached session has no
      // passkey timestamp, while the issuer now holds a fresh one.
      const caller = await staffRequest(cookie);
      for (const session of uts.sessions.values()) {
        if (session.subject !== admin.id) continue;
        session.amr = [...session.amr, 'passkey'];
        session.auth_time = Math.floor(Date.now() / 1000);
      }
      const response =
        path === 'adminProcedure' ? await caller.ping() : await caller.organization();
      expect(response).toBe(path === 'adminProcedure' ? 'ok' : admin.id);

      setStepUpEnabled(false);
      endSessions();
      const ended = await staffRequest(cookie);
      const call = path === 'adminProcedure' ? ended.ping() : ended.organization();
      await expect(call).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
  });

  test('a direct admin step-up refusal reads the issuer once', async () => {
    setStepUpEnabled(true);

    const admin = await insertTestUser({ is_admin: true });
    requestWith(await signInThroughUts(admin));
    fetchSpy.mockClear();

    const result = await getUserFromAuth({ adminOnly: true });
    expect(result.stepUp).toBeDefined();
    expect(issuerReads()).toBe(1);
  });

  test('a failed fresh read is not shared with the next procedure of the same request', async () => {
    setStepUpEnabled(false);
    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const caller = await staffRequest(cookie);

    jest.mocked(UserLookup.findUserById).mockRejectedValueOnce(new Error('primary read failed'));
    await expect(caller.ping()).rejects.toBeInstanceOf(TRPCError);
    await expect(caller.ping()).resolves.toBe('ok');
  });

  test('step-up accepts only a proof bound to this UTS session', async () => {
    setStepUpEnabled(true);

    const admin = await insertTestUser({ is_admin: true });
    const cookie = await signInThroughUts(admin);
    requestWith(cookie);
    const ctx = await createTRPCContext({
      req: new Request('http://localhost:3000/api/trpc/admin.x', { headers: { cookie } }),
    });
    expect(ctx.credential).toBe('uts_session');
    const [passkey] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: admin.id,
        credential_id: `uts-staff-${randomUUID()}`,
        public_key: 'unused-public-key',
      })
      .returning();
    const proveFor = async (sessionId: string) => {
      const verifiedAt = new Date();
      await db.insert(session_step_up_proofs).values({
        kilo_user_id: admin.id,
        session_id_hash: hashWebSessionId(sessionId),
        method: 'webauthn_uv',
        passkey_credential_id: passkey?.id,
        purpose: 'session',
        verified_at: verifiedAt.toISOString(),
        expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
      });
    };
    const admit = () =>
      admitStaff({
        user: ctx.user,
        credential: ctx.credential,
        webSessionId: ctx.webSessionId,
        webSessionPepper: ctx.webSessionPepper,
        headers: new Headers(),
        surface: 'trpc',
        route: 'admin.x',
        method: 'query',
        actionClass: 'platform_read',
        proof: { kind: 'request', target: { kind: 'none', id: null } },
      });

    await proveFor(randomUUID());
    const unproved = await admit();
    expect(unproved.ok).toBe(false);
    expect(!unproved.ok && unproved.refusal.kind).toBe('step_up');

    await proveFor(ctx.webSessionId ?? '');
    const proved = await admit();
    expect(proved.ok && proved.admission.user.id).toBe(admin.id);
  });
});

describe('account and SSO policy', () => {
  test('a blocked account is refused and its session never moves its idle clock', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'test' })
      .where(eq(kilocode_users.id, user.id));
    uts.ageIdle(11 * 60);
    requestWith(cookie);

    const refused = await getUserFromAuth({ adminOnly: false });
    expect(refused.user).toBeNull();
    expect(refused.authFailedResponse?.status).toBe(403);
    expect(refused.refusalReason).toBe('account_blocked');
    expect(refused.utsBrowserRefusal).toBe(true);
    expect(refused.authFailedResponse?.headers.get('cache-control')).toBe('no-store');
    const allowed = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
    expect(allowed.user?.id).toBe(user.id);
    expect(allowed.utsBrowserRefusal).toBeUndefined();
    expect(uts.touches()).toBe(0);
  });

  test('an authorized session last seen over 10 minutes ago moves its idle clock once', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    requestWith(cookie);
    await getUserFromAuth({ adminOnly: false });
    expect(uts.touches()).toBe(0);
    uts.ageIdle(11 * 60);
    // The short per-request reuse has expired by the next page load.
    resetBrowserSessionReadCacheForTest();
    await getUserFromAuth({ adminOnly: false });
    expect(uts.touches()).toBe(1);
  });

  test('a domain that requires SSO admits only the organization WorkOS binding', async () => {
    const owner = await insertTestUser();
    const domain = `sso-${randomUUID().slice(0, 8)}.example`;
    const workOsOrganization = `org_${randomUUID().replaceAll('-', '')}`;
    const organization = await createTestOrganization(`SSO ${domain}`, owner.id, 0);
    await db.insert(organization_sso_domains).values({ organization_id: organization.id, domain });
    const member = await insertTestUser({ google_user_email: `person@${domain}` });
    const sso = { amr: ['sso'], sso_connection: 'conn_1', sso_organization: workOsOrganization };
    const bind = (externalOrgId: string | null) =>
      db
        .update(organizations)
        .set({ external_org_id: externalOrgId })
        .where(eq(organizations.id, organization.id));

    // No binding on the claiming organization: the decision refuses rather than trusting
    // the session's own WorkOS organization.
    expect(await callbackThroughUts(member.id, sso)).toMatchObject({
      kind: 'failed',
      code: 'sso_organization_mismatch',
    });
    // A binding to some other WorkOS organization refuses too.
    await bind('org_directory_mapping');
    expect(await callbackThroughUts(member.id, sso)).toMatchObject({
      kind: 'failed',
      code: 'sso_organization_mismatch',
    });
    expect(await callbackThroughUts(member.id)).toMatchObject({
      kind: 'failed',
      reason: 'account_refused',
      code: 'sso_required',
      userId: member.id,
    });

    // Only the organization's own binding admits the session.
    await bind(workOsOrganization);
    const cookie = await signInThroughUts(member, sso);
    requestWith(cookie);
    const result = await getUserFromAuth({ adminOnly: false });
    expect(result.user?.id).toBe(member.id);
    expect(result.ssoSourceOrganizationId).toBe(organization.id);
  });

  test('marks stepped-up sessions without hiding authenticatedAt', async () => {
    const owner = await insertTestUser();
    const domain = `sso-${randomUUID().slice(0, 8)}.example`;
    const workOsOrganization = `org_${randomUUID().replaceAll('-', '')}`;
    const organization = await createTestOrganization(`SSO ${domain}`, owner.id, 0);
    await db.insert(organization_sso_domains).values({ organization_id: organization.id, domain });
    await db
      .update(organizations)
      .set({ external_org_id: workOsOrganization })
      .where(eq(organizations.id, organization.id));
    const member = await insertTestUser({ google_user_email: `person@${domain}` });
    const sso = { amr: ['sso'], sso_connection: 'conn_1', sso_organization: workOsOrganization };
    const cookie = await signInThroughUts(member, sso);
    const session = [...uts.sessions.values()].find(candidate => candidate.subject === member.id);
    if (session === undefined) throw new Error('expected the member session');
    const { auth_time: signedInAt, issued_at: issuedAt } = session;

    requestWith(cookie);
    const fresh = await getUserFromAuth({ adminOnly: false });
    expect(fresh.user?.id).toBe(member.id);
    expect(fresh.authenticatedAt).toBe(signedInAt);
    expect(fresh.authTimeFromStepUp).toBe(false);
    expect(fresh.ssoSourceOrganizationId).toBe(organization.id);

    // In-place passkey step-up (`auth_time` newer than a recently issued handle's `issued_at`).
    session.issued_at = issuedAt - 60;
    session.amr = ['sso', 'passkey'];
    resetBrowserSessionReadCacheForTest();
    const inPlace = await getUserFromAuth({ adminOnly: false });
    expect(inPlace.user?.id).toBe(member.id);
    expect(inPlace.authenticatedAt).toBe(signedInAt);
    expect(inPlace.authTimeFromStepUp).toBe(true);
    expect(inPlace.ssoSourceOrganizationId).toBe(organization.id);

    // Passkey step-up folded at code exchange (`auth_time === issued_at`, `amr` includes passkey).
    session.issued_at = issuedAt;
    session.auth_time = issuedAt;
    session.amr = ['sso', 'passkey'];
    resetBrowserSessionReadCacheForTest();
    const folded = await getUserFromAuth({ adminOnly: false });
    expect(folded.user?.id).toBe(member.id);
    expect(folded.authenticatedAt).toBe(issuedAt);
    expect(folded.authTimeFromStepUp).toBe(true);
    expect(folded.ssoSourceOrganizationId).toBe(organization.id);

    // Direct passkey sign-in without a second method is not marked as a step-up.
    const passkeyUser = await insertTestUser();
    requestWith(await signInThroughUts(passkeyUser, { amr: ['passkey'] }));
    const passkeySession = [...uts.sessions.values()].find(item => item.subject === passkeyUser.id);
    if (passkeySession === undefined) throw new Error('expected the passkey session');
    const directPasskey = await getUserFromAuth({ adminOnly: false });
    expect(directPasskey.user?.id).toBe(passkeyUser.id);
    expect(directPasskey.authenticatedAt).toBe(passkeySession.auth_time);
    expect(directPasskey.authTimeFromStepUp).toBe(false);

    // Passkey-only session stepped up in place isolates the `auth_time > issued_at` check.
    passkeySession.issued_at = passkeySession.auth_time - 60;
    resetBrowserSessionReadCacheForTest();
    const passkeySteppedUp = await getUserFromAuth({ adminOnly: false });
    expect(passkeySteppedUp.user?.id).toBe(passkeyUser.id);
    expect(passkeySteppedUp.authenticatedAt).toBe(passkeySession.auth_time);
    expect(passkeySteppedUp.authTimeFromStepUp).toBe(true);
  });
});

test('a verified UTS session reads its account row once from the primary without a second issuer read', async () => {
  const user = await insertTestUser();
  requestWith(await signInThroughUts(user));
  const lookup = jest.mocked(UserSsoAuthority.findUserWithSsoAuthority);
  lookup.mockClear();
  const before = uts.calls.length;
  const auth = await getUserFromAuth({ adminOnly: false });
  expect(auth.user?.id).toBe(user.id);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup.mock.calls[0]?.[0]).toBe(user.id);
  expect(lookup.mock.calls[0]?.[1]).toBe(db);
  expect(uts.calls.slice(before).filter(call => call.path === READ_PATH)).toHaveLength(1);
});

test('credential issuance and staff step-up ask the issuer inside the reuse window', async () => {
  const user = await insertTestUser();
  requestWith(await signInThroughUts(user));
  expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);

  // The issuer ends the session elsewhere. Ordinary requests reuse the last good read...
  for (const session of uts.sessions.values()) session.ended = true;
  expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);

  // ...but minting a credential and minting a staff proof read the issuer again.
  expect((await getUserFromSessionForCredentialIssuance()).user).toBeNull();
  expect(await getUserFromSessionForStepUp()).toMatchObject({ user: null });

  // The fresh check discredited the cached answer, so ordinary requests stop accepting it too.
  expect((await getUserFromAuth({ adminOnly: false })).user).toBeNull();
});

test('in-flight request auth coalescing shares one resolution across concurrent strict and permissive callers for unblocked users, refuses blocked users on strict callers, and bypasses adminOnly', async () => {
  const user = await insertTestUser();
  requestWith(await signInThroughUts(user));
  const lookup = jest.mocked(UserSsoAuthority.findUserWithSsoAuthority);
  lookup.mockClear();

  const [strictAuth, permissiveAuth] = await Promise.all([
    getUserFromAuth({ adminOnly: false }),
    getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true }),
  ]);
  expect(strictAuth.user?.id).toBe(user.id);
  expect(permissiveAuth.user?.id).toBe(user.id);
  expect(lookup).toHaveBeenCalledTimes(1);

  // Blocked user admitted by permissive caller is still refused by strict caller on the same Headers.
  const blocked = await insertTestUser();
  requestWith(await signInThroughUts(blocked));
  await db
    .update(kilocode_users)
    .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
    .where(eq(kilocode_users.id, blocked.id));
  const [allowedBlocked, refusedBlocked] = await Promise.all([
    getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true }),
    getUserFromAuth({ adminOnly: false }),
  ]);
  expect(allowedBlocked.user?.id).toBe(blocked.id);
  expect(refusedBlocked.user).toBeNull();
  expect(refusedBlocked.authFailedResponse?.status).toBe(403);

  // Concurrent strict + permissive callers receiving an ended-session refusal share one issuer read
  // even though the refusal itself bumps browserSessionReadEpoch when evicting the read cache.
  const endedUser = await insertTestUser();
  requestWith(await signInThroughUts(endedUser));
  for (const session of uts.sessions.values()) {
    if (session.subject === endedUser.id) session.ended = true;
  }
  const readsBeforeEnded = uts.calls.filter(call => call.path === READ_PATH).length;
  const [strictEnded, permissiveEnded] = await Promise.all([
    getUserFromAuth({ adminOnly: false }),
    getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true }),
  ]);
  expect(strictEnded.user).toBeNull();
  expect(strictEnded.authFailedResponse?.status).toBe(401);
  expect(permissiveEnded.user).toBeNull();
  expect(permissiveEnded.authFailedResponse?.status).toBe(401);
  expect(uts.calls.filter(call => call.path === READ_PATH).length - readsBeforeEnded).toBe(1);

  // An exact-key waiter whose epoch is bumped by a fresh read observing an ended session while it
  // waits must not return a stale authenticated user.
  const racedUser = await insertTestUser();
  requestWith(await signInThroughUts(racedUser));
  expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(racedUser.id);
  const releaseLookup = Promise.withResolvers<void>();
  const lookupStarted = Promise.withResolvers<void>();
  const realFindUserById = lookup.getMockImplementation();
  lookup.mockImplementationOnce(async (...args) => {
    lookupStarted.resolve();
    await releaseLookup.promise;
    if (realFindUserById) return realFindUserById(...args);
    const [found] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, args[0]));
    return found ? { user: found } : null;
  });
  const firstCall = getUserFromAuth({ adminOnly: false });
  await lookupStarted.promise;
  const waitingCall = getUserFromAuth({ adminOnly: false });
  for (const session of uts.sessions.values()) {
    if (session.subject === racedUser.id) session.ended = true;
  }
  expect((await getUserFromSessionForCredentialIssuance()).user).toBeNull();
  releaseLookup.resolve();
  await firstCall;
  expect((await waitingCall).user).toBeNull();

  // A named sign-out (`attemptKey`) committing a pepper rotation while an exact-key auth lookup is
  // suspended invalidates the in-flight read post-commit so a waiter refuses the old cookie.
  const pepperUser = await insertTestUser();
  requestWith(await signInThroughUts(pepperUser));
  expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(pepperUser.id);
  const releasePepperLookup = Promise.withResolvers<void>();
  const pepperLookupStarted = Promise.withResolvers<void>();
  lookup.mockImplementationOnce(async (...args) => {
    const row = realFindUserById
      ? await realFindUserById(...args)
      : (await db.select().from(kilocode_users).where(eq(kilocode_users.id, args[0])))[0]
        ? {
            user: (
              await db.select().from(kilocode_users).where(eq(kilocode_users.id, args[0]))
            )[0]!,
          }
        : null;
    pepperLookupStarted.resolve();
    await releasePepperLookup.promise;
    return row;
  });
  const pepperFirstCall = getUserFromAuth({ adminOnly: false });
  await pepperLookupStarted.promise;
  const pepperWaitingCall = getUserFromAuth({ adminOnly: false });
  expect(
    await revokeWebSessions(pepperUser.id, undefined, {
      attemptKey: `named-signout-${pepperUser.id}`,
    })
  ).not.toBeNull();
  releasePepperLookup.resolve();
  await pepperFirstCall;
  expect((await pepperWaitingCall).user).toBeNull();

  // adminOnly always bypasses in-flight coalescing and reads the issuer freshly.
  const admin = await insertTestUser({ is_admin: true });
  requestWith(await signInThroughUts(admin));
  const readsBefore = uts.calls.filter(call => call.path === READ_PATH).length;
  await Promise.all([getUserFromAuth({ adminOnly: false }), getUserFromAuth({ adminOnly: true })]);
  expect(uts.calls.filter(call => call.path === READ_PATH).length - readsBefore).toBe(2);
});
