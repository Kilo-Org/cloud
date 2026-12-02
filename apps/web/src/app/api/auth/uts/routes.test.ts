const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockNextAuthHttpHandler = jest.fn<Promise<Response>, [NextRequest, unknown]>();
const mockBeforeOrganizationSsoRead = jest.fn<Promise<void>, [string]>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@/lib/user/next-auth-options', () => ({
  nextAuthHttpHandler: (...args: [NextRequest, unknown]) => mockNextAuthHttpHandler(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<typeof organizationSsoPolicy>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    async resolveEffectiveOrganizationSsoPolicy(
      ...args: Parameters<typeof actual.resolveEffectiveOrganizationSsoPolicy>
    ) {
      await mockBeforeOrganizationSsoRead(args[0]);
      return actual.resolveEffectiveOrganizationSsoPolicy(...args);
    },
  };
});

import { createHash } from 'node:crypto';
import {
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { UTS_BROWSER_SESSION_TOKEN_PATH } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as organizationSsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies';
import type { ReadonlyRequestCookies } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { encode } from 'next-auth/jwt';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  createBrowserBinding,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
  type FakeSignIn,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  readWebSessionPepper,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { GET as start } from './start/route';
import { GET as callback } from './callback/route';
import { GET as session } from './session/route';
import { POST as end } from './end/route';
import { GET as nextAuthGet, POST as nextAuthPost } from '../[...nextauth]/route';
import { POST as mintOrganizationToken } from '../../organizations/[id]/user-tokens/route';

const APP = 'http://localhost:3000';
const REDIRECT_URI = `${APP}/api/auth/uts/callback`;

let uts: FakeUts;

beforeEach(async () => {
  const key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
  mockHeaders.mockReset();
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_KILO_WEB_CLIENT_KEY;
  jest.restoreAllMocks();
});

const firstPair = (setCookie: string) => setCookie.split(';')[0];

function navigation(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: { 'sec-fetch-site': 'same-origin', host: new URL(url).host, ...headers },
  });
}

/** The request's cookies, as both `headers()` and NextAuth's `cookies()` read them. */
function browserSends(cookie: string | null) {
  const headers = new Headers(cookie === null ? {} : { cookie });
  mockHeaders.mockResolvedValue(headers);
  jest.mocked(cookies).mockResolvedValue({
    getAll: () => new RequestCookies(headers).getAll(),
  } as ReadonlyRequestCookies);
}

function selectBrowserSigner(value: string) {
  installServerSecretRead(
    Object.assign(async (name: string, env: string) => (name === 'NEXTAUTH_SECRET' ? value : env), {
      fromSts: (name: string) => name === 'NEXTAUTH_SECRET',
    })
  );
}

async function startWithBinding() {
  const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
  const bootstrap = await start(navigation(url));
  const setCookie = bootstrap.headers.getSetCookie()[0];
  if (!setCookie || new URL(bootstrap.headers.get('location') ?? '').origin !== APP) {
    throw new Error('Expected a first-party browser binding bootstrap');
  }
  const binding = firstPair(setCookie);
  return { started: await start(navigation(url, { cookie: binding })), binding };
}

/** The start route, a fake UTS sign-in, and the callback; the browser's cookies afterwards. */
async function signIn(userId: string, signInMethod?: FakeSignIn) {
  const { started, binding } = await startWithBinding();
  const transaction = firstPair(started.headers.getSetCookie()[0]);
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const location = new URL(started.headers.get('Location') ?? '');
  const code = uts.issueCode(
    userId,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url'),
    signInMethod
  );
  const query = new URLSearchParams({
    code,
    state: location.searchParams.get('state') ?? '',
    iss: uts.issuer,
  });
  const completed = await callback(
    new NextRequest(`${REDIRECT_URI}?${query}`, {
      headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
    })
  );
  const issued = completed.headers.getSetCookie().map(firstPair);
  const authority = issued.find(pair => pair.startsWith('kilo-web-authority-'));
  const issuedBinding = issued.find(pair => pair.startsWith('kilo-web-binding-'));
  if (authority === undefined || issuedBinding === undefined) {
    throw new Error('Expected a scoped authority and binding cookie');
  }
  return {
    started,
    completed,
    transaction,
    authority,
    binding: issuedBinding,
    cookie: `${issuedBinding}; ${authority}`,
  };
}

function pairName(pair: string): string {
  const separator = pair.indexOf('=');
  return separator === -1 ? pair : pair.slice(0, separator);
}

async function prepareEnd(cookie: string, revokeAllBrowsers: boolean) {
  const response = await end(
    new Request(`${APP}/api/auth/uts/end`, {
      method: 'POST',
      headers: { cookie, host: 'localhost:3000', origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'prepare', revokeAllBrowsers }),
    })
  );
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  const body = (await response.json()) as { status: string; receipt: string };
  expect(body.status).toBe('prepared');
  return body.receipt;
}

function commitEnd(cookie: string, receipt: string) {
  return end(
    new Request(`${APP}/api/auth/uts/end`, {
      method: 'POST',
      headers: { cookie, host: 'localhost:3000', origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'commit', receipt }),
    })
  );
}

describe('UTS browser session routes', () => {
  test('every route is absent while the switch is off', async () => {
    delete process.env.UTS_BROWSER_SESSIONS;
    expect((await start(navigation(`${APP}/api/auth/uts/start`))).status).toBe(404);
    expect((await callback(new NextRequest(`${REDIRECT_URI}?code=x&state=y`))).status).toBe(404);
    expect((await session()).status).toBe(404);
    expect((await end(new Request(`${APP}/api/auth/uts/end`, { method: 'POST' }))).status).toBe(
      404
    );
  });

  test('start redirects to the UTS authorization endpoint with the fixed callback', async () => {
    const { started: response } = await startWithBinding();
    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:8800/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^kilo-web-tx-[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/
    );
  });

  test('start refuses another origin and a navigation from another site', async () => {
    expect((await start(navigation('http://localhost:4000/api/auth/uts/start'))).status).toBe(403);
    expect(
      (await start(navigation(`${APP}/api/auth/uts/start`, { 'sec-fetch-site': 'cross-site' })))
        .status
    ).toBe(403);
  });

  test('the callback publishes the scoped authority and binding cookies; a forged state does not', async () => {
    const user = await insertTestUser();
    const { completed, transaction, authority, binding } = await signIn(user.id);
    expect(completed.status).toBe(303);
    expect(completed.headers.get('Location')).toBe(`${APP}/profile`);
    const cookies = completed.headers.getSetCookie();
    expect(cookies).toHaveLength(3);
    expect(firstPair(cookies[0] ?? '')).toBe(authority);
    expect(firstPair(cookies[1] ?? '')).toBe(binding);
    expect(cookies[2]).toBe(`${pairName(transaction)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');

    const forged = await callback(
      new NextRequest(`${REDIRECT_URI}?code=x&state=${'y'.repeat(43)}&iss=${uts.issuer}`, {
        headers: { cookie: transaction },
      })
    );
    expect(forged.status).toBe(400);
    expect(forged.headers.getSetCookie()).toEqual([]);
  });

  test('the session route reports status without account or credential data', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await session();
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: 'signed_in', family: 'uts', expires: expect.any(String) });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(user.id);
    expect(serialized).not.toContain(user.google_user_email);
    expect(serialized).not.toContain(authority.split('=')[1]?.split('.')[0]);
    for (const value of uts.sessions.values()) expect(serialized).not.toContain(value.session_id);
  });

  test('a session UTS reads as ended keeps every cookie for an explicit end; no account answers', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    for (const value of uts.sessions.values()) value.ended = true;
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    const calls = uts.calls.length;

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.slice(calls).map(call => call.path)).toEqual([
      '/account/browser-sessions/read',
    ]);
  });

  test('an untracked fixed UTS cookie answers ended, writes no cookie and is never adopted', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'kilo-web-session=garbage; next-auth.session-token=other-account' })
    );

    const response = await session();
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('an untracked fixed UTS cookie beside a scoped authority is ignored, never adopted', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({
        cookie: `${cookie}; kilo-web-session=other; next-auth.session-token=other-account`,
      })
    );

    const response = await session();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'signed_in', family: 'uts' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a status read with no session cookie answers signed_out and writes no cookie', async () => {
    browserSends(null);

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('checks a scoped legacy session with the selected signer and keeps its cookie when the signer is missing', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const selected = 'scoped-session-signer-fixture';
    try {
      selectBrowserSigner(selected);
      const user = await insertTestUser();
      const binding = firstPair(await createBrowserBinding(false));
      const initial = await readBrowserAuthority(binding, false);
      if (initial.kind !== 'initial') throw new Error('Expected an initial browser binding');
      const operation = 'issue-selected-session';
      const { binding_hash, generation } = initial.authority;
      const reserved = await reserveBrowserAuthority(binding_hash, generation, operation, 'issue');
      if (!reserved) throw new Error('Could not reserve the initial browser binding');

      const issued = await publishLegacyBrowserSignIn(
        navigation(`${APP}/api/auth/uts/legacy-complete`, { cookie: binding }),
        initial.authority,
        operation,
        { user, method: 'fake-login', isNewUser: false },
        false
      );
      const [sessionCookie] = issued.headers.getSetCookie();
      if (!sessionCookie) throw new Error('Expected a scoped browser session cookie');
      browserSends(`${binding}; ${firstPair(sessionCookie)}`);
      const response = await session();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'signed_in', family: 'nextauth' });

      selectBrowserSigner('   ');
      const unavailable = await session();
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('Retry-After')).toBe('60');
      expect(await unavailable.json()).toEqual({ status: 'unavailable' });
      expect(unavailable.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a pre-deploy NextAuth cookie survives moving the same signer bytes to the selected source', async () => {
    const user = await insertTestUser();
    const preDeploySigner = '  pre-deploy-browser-signer-fixture  ';
    const token = {
      sub: user.id,
      kiloUserId: user.id,
      webSessionPepper: await readWebSessionPepper(user.id),
    };
    const existing = await encode({ token, secret: preDeploySigner });
    const wrongKey = await encode({ token, secret: 'different-browser-signer-fixture' });
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      selectBrowserSigner(preDeploySigner);

      browserSends(`next-auth.session-token=${existing}`);
      const live = await session();
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({
        status: 'signed_in',
        family: 'nextauth',
        expires: expect.any(String),
      });
      expect(live.headers.getSetCookie()).toEqual([]);

      browserSends(`next-auth.session-token=${wrongKey}`);
      const rejected = await session();
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toEqual({ status: 'signed_out' });
      expect(rejected.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a legacy NextAuth session read is unavailable with no cookie mutation if the selected signer is empty', async () => {
    browserSends('next-auth.session-token=existing-legacy-cookie');
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      selectBrowserSigner('');
      const response = await session();
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(await response.json()).toEqual({ status: 'unavailable' });
      expect(response.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  test('a delayed status read of a signed-out NextAuth session writes no cookie a newer sign-in set', async () => {
    const user = await insertTestUser();
    const token = await encode({
      token: {
        sub: user.id,
        kiloUserId: user.id,
        webSessionPepper: await readWebSessionPepper(user.id),
      },
      secret: getEnvVariable('NEXTAUTH_SECRET'),
    });
    browserSends(`next-auth.session-token=${token}`);
    const live = await session();
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({
      status: 'signed_in',
      family: 'nextauth',
      expires: expect.any(String),
    });

    // The sign-out rotates the pepper; this tab's read still carries the old cookie.
    await revokeWebSessions(user.id);
    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('a session UTS could not check answers 503 and keeps every cookie', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    uts.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await session();
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(await response.json()).toEqual({ status: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('end refuses another origin, then prepares and commits with its original receipt', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    const prepareBody = JSON.stringify({ action: 'prepare', revokeAllBrowsers: false });
    const post = (headers: Record<string, string>) =>
      end(
        new Request(`${APP}/api/auth/uts/end`, {
          method: 'POST',
          headers: {
            cookie,
            host: 'localhost:3000',
            'content-type': 'application/json',
            ...headers,
          },
          body: prepareBody,
        })
      );

    expect((await post({})).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);

    const receipt = await prepareEnd(cookie, false);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    const ended = await commitEnd(cookie, receipt);
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ status: 'ended' });
    const cleared = ended.headers.getSetCookie();
    expect(cleared).toHaveLength(1);
    expect(pairName(firstPair(cleared[0] ?? ''))).toBe(pairName(authority));
    expect(cleared[0]).toContain('Max-Age=0');
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);

    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const after = await session();
    expect(after.status).toBe(401);
    // The committed end leaves the stale scoped cookie naming no session, so the server
    // reports it as signed out rather than as an ended UTS handle.
    expect(await after.json()).toEqual({ status: 'signed_out' });
    expect(after.headers.getSetCookie()).toEqual([]);
  });

  test('end refuses another scheme or origin with no end, cookie or audit event', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    try {
      const prepareBody = JSON.stringify({ action: 'prepare', revokeAllBrowsers: false });
      const post = (url: string, headers: Record<string, string>) =>
        end(
          new Request(url, {
            method: 'POST',
            headers: { cookie, 'content-type': 'application/json', ...headers },
            body: prepareBody,
          })
        );
      const endUrl = `${APP}/api/auth/uts/end`;
      const refused: Array<[string, Record<string, string>]> = [
        // Same host, other scheme: the browser posted from, or to, HTTPS.
        [endUrl, { host: 'localhost:3000', origin: 'https://localhost:3000' }],
        [endUrl, { host: 'localhost:3000', 'x-forwarded-proto': 'https', origin: APP }],
        [endUrl, { host: 'localhost:3000', origin: 'http://localhost:3001' }],
        [endUrl, { host: 'localhost:3000', origin: 'null' }],
        [endUrl, { host: 'localhost:3000', 'sec-fetch-site': 'same-site' }],
        // A matching Origin on a host other than the registered app origin.
        [
          'http://127.0.0.1:3000/api/auth/uts/end',
          { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
        ],
        [endUrl, { 'x-forwarded-host': 'evil.example', origin: 'http://evil.example' }],
        // The development bind address counts only with the registered loopback host.
        ['http://0.0.0.0:3000/api/auth/uts/end', { origin: APP }],
        [
          'http://127.0.0.1:3000/api/auth/uts/end',
          { host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000', origin: APP },
        ],
      ];
      for (const [url, headers] of refused) {
        const response = await post(url, headers);
        expect(response.status).toBe(403);
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
      expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
      expect(events).toEqual([]);

      // Next forwards the origin the browser addressed from a server bound to `0.0.0.0`.
      const prepared = await post('http://0.0.0.0:3000/api/auth/uts/end', {
        host: 'localhost:3000',
        'x-forwarded-host': 'localhost:3000',
        'x-forwarded-proto': 'http',
        'sec-fetch-site': 'same-origin',
      });
      expect(prepared.status).toBe(200);
      expect(prepared.headers.getSetCookie()).toEqual([]);
      const { receipt } = (await prepared.json()) as { receipt: string };
      const ended = await commitEnd(cookie, receipt);
      expect(ended.status).toBe(200);
      const cleared = ended.headers.getSetCookie().map(firstPair);
      expect(cleared).toHaveLength(1);
      expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
      expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
      expect(events.map(event => [event.action, event.outcome])).toEqual([
        ['auth.sign_out', 'success'],
      ]);
    } finally {
      setAuthActionSinkForTest(null);
    }
  });

  test('a status read of a session the app refuses ends nothing and keeps every cookie', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    await revokeWebSessions(user.id);
    const pepper = await readWebSessionPepper(user.id);
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: `${cookie}; next-auth.session-token=other-account` })
    );
    const calls = uts.calls.length;

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.slice(calls).map(call => call.path)).toEqual([
      '/account/browser-sessions/read',
    ]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    expect(await readWebSessionPepper(user.id)).toBe(pepper);
  });

  test('a sign-out whose end UTS did not confirm reaches UTS on retry, after a status read', async () => {
    const END_PATH = '/account/browser-sessions/end';
    const endCalls = () => uts.calls.filter(call => call.path === END_PATH);
    const user = await insertTestUser();
    const { cookie: signInCookie, authority } = await signIn(user.id);
    const cookie = `${signInCookie}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const receipt = await prepareEnd(cookie, true);
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await commitEnd(cookie, receipt);
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.get('Retry-After')).toBe('7');
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    // The end-all commit rotated the pepper before UTS failed, so the status read is ended and
    // the UTS handle stays for the explicit retry.
    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    const retried = await commitEnd(cookie, receipt);
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
    const cleared = retried.headers.getSetCookie().map(firstPair);
    expect(cleared).toHaveLength(1);
    expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
  });

  test('an end UTS committed but answered 503 is asked again after a status read reads it ended', async () => {
    const END_PATH = '/account/browser-sessions/end';
    const endCalls = () => uts.calls.filter(call => call.path === END_PATH);
    const user = await insertTestUser();
    const { cookie: signInCookie, authority } = await signIn(user.id);
    const cookie = `${signInCookie}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const receipt = await prepareEnd(cookie, false);
    // UTS commits the end, then cannot publish its feed entry and answers 503.
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await commitEnd(cookie, receipt);
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    const retried = await commitEnd(cookie, receipt);
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    const cleared = retried.headers.getSetCookie().map(firstPair);
    expect(cleared).toHaveLength(1);
    expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
  });
});

describe('a NextAuth sign-in where the browser holds a UTS cookie', () => {
  const NEW_SESSION =
    'next-auth.session-token=new-session; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax';
  const CLEARED_STATE = 'next-auth.state=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';

  /** NextAuth answers the callback with `setCookies`; the browser sent `cookie`. */
  function completeNextAuthSignIn(
    cookie: string,
    { setCookies = [NEW_SESSION, CLEARED_STATE], json = false } = {}
  ) {
    const headers = new Headers(json ? {} : { Location: `${APP}/users/after-sign-in` });
    for (const value of setCookies) headers.append('Set-Cookie', value);
    mockNextAuthHttpHandler.mockResolvedValue(
      json
        ? new Response(JSON.stringify({ url: `${APP}/users/after-sign-in` }), { headers })
        : new Response(null, { status: 302, headers })
    );
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    return json
      ? nextAuthPost(
          new NextRequest(`${APP}/api/auth/callback/email`, {
            method: 'POST',
            headers: { cookie },
          }),
          { params: Promise.resolve({ nextauth: ['callback', 'email'] }) }
        )
      : nextAuthGet(
          new NextRequest(`${APP}/api/auth/callback/google?code=c&state=s`, {
            headers: { cookie },
          }),
          { params: Promise.resolve({ nextauth: ['callback', 'google'] }) }
        );
  }

  async function utsCookie() {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    return { user, cookie };
  }

  function expectWithheld(response: Response) {
    expect(response.status).toBe(503);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  }

  test('a raw NextAuth session is withheld while a scoped UTS cookie is present', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    const endCalls = uts.calls.filter(call => call.path === '/account/browser-sessions/end').length;

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toHaveLength(
      endCalls
    );
  });

  test('a raw NextAuth session is withheld before any UTS end, even when that end would fail', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
  });

  test('an untracked fixed UTS cookie is refused without adoption or a UTS call', async () => {
    const response = await completeNextAuthSignIn('kilo-web-session=garbage');
    expectWithheld(response);
    expect(uts.calls).toEqual([]);
  });

  test('a raw NextAuth session is withheld after a pepper rotation, without ending UTS', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    const endCalls = uts.calls.filter(call => call.path === '/account/browser-sessions/end').length;

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toHaveLength(
      endCalls
    );
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a raw NextAuth session is withheld even while the UTS session still admits the browser', async () => {
    const { cookie } = await utsCookie();

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('a raw NextAuth session is withheld before a configured UTS end failure can run', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expectWithheld(response);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test("an unchecked UTS session withholds a JSON sign-in and names the sign-in page for NextAuth's client", async () => {
    const { cookie } = await utsCookie();
    uts.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie, {
      json: true,
      setCookies: [NEW_SESSION, CLEARED_STATE, 'kilo-device=fixture; Path=/; HttpOnly'],
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      url: `${APP}/users/sign_in?error=SIGN-IN-UNFINISHED`,
    });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a callback without a scoped sign-in continuation is fenced before UTS', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    const calls = jest.mocked(globalThis.fetch).mock.calls.length;

    // This callback carries no stored `oauth_start` continuation, so the fence refuses it before
    // any browser-session read: a NextAuth answer cannot pass through, and UTS is never asked to
    // end the stale session. The 302 pass-through of a NextAuth answer that issues no session is
    // covered for the unscoped callback in `../[...nextauth]/route.test.ts`.
    const response = await completeNextAuthSignIn(cookie, {
      setCookies: ['next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'],
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      url: `${APP}/users/sign_in?error=SIGN-IN-UNFINISHED`,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(jest.mocked(globalThis.fetch).mock.calls).toHaveLength(calls);
  });
});

describe('organization resource mint with inherited membership', () => {
  const scope = 'kilo-api:organizations.write';
  const originalIssuer = process.env.ORG_RESOURCE_TOKEN_ISSUER;

  beforeEach(() => {
    process.env.ORG_RESOURCE_TOKEN_ISSUER = 'uts';
  });
  afterEach(() => {
    if (originalIssuer === undefined) delete process.env.ORG_RESOURCE_TOKEN_ISSUER;
    else process.env.ORG_RESOURCE_TOKEN_ISSUER = originalIssuer;
  });

  async function fixture(
    options: {
      signIn?: 'matching' | 'different' | 'missing' | 'email';
      accountDomainMatchesParent?: boolean;
    } = {}
  ) {
    const domain = `org-${crypto.randomUUID()}.example.test`;
    const user = await insertTestUser(
      options.accountDomainMatchesParent ? { google_user_email: `account@${domain}` } : {}
    );
    const workosOrganizationId = `org_${crypto.randomUUID()}`;
    const signInMethod = options.signIn ?? 'matching';
    const { cookie } = await signIn(user.id, {
      amr: [signInMethod === 'email' ? 'email' : 'sso'],
      ...(signInMethod === 'matching' || signInMethod === 'different'
        ? { sso_organization: signInMethod === 'matching' ? workosOrganizationId : 'org_other' }
        : {}),
    });
    const [parent] = await db
      .insert(organizations)
      .values({
        name: 'Parent',
        sso_domain: domain,
        external_org_id: workosOrganizationId,
        require_seats: false,
      })
      .returning();
    const [child] = await db
      .insert(organizations)
      .values({
        name: 'Child',
        parent_organization_id: parent.id,
        require_seats: false,
      })
      .returning();
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: user.id,
      role: 'owner',
    });
    const post = (
      authorization?: string,
      childId = child.id,
      body: BodyInit = JSON.stringify({ scope })
    ) => {
      const headers = new Headers({ origin: APP, cookie });
      if (authorization !== undefined) headers.set('authorization', authorization);
      mockHeaders.mockResolvedValue(headers);
      return mintOrganizationToken(
        new NextRequest(`${APP}/api/organizations/${childId}/user-tokens`, {
          method: 'POST',
          headers,
          body,
          duplex: 'half',
        }),
        { params: Promise.resolve({ id: childId }) }
      );
    };
    const audit = () =>
      db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, child.id));
    const enableMint = () => {
      const [live] = uts.sessions.values();
      const now = Math.floor(Date.now() / 1000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const claims = {
        iss: uts.issuer,
        sub: user.id,
        sid: live.session_id,
        jti: crypto.randomUUID(),
        aud: 'kilo-api',
        env: 'development',
        client_id: 'kilo-web',
        scope,
        org: child.id,
        iat: now,
        exp: now + 600,
      };
      const token = `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode(claims)}.fixture`;
      uts.failNext(UTS_BROWSER_SESSION_TOKEN_PATH, 200, {
        access_token: token,
        token_type: 'Bearer',
        expires_in: 600,
        scope,
        session_deadline: live.idle_expires_at,
      });
      return token;
    };
    const mintCalls = () =>
      jest
        .mocked(globalThis.fetch)
        .mock.calls.filter(([url]) => url === `${uts.issuer}${UTS_BROWSER_SESSION_TOKEN_PATH}`);
    return { user, child, parent, post, audit, enableMint, mintCalls };
  }

  test('mints for the child after SSO and refuses the next request after parent removal', async () => {
    const { child, parent, post, enableMint, mintCalls, audit } = await fixture();
    const token = enableMint();
    const issued = await post();
    expect(issued.status).toBe(200);
    const { token: returned, ...body } = await issued.json();
    expect(body).toMatchObject({ scope, organizationId: child.id });
    expect(returned === token).toBe(true);
    const [[, init]] = mintCalls();
    expect(init?.body).toBeInstanceOf(URLSearchParams);
    if (!(init?.body instanceof URLSearchParams)) throw new Error('expected a form body');
    expect(init.body.get('org')).toBe(child.id);
    expect(JSON.parse(init.body.get('inherited_membership') ?? 'null')).toEqual({
      source: 'inherited',
      role: 'owner',
    });

    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, parent.id));
    const denied = await post();
    expect(denied.status).toBe(404);
    expect(await denied.json()).not.toHaveProperty('token');
    expect(mintCalls()).toHaveLength(1);
    expect(await audit()).toHaveLength(1);
  });

  test('refuses when parent membership is removed before the request body completes', async () => {
    const { parent, post, enableMint, mintCalls, audit } = await fixture();
    const reading = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          reading.resolve();
          await complete.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ scope })));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    enableMint();
    const pending = post(undefined, undefined, body);
    try {
      await reading.promise;
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, parent.id));
    } finally {
      complete.resolve();
    }

    const denied = await pending;
    expect(denied.status).toBe(404);
    expect(await denied.json()).not.toHaveProperty('token');
    expect(mintCalls()).toEqual([]);
    expect(await audit()).toEqual([]);
  });

  test.each([false, true])(
    'refuses a non-SSO session under the parent policy (matching account domain: %s)',
    async accountDomainMatchesParent => {
      const { post, mintCalls, audit } = await fixture({
        signIn: 'email',
        accountDomainMatchesParent,
      });
      const denied = await post();
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'sso_required' });
      expect(mintCalls()).toEqual([]);
      expect(await audit()).toEqual([]);
    }
  );

  test.each(['different', 'missing'] as const)(
    'refuses SSO with %s organization provenance under the parent policy',
    async signIn => {
      const { post, mintCalls, audit } = await fixture({ signIn });
      const denied = await post();
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'sso_required' });
      expect(mintCalls()).toEqual([]);
      expect(await audit()).toEqual([]);
    }
  );

  test('does not pair membership from the old parent with the new parent’s SSO policy', async () => {
    const { child, post, mintCalls } = await fixture({ signIn: 'email' });
    const [newParent] = await db.insert(organizations).values({ name: 'New parent' }).returning();
    mockBeforeOrganizationSsoRead.mockImplementationOnce(async () => {
      await db
        .update(organizations)
        .set({ parent_organization_id: newParent.id })
        .where(eq(organizations.id, child.id));
    });
    const before = await post();
    expect(await before.json()).toEqual({ error: 'sso_required' });
    expect((await post()).status).toBe(404);
    expect(mintCalls()).toEqual([]);
  });

  test.each([
    ['admin', { source: 'inherited', role: 'owner' }],
    ['owner', null],
  ] as const)(
    'uses the parent owner role, preferring the direct row on a tie (%s)',
    async (role, assertion) => {
      const { child, user, post, enableMint, mintCalls } = await fixture();
      await db.insert(organization_memberships).values({
        organization_id: child.id,
        kilo_user_id: user.id,
        role,
      });
      enableMint();
      expect((await post(undefined, child.id.toUpperCase())).status).toBe(200);
      const [[, init]] = mintCalls();
      if (!(init?.body instanceof URLSearchParams)) throw new Error('expected a form body');
      expect(JSON.parse(init.body.get('inherited_membership') ?? 'null')).toEqual(assertion);
    }
  );

  test('refuses a browser session whose account pepper rotated before the mint', async () => {
    const { user, post, mintCalls, audit } = await fixture();
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: crypto.randomUUID() })
      .where(eq(kilocode_users.id, user.id));
    const denied = await post();
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: 'uts_session_stale' });
    expect(mintCalls()).toEqual([]);
    expect(await audit()).toEqual([]);
  });

  test('a PAT cannot enter the browser mint even beside an eligible SSO session', async () => {
    const { child, post, enableMint, mintCalls, audit } = await fixture();
    const denied = await post(`Bearer kilo_pat_${'A'.repeat(49)}`);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'bearer_not_supported' });
    expect(mintCalls()).toEqual([]);
    expect(await audit()).toEqual([]);

    const token = enableMint();
    const allowed = await post();
    const { token: returned, ...body } = await allowed.json();
    expect(body).toMatchObject({ organizationId: child.id });
    expect(returned === token).toBe(true);
  });
});
