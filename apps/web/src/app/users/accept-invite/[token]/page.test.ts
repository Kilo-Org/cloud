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

jest.mock('@/lib/user', () => ({ ensureHasValidStytch: jest.fn() }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/organizations/organizations'),
  acceptOrganizationInvite: jest.fn(),
}));

import * as React from 'react';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { organization_sso_domains, organizations, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ensureHasValidStytch } from '@/lib/user';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserSessionSetup,
  completeBrowserSignIn,
  resetBrowserSessionReadCacheForTest,
  startBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeSignIn,
  type FakeUts,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { scopedNextAuthSessionCookie } from '@/tests/helpers/scoped-nextauth-session.helper';
import { acceptInviteAction } from './actions';
import AcceptInvitePage from './page';

const TOKEN = 'invite-token';
const SIGN_IN_URL = '/users/sign_in?callbackPath=%2Fusers%2Faccept-invite%2Finvite-token';
const REDIRECT_URI = 'http://localhost:3000/api/auth/uts/callback';
const READ_PATH = '/account/browser-sessions/read';
const SWITCH_VARIABLES = ['UTS_KILO_WEB_CLIENT_KEY'] as const;
const SAME_ORIGIN_HEADERS = {
  host: 'example.test',
  origin: 'https://example.test',
  'sec-fetch-site': 'same-origin',
};

let uts: FakeUts;
let fetchSpy: jest.SpyInstance;

beforeEach(async () => {
  Object.assign(globalThis, { React });
  resetBrowserSessionReadCacheForTest();
  mockHeaders.mockReset();
  mockGetServerSession.mockReset();
  mockRedirect.mockClear();
  jest.mocked(ensureHasValidStytch).mockReset();
  jest
    .mocked(acceptOrganizationInvite)
    .mockReset()
    .mockResolvedValue({ success: false, error: 'Invitation has expired' });
  const key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
});

afterEach(() => {
  for (const name of SWITCH_VARIABLES) delete process.env[name];
  delete process.env.VERCEL_TARGET_ENV;
  jest.restoreAllMocks();
});

/** The session cookie of a sign-in accepted through the fake UTS and the app's own admission. */
async function signInThroughUts(user: User, signIn?: FakeSignIn): Promise<string> {
  const setup = browserSessionSetup();
  if (setup === null) throw new Error('expected a development setup');
  const { location, setCookie } = startBrowserSignIn(setup, '/');
  const transaction = setCookie.split(';')[0];
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const code = uts.issueCode(
    user.id,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url'),
    signIn
  );
  const outcome = await completeBrowserSignIn(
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
  if (outcome.kind !== 'signed_in') throw new Error(`expected signed_in, got ${outcome.kind}`);
  return `${setup.cookies.session}=${outcome.credential}`;
}

/** A member of a domain whose organization requires SSO, and that organization. */
async function ssoMember() {
  const owner = await insertTestUser();
  const domain = `sso-${randomUUID().slice(0, 8)}.example`;
  const workOsOrganization = `org_${randomUUID().replaceAll('-', '')}`;
  const organization = await createTestOrganization(`SSO ${domain}`, owner.id, 0);
  await db
    .update(organizations)
    .set({ external_org_id: workOsOrganization })
    .where(eq(organizations.id, organization.id));
  await db.insert(organization_sso_domains).values({ organization_id: organization.id, domain });
  const member = await insertTestUser({ google_user_email: `person@${domain}` });
  const signIn: FakeSignIn = {
    amr: ['sso'],
    sso_connection: 'conn_1',
    sso_organization: workOsOrganization,
  };
  return { member, organization, signIn };
}

function requestWith(headers: Record<string, string>) {
  mockHeaders.mockResolvedValue(new Headers(headers));
}

function sameOriginRequestWith(cookie: string) {
  requestWith({ ...SAME_ORIGIN_HEADERS, cookie });
}

function legacySession(user: User, provenance: { authProvider: string; sso?: string }) {
  mockGetServerSession.mockResolvedValue({
    user: { id: user.id },
    kiloUserId: user.id,
    webSessionPepper: user.web_session_pepper,
    webSessionId: 'legacy-session',
    authenticatedAt: 1,
    authProvider: provenance.authProvider,
    ssoSourceOrganizationId: provenance.sso,
  });
}

function renderPage() {
  return AcceptInvitePage({ params: Promise.resolve({ token: TOKEN }) });
}

function acceptInvite() {
  return acceptInviteAction(TOKEN, null, new FormData());
}

function utsReads() {
  return uts.calls.filter(call => call.path === READ_PATH).length;
}

describe('the invitation GET page is a read-only confirmation', () => {
  test('renders the signed-in account without accepting the invitation', async () => {
    const user = await insertTestUser();
    requestWith({ cookie: await signInThroughUts(user) });

    const page = await renderPage();

    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(ensureHasValidStytch).not.toHaveBeenCalled();
    expect(page.props).toEqual({
      token: TOKEN,
      callbackPath: '/users/accept-invite/invite-token',
      userId: user.id,
      email: user.google_user_email,
    });
  });

  test('unauthenticated requests redirect to sign-in', async () => {
    requestWith({});

    await expect(renderPage()).rejects.toThrow(`NEXT_REDIRECT:${SIGN_IN_URL}`);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
  });

  test('a UTS outage propagates instead of rendering a confirmation', async () => {
    const { member, signIn } = await ssoMember();
    const cookie = await signInThroughUts(member, signIn);
    requestWith({ cookie });
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });

    await expect(renderPage()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
  });
});

describe('acceptInviteAction rejects submissions without same-origin proof', () => {
  test.each([
    ['missing Origin and Sec-Fetch-Site', { host: 'example.test' }],
    [
      'a cross-site Origin',
      { host: 'example.test', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'a cross-site Origin without Fetch Metadata',
      { host: 'example.test', origin: 'https://evil.example' },
    ],
    [
      'a same-site Origin',
      { host: 'example.test', origin: 'https://example.test', 'sec-fetch-site': 'same-site' },
    ],
    [
      'a matching Origin contradicted by Fetch Metadata',
      { host: 'example.test', origin: 'https://example.test', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'a cross-site Origin contradicted by Fetch Metadata',
      { host: 'example.test', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    ],
    [
      'an Origin for the old synthetic host on another Host',
      {
        host: 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        origin: 'https://example.test',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'an Origin whose scheme differs from x-forwarded-proto',
      {
        host: 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        origin: 'http://app.kilo.ai',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'an HTTP Origin for an HTTPS host without x-forwarded-proto',
      {
        host: 'app.kilo.ai',
        origin: 'http://app.kilo.ai',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'an Origin matching host instead of the forwarded host',
      {
        host: 'internal:3000',
        'x-forwarded-host': 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        origin: 'https://internal:3000',
        'sec-fetch-site': 'same-origin',
      },
    ],
  ])('%s is rejected before reading the session', async (_case, headers) => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    uts.calls.length = 0;
    requestWith({ ...headers, cookie });

    await expect(acceptInvite()).rejects.toThrow(/same-origin/i);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(ensureHasValidStytch).not.toHaveBeenCalled();
    expect(utsReads()).toBe(0);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
});

describe('an invite rejected after UTS sign-in', () => {
  test.each([
    [ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED, true],
    ['Invitation is for a different email address', false],
    ['Invitation has expired', false],
  ])('returns the acceptance reason and user for the error view', async (error, requiresSso) => {
    const user = await insertTestUser();
    sameOriginRequestWith(await signInThroughUts(user));
    jest.mocked(acceptOrganizationInvite).mockResolvedValue({ success: false, error });

    await expect(acceptInvite()).resolves.toEqual({
      status: 'error',
      requiresSso,
      userId: user.id,
    });
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
      provider: undefined,
      ssoSourceOrganizationId: undefined,
    });
    expect(ensureHasValidStytch).not.toHaveBeenCalled();
  });
});

describe('a successful acceptance', () => {
  test('marks the user as Stytch-valid and redirects to the organization', async () => {
    const user = await insertTestUser();
    sameOriginRequestWith(await signInThroughUts(user));
    jest.mocked(acceptOrganizationInvite).mockResolvedValue({
      success: true,
      organizationId: 'org-123',
    } as never);

    await expect(acceptInvite()).rejects.toThrow('NEXT_REDIRECT:/organizations/org-123');
    expect(ensureHasValidStytch).toHaveBeenCalledWith(user.id);
  });

  test.each([
    [
      'a production host and Origin',
      {
        host: 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        origin: 'https://app.kilo.ai',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'a forwarded host and Origin',
      {
        host: 'internal:3000',
        'x-forwarded-host': 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        origin: 'https://app.kilo.ai',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'a loopback HTTP host and Origin without x-forwarded-proto',
      {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
      },
    ],
    [
      'a private-network HTTP host and Origin without x-forwarded-proto in development',
      {
        host: '192.168.1.20:3000',
        origin: 'http://192.168.1.20:3000',
        'sec-fetch-site': 'same-origin',
      },
    ],
  ])('accepts a same-origin submission from %s', async (_case, headers) => {
    const user = await insertTestUser();
    requestWith({ ...headers, cookie: await signInThroughUts(user) });
    jest.mocked(acceptOrganizationInvite).mockResolvedValue({
      success: true,
      organizationId: 'org-123',
    } as never);

    await expect(acceptInvite()).rejects.toThrow('NEXT_REDIRECT:/organizations/org-123');
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
      provider: undefined,
      ssoSourceOrganizationId: undefined,
    });
  });

  test('accepts an HTTP custom host and Origin matching the configured app URL without x-forwarded-proto', async () => {
    const user = await insertTestUser();
    const env = process.env as Record<string, string | undefined>;
    const previousOverride = env.APP_URL_OVERRIDE;
    const previousVercel = env.VERCEL;
    const previousVercelEnv = env.VERCEL_ENV;
    const previousVercelTargetEnv = env.VERCEL_TARGET_ENV;
    env.APP_URL_OVERRIDE = 'http://app.example.test:8080';
    env.VERCEL = '1';
    env.VERCEL_ENV = 'preview';
    env.VERCEL_TARGET_ENV = 'preview';
    try {
      legacySession(user, { authProvider: 'workos' });
      requestWith({
        host: 'app.example.test:8080',
        origin: 'http://app.example.test:8080',
        'sec-fetch-site': 'same-origin',
        cookie: 'next-auth.session-token=x',
      });
      jest.mocked(acceptOrganizationInvite).mockResolvedValue({
        success: true,
        organizationId: 'org-123',
      } as never);

      await expect(acceptInvite()).rejects.toThrow('NEXT_REDIRECT:/organizations/org-123');
      expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
        provider: 'workos',
        ssoSourceOrganizationId: undefined,
      });
    } finally {
      if (previousOverride === undefined) delete env.APP_URL_OVERRIDE;
      else env.APP_URL_OVERRIDE = previousOverride;
      if (previousVercel === undefined) delete env.VERCEL;
      else env.VERCEL = previousVercel;
      if (previousVercelEnv === undefined) delete env.VERCEL_ENV;
      else env.VERCEL_ENV = previousVercelEnv;
      if (previousVercelTargetEnv === undefined) delete env.VERCEL_TARGET_ENV;
      else env.VERCEL_TARGET_ENV = previousVercelTargetEnv;
    }
  });

  test('keeps HTTPS as the fallback for an unknown private-network host in production', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    const env = process.env as Record<string, string | undefined>;
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
      uts.calls.length = 0;
      requestWith({
        host: '192.168.1.20:3000',
        origin: 'http://192.168.1.20:3000',
        'sec-fetch-site': 'same-origin',
        cookie,
      });

      await expect(acceptInvite()).rejects.toThrow(/same-origin/i);
      expect(acceptOrganizationInvite).not.toHaveBeenCalled();
      expect(utsReads()).toBe(0);
    } finally {
      if (previousNodeEnv === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = previousNodeEnv;
    }
  });
});

describe.each([
  [
    'in an unregistered Vercel preview deployment',
    { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
  ],
  ['outside a serving deployment', { VERCEL_TARGET_ENV: 'preview' } as const],
])('the NextAuth browser session %s', (_case, env) => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, ...env });
  });

  test('gives its provenance as before and a UTS cookie is ignored', async () => {
    const user = await insertTestUser();
    sameOriginRequestWith('kilo-web-session=ignored; next-auth.session-token=x');
    legacySession(user, { authProvider: 'workos', sso: 'org-1' });

    await acceptInvite();
    expect(acceptOrganizationInvite).toHaveBeenCalledTimes(1);
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
      provider: 'workos',
      ssoSourceOrganizationId: 'org-1',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('no session redirects to sign-in before any acceptance', async () => {
    sameOriginRequestWith('');
    mockGetServerSession.mockResolvedValue(null);

    await expect(acceptInvite()).rejects.toThrow(`NEXT_REDIRECT:${SIGN_IN_URL}`);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('a bearer-only request cannot accept a browser invitation', async () => {
    const user = await insertTestUser();
    requestWith({
      ...SAME_ORIGIN_HEADERS,
      authorization: `Bearer ${signTestApiToken(user, undefined, { expiresIn: 3600 })}`,
    });

    await expect(acceptInvite()).rejects.toThrow(`NEXT_REDIRECT:${SIGN_IN_URL}`);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
});

describe('UTS browser sessions on: one browser read decides account and provenance', () => {
  test('a UTS session accepts as its own account with its verified SSO organization, read once', async () => {
    const { member, organization, signIn } = await ssoMember();
    const other = await insertTestUser();
    const cookie = await signInThroughUts(member, signIn);
    sameOriginRequestWith(`${cookie}; next-auth.session-token=x`);
    legacySession(other, { authProvider: 'workos', sso: 'org-of-another-cookie' });
    uts.calls.length = 0;
    // Any later read of the session fails; only the admitting read may decide provenance.
    fetchSpy.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith(READ_PATH) && utsReads() >= 1) {
        uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
      }
      return uts.fetch(input, init);
    });

    await acceptInvite();
    expect(acceptOrganizationInvite).toHaveBeenCalledTimes(1);
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(member.id, TOKEN, {
      provider: 'workos',
      ssoSourceOrganizationId: organization.id,
    });
    expect(utsReads()).toBe(1);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('a UTS session that signed in without SSO gives no provenance, whatever NextAuth cookie the browser holds', async () => {
    const user = await insertTestUser();
    const cookie = await signInThroughUts(user);
    sameOriginRequestWith(`${cookie}; next-auth.session-token=x`);
    legacySession(user, { authProvider: 'workos', sso: 'org-of-a-nextauth-cookie' });

    await acceptInvite();
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
      provider: undefined,
      ssoSourceOrganizationId: undefined,
    });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });

  test('an existing scoped NextAuth session supplies the account and its own provenance', async () => {
    const user = await insertTestUser();
    sameOriginRequestWith(await scopedNextAuthSessionCookie(user, 'workos', 'org-1'));

    await acceptInvite();
    expect(acceptOrganizationInvite).toHaveBeenCalledTimes(1);
    expect(acceptOrganizationInvite).toHaveBeenCalledWith(user.id, TOKEN, {
      provider: 'workos',
      ssoSourceOrganizationId: 'org-1',
    });
    expect(mockGetServerSession).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test.each<[string, (bearer: User, browser: User) => Promise<Record<string, string>>]>([
    [
      'a bearer of one account with a NextAuth SSO session of another',
      async (bearer, browser) => {
        return {
          ...SAME_ORIGIN_HEADERS,
          authorization: `Bearer ${signTestApiToken(bearer, undefined, { expiresIn: 3600 })}`,
          cookie: await scopedNextAuthSessionCookie(browser, 'workos', 'org-of-the-cookie'),
        };
      },
    ],
    [
      'a bearer of one account with a UTS SSO session of another',
      async (bearer, browser) => {
        legacySession(browser, { authProvider: 'workos', sso: 'org-of-the-cookie' });
        const { member, signIn } = await ssoMember();
        return {
          ...SAME_ORIGIN_HEADERS,
          authorization: `Bearer ${signTestApiToken(bearer, undefined, { expiresIn: 3600 })}`,
          cookie: `${await signInThroughUts(member, signIn)}; next-auth.session-token=x`,
        };
      },
    ],
    ['no session at all', async () => ({ ...SAME_ORIGIN_HEADERS })],
  ])('%s is sent to sign-in before any acceptance', async (_, request) => {
    const bearer = await insertTestUser();
    const browser = await insertTestUser();
    requestWith(await request(bearer, browser));
    uts.calls.length = 0;

    await expect(acceptInvite()).rejects.toThrow(`NEXT_REDIRECT:${SIGN_IN_URL}`);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(utsReads()).toBe(0);
  });

  test('a UTS outage is the retry page, never an acceptance or a sign-in redirect', async () => {
    const { member, signIn } = await ssoMember();
    const cookie = await signInThroughUts(member, signIn);
    sameOriginRequestWith(`${cookie}; next-auth.session-token=x`);
    legacySession(member, { authProvider: 'workos', sso: 'org-of-the-cookie' });
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });

    await expect(acceptInvite()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(acceptOrganizationInvite).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
});
