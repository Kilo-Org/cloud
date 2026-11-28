const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockNextAuthHttpHandler = jest.fn<Promise<Response>, [NextRequest, unknown]>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@/lib/user/next-auth-options', () => ({
  nextAuthHttpHandler: (...args: [NextRequest, unknown]) => mockNextAuthHttpHandler(...args),
}));

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies';
import type { ReadonlyRequestCookies } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { encode } from 'next-auth/jwt';
import { NEXTAUTH_SECRET } from '@kilocode/web-shared/lib/config.server';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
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
import { POST as revoke } from '../revoke-web-session/route';
import { GET as nextAuthGet, POST as nextAuthPost } from '../[...nextauth]/route';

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

/** The start route, a fake UTS sign-in, and the callback; the browser's cookies afterwards. */
async function signIn(userId: string) {
  const started = start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`));
  const transaction = firstPair(started.headers.getSetCookie()[0]);
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const location = new URL(started.headers.get('Location') ?? '');
  const code = uts.issueCode(
    userId,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url')
  );
  const query = new URLSearchParams({
    code,
    state: location.searchParams.get('state') ?? '',
    iss: uts.issuer,
  });
  const completed = await callback(
    new NextRequest(`${REDIRECT_URI}?${query}`, {
      headers: { cookie: transaction, 'sec-fetch-site': 'cross-site' },
    })
  );
  return { started, completed, transaction };
}

describe('UTS browser session routes', () => {
  test('every route is absent while the switch is off', async () => {
    delete process.env.UTS_BROWSER_SESSIONS;
    expect(start(navigation(`${APP}/api/auth/uts/start`)).status).toBe(404);
    expect((await callback(new NextRequest(`${REDIRECT_URI}?code=x&state=y`))).status).toBe(404);
    expect((await session()).status).toBe(404);
    expect((await end(new Request(`${APP}/api/auth/uts/end`, { method: 'POST' }))).status).toBe(
      404
    );
  });

  test('start redirects to the UTS authorization endpoint with the fixed callback', () => {
    const response = start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`));
    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:8800/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^kilo-web-tx=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/
    );
  });

  test('start refuses another origin and a navigation from another site', () => {
    expect(start(navigation('http://localhost:4000/api/auth/uts/start')).status).toBe(403);
    expect(
      start(navigation(`${APP}/api/auth/uts/start`, { 'sec-fetch-site': 'cross-site' })).status
    ).toBe(403);
  });

  test('the callback sets the session cookie and returns to the page; a forged state does not', async () => {
    const user = await insertTestUser();
    const { completed, transaction } = await signIn(user.id);
    expect(completed.status).toBe(303);
    expect(completed.headers.get('Location')).toBe(`${APP}/profile`);
    const cookies = completed.headers.getSetCookie();
    expect(cookies.map(value => value.split('=')[0])).toEqual(['kilo-web-session', 'kilo-web-tx']);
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

  test('the session route reports the session without its handle, id or token', async () => {
    const user = await insertTestUser();
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await session();
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'signed_in',
      family: 'uts',
      session: { kiloUserId: user.id, isAdmin: false, user: { id: user.id } },
    });
    expect(Object.keys(body).sort()).toEqual(['family', 'session', 'status']);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(cookie.split('=')[1].split('.')[0]);
    for (const value of uts.sessions.values()) expect(serialized).not.toContain(value.session_id);
  });

  test('a session UTS reads as ended keeps every cookie for an explicit end; no account answers', async () => {
    const user = await insertTestUser();
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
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

  test('a UTS cookie with no well-formed handle answers ended, writes no cookie and never asks UTS', async () => {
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

  test.each([
    ['two values with no well-formed handle', false],
    ['a live handle beside another value', true],
  ])(
    'an ambiguous UTS cookie (%s) answers ended, writes no cookie and never asks UTS',
    async (_, withLiveHandle) => {
      const first = withLiveHandle
        ? firstPair((await signIn((await insertTestUser()).id)).completed.headers.getSetCookie()[0])
        : 'kilo-web-session=garbage';
      mockHeaders.mockResolvedValue(
        new Headers({
          cookie: `${first}; kilo-web-session=other; next-auth.session-token=other-account`,
        })
      );
      const calls = uts.calls.length;

      const response = await session();
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ status: 'ended' });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(uts.calls.slice(calls)).toEqual([]);
      expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    }
  );

  test('a status read with no session cookie answers signed_out and writes no cookie', async () => {
    browserSends(null);

    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('a delayed status read of a signed-out NextAuth session writes no cookie a newer sign-in set', async () => {
    const user = await insertTestUser();
    const token = await encode({
      token: {
        sub: user.id,
        kiloUserId: user.id,
        webSessionPepper: await readWebSessionPepper(user.id),
      },
      secret: NEXTAUTH_SECRET,
    });
    browserSends(`next-auth.session-token=${token}`);
    const live = await session();
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({
      status: 'signed_in',
      family: 'nextauth',
      session: { kiloUserId: user.id },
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
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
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

  test('end refuses another origin, then ends the UTS session and clears the cookie', async () => {
    const user = await insertTestUser();
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
    const post = (headers: Record<string, string>) =>
      end(
        new Request(`${APP}/api/auth/uts/end`, {
          method: 'POST',
          headers: { cookie, host: 'localhost:3000', ...headers },
        })
      );

    expect((await post({})).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);

    const ended = await post({ origin: APP });
    expect(ended.status).toBe(200);
    expect(ended.headers.getSetCookie()[0]).toMatch(/^kilo-web-session=; .*Max-Age=0/);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);

    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const after = await session();
    expect(after.status).toBe(401);
    expect(await after.json()).toEqual({ status: 'ended' });
    expect(after.headers.getSetCookie()).toEqual([]);
  });

  test('end refuses another scheme or origin with no end, cookie or audit event', async () => {
    const user = await insertTestUser();
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    try {
      const post = (url: string, headers: Record<string, string>) =>
        end(new Request(url, { method: 'POST', headers: { cookie, ...headers } }));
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
      const ended = await post('http://0.0.0.0:3000/api/auth/uts/end', {
        host: 'localhost:3000',
        'x-forwarded-host': 'localhost:3000',
        'x-forwarded-proto': 'http',
        'sec-fetch-site': 'same-origin',
      });
      expect(ended.status).toBe(200);
      expect(ended.headers.getSetCookie().map(firstPair)).toEqual(['kilo-web-session=']);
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
    const { completed } = await signIn(user.id);
    const cookie = firstPair(completed.headers.getSetCookie()[0]);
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
    const { completed } = await signIn(user.id);
    const utsSession = firstPair(completed.headers.getSetCookie()[0]);
    const cookie = `${utsSession}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const post = (route: (request: Request) => Promise<Response>, path: string) =>
      route(
        new Request(`${APP}${path}`, {
          method: 'POST',
          headers: { cookie, host: 'localhost:3000', origin: APP },
        })
      );

    // The sidebar sign-out: the revocation rotates the pepper, then UTS cannot confirm the end.
    expect((await post(revoke, '/api/auth/revoke-web-session')).status).toBe(200);
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await post(end, '/api/auth/uts/end');
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.get('Retry-After')).toBe('7');
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    // A status read in between: no identity and no NextAuth session in its place; it ends
    // nothing at UTS and the cookie that names the session UTS still holds stays.
    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    // After the outage the explicit retry reaches UTS, which confirms the end; only then are both
    // families cleared.
    expect((await post(revoke, '/api/auth/revoke-web-session')).status).toBe(200);
    const retried = await post(end, '/api/auth/uts/end');
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
    expect(retried.headers.getSetCookie().map(firstPair)).toEqual([
      'kilo-web-session=',
      'next-auth.session-token=',
    ]);
  });

  test('an end UTS committed but answered 503 is asked again after a status read reads it ended', async () => {
    const END_PATH = '/account/browser-sessions/end';
    const endCalls = () => uts.calls.filter(call => call.path === END_PATH);
    const user = await insertTestUser();
    const { completed } = await signIn(user.id);
    const utsSession = firstPair(completed.headers.getSetCookie()[0]);
    const cookie = `${utsSession}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const postEnd = () =>
      end(
        new Request(`${APP}/api/auth/uts/end`, {
          method: 'POST',
          headers: { cookie, host: 'localhost:3000', origin: APP },
        })
      );

    // UTS commits the end, then cannot publish its feed entry and answers 503.
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(END_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const unfinished = await postEnd();
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.getSetCookie()).toEqual([]);

    // The status read now gets `invalid_session`: still no identity and no NextAuth session in its
    // place, and the handle stays, because only another end asks UTS to publish.
    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect(endCalls().map(call => call.status)).toEqual([503]);

    // The explicit retry reaches UTS; only its confirmed answer expires both families.
    const retried = await postEnd();
    expect(retried.status).toBe(200);
    expect(endCalls().map(call => call.status)).toEqual([503, 200]);
    expect(retried.headers.getSetCookie().map(firstPair)).toEqual([
      'kilo-web-session=',
      'next-auth.session-token=',
    ]);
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
    const { completed } = await signIn(user.id);
    return { user, cookie: firstPair(completed.headers.getSetCookie()[0]) };
  }

  test('a UTS session UTS reads as ended is ended there again before its cookie is cleared', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;

    const response = await completeNextAuthSignIn(cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(`${APP}/users/after-sign-in`);
    expect(response.headers.getSetCookie().map(firstPair)).toEqual([
      'next-auth.session-token=new-session',
      'next-auth.state=',
      'kilo-web-session=',
    ]);
    expect(uts.calls.filter(call => call.path === '/account/browser-sessions/end')).toEqual([
      { path: '/account/browser-sessions/end', status: 200 },
    ]);
  });

  test('a UTS session read as ended whose repeated end UTS cannot confirm withholds the sign-in', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.getSetCookie().map(firstPair)).toEqual(['next-auth.state=']);
  });

  test('a UTS cookie with no well-formed handle is cleared without UTS', async () => {
    const response = await completeNextAuthSignIn('kilo-web-session=garbage');
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().map(firstPair)).toEqual([
      'next-auth.session-token=new-session',
      'next-auth.state=',
      'kilo-web-session=',
    ]);
    expect(uts.calls).toEqual([]);
  });

  test('a UTS session the app no longer admits is ended at UTS before its cookie is cleared', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);

    const response = await completeNextAuthSignIn(cookie);
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().map(firstPair)).toEqual([
      'next-auth.session-token=new-session',
      'next-auth.state=',
      'kilo-web-session=',
    ]);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
  });

  test('a UTS session that still admits the browser keeps answering, untouched', async () => {
    const { cookie } = await utsCookie();

    const response = await completeNextAuthSignIn(cookie);
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().map(firstPair)).toEqual([
      'next-auth.session-token=new-session',
      'next-auth.state=',
    ]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('an end UTS did not confirm withholds the new session and keeps every cookie', async () => {
    const { user, cookie } = await utsCookie();
    await revokeWebSessions(user.id);
    uts.failNext(
      '/account/browser-sessions/end',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );

    const response = await completeNextAuthSignIn(cookie);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.getSetCookie().map(firstPair)).toEqual(['next-auth.state=']);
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

    const response = await completeNextAuthSignIn(cookie, { json: true });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(await response.json()).toEqual({
      url: `${APP}/users/sign_in?error=SIGN-IN-UNFINISHED`,
    });
    expect(response.headers.getSetCookie().map(firstPair)).toEqual(['next-auth.state=']);
  });

  test('a NextAuth answer that issues no session reaches UTS not at all', async () => {
    const { cookie } = await utsCookie();
    for (const value of uts.sessions.values()) value.ended = true;
    const calls = jest.mocked(globalThis.fetch).mock.calls.length;

    const response = await completeNextAuthSignIn(cookie, {
      setCookies: ['next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'],
    });
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().map(firstPair)).toEqual(['next-auth.session-token=']);
    expect(jest.mocked(globalThis.fetch).mock.calls).toHaveLength(calls);
  });
});
