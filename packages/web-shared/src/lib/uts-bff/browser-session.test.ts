import type * as UtsContracts from '@kilocode/uts-contracts';

jest.mock('@kilocode/uts-contracts', () => {
  const actual = jest.requireActual<typeof UtsContracts>('@kilocode/uts-contracts');
  return {
    ...actual,
    get UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS() {
      return mockEmailChallengeLifetime.seconds ?? actual.UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS;
    },
  };
});

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  audienceOfScope,
  UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { jwtVerify, SignJWT } from 'jose';
import {
  createFakeUts,
  fixtureBrowserMintClaims,
  generateKiloWebTestKey,
  type FakeUts,
  type KiloWebTestKey,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { browserSessionPepperBinding, bumpBrowserSessionReadEpoch } from './browser-session-config';
import type { BrowserSession } from './kilo-web-client';
import {
  BROWSER_SESSION_READ_STALE_MAX_AGE_MS,
  BROWSER_SESSION_READ_REUSE_MS,
  browserResetResponse,
  browserSessionResponse,
  browserSessionSetup,
  completeBrowserSignIn,
  countedIssuerRefusalWarningsForTest,
  endBrowserSession,
  isAppOriginSubmission,
  isBrowserSessionTouchDue,
  mintFromRequestSession,
  readBrowserSession,
  readBrowserSessionForRequest,
  resetBrowserSessionReadCacheForTest,
  retiredNextAuthSessionCookies,
  safeReturnPath,
  startBrowserRecovery,
  startBrowserSignIn,
  touchBrowserSession,
  type BrowserSessionSetup,
  type MintFromRequestSessionInput,
} from './browser-session';

const mockEmailChallengeLifetime: { seconds: number | undefined } = { seconds: undefined };
const REDIRECT_URI = 'http://localhost:3000/api/auth/uts/callback';
const SUBJECT = 'user-1';

let key: KiloWebTestKey;
let uts: FakeUts;
let setup: BrowserSessionSetup;
let clock: number;

const admitAll = (session: BrowserSession) =>
  Promise.resolve({ decision: 'admit' as const, userId: session.subject, pepper: 'pepper-1' });

beforeEach(async () => {
  resetBrowserSessionReadCacheForTest();
  clock = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  const configured = browserSessionSetup({ UTS_KILO_WEB_CLIENT_KEY: key.privateJwk }, uts.fetch);
  if (configured === null) throw new Error('expected a development setup');
  setup = configured;
});

afterEach(() => {
  mockEmailChallengeLifetime.seconds = undefined;
  jest.restoreAllMocks();
});

/** `name=value` of a Set-Cookie header, and its attributes. */
function parseSetCookie(header: string) {
  const [pair, ...attributes] = header.split('; ');
  const index = pair.indexOf('=');
  return { name: pair.slice(0, index), value: pair.slice(index + 1), attributes };
}

type Pending = { cookieHeader: string; state: string; verifier: string };

function start(returnTo: string | null = '/profile') {
  return pendingOf(startBrowserSignIn(setup, returnTo));
}

function pendingOf({
  location,
  setCookie,
}: {
  location: string;
  setCookie: string;
}): Pending & { location: URL } {
  const { name, value } = parseSetCookie(setCookie);
  const transaction = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
    state: string;
    verifier: string;
  };
  return {
    location: new URL(location),
    cookieHeader: `${name}=${value}`,
    state: transaction.state,
    verifier: transaction.verifier,
  };
}

function callbackUrl(params: Record<string, string>, path = '/api/auth/uts/callback'): string {
  return `http://localhost:3000${path}?${new URLSearchParams(params)}`;
}

/** The callback request a browser sends to `requestUrl` with its cookies. */
function callbackRequest(input: { requestUrl: string; cookieHeader: string }): Request {
  return new Request(input.requestUrl, { headers: { cookie: input.cookieHeader } });
}

/**
 * A setup whose issuer answers wait for the test to release them, so a read can be held in flight
 * while the clock moves or the session ends.
 */
function gatedSetup() {
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => {
    markReached = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const waitForGate = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await uts.fetch(input, init);
    markReached();
    await gate;
    return response;
  }) as typeof fetch;
  const configured = browserSessionSetup({ UTS_KILO_WEB_CLIENT_KEY: key.privateJwk }, waitForGate);
  if (configured === null) throw new Error('expected a development setup');
  return { setup: configured, reached, release };
}

function productionSetup(): BrowserSessionSetup {
  const configured = browserSessionSetup({
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  if (configured === null) throw new Error('expected a production setup');
  return { ...configured, issuer: setup.issuer, client: setup.client };
}

function codeFor(pending: Pending, subject = SUBJECT): string {
  const challenge = createHash('sha256').update(pending.verifier).digest('base64url');
  return uts.issueCode(subject, REDIRECT_URI, challenge);
}

async function signIn(subject = SUBJECT, cookieHeader = '') {
  const pending = start();
  const outcome = await completeBrowserSignIn(
    setup,
    callbackRequest({
      requestUrl: callbackUrl({
        code: codeFor(pending, subject),
        state: pending.state,
        iss: uts.issuer,
      }),
      cookieHeader: [pending.cookieHeader, cookieHeader].filter(Boolean).join('; '),
    }),
    admitAll
  );
  if (outcome.kind !== 'signed_in') throw new Error(`expected signed_in, got ${outcome.kind}`);
  const session = {
    name: setup.cookies.session,
    value: outcome.credential,
  };
  return { outcome, sessionCookie: `${session.name}=${session.value}`, session, pending };
}

describe('setup', () => {
  test('uses the registered callback and the issuer of each environment, nothing unregistered', () => {
    expect(setup).toMatchObject({
      environment: 'development',
      issuer: 'http://localhost:8800',
      redirectUri: REDIRECT_URI,
      appOrigin: 'http://localhost:3000',
    });
    const production = browserSessionSetup({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    expect(production).toMatchObject({
      issuer: 'https://uts.kiloapps.io',
      redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
      appOrigin: 'https://app.kilo.ai',
    });
    expect(
      browserSessionSetup({
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'staging',
      })
    ).toBeNull();
    expect(
      browserSessionSetup({
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      })
    ).toBeNull();
    expect(browserSessionSetup({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' })).toBeNull();
    expect(browserSessionSetup({ VERCEL: '1', VERCEL_ENV: 'production' })).toBeNull();
  });

  test('development accepts a loopback APP_URL_OVERRIDE on localhost or 127.0.0.1 only', () => {
    const runtime = { UTS_KILO_WEB_CLIENT_KEY: key.privateJwk };
    for (const origin of ['http://localhost:3123', 'http://127.0.0.1:3123']) {
      expect(
        browserSessionSetup({ ...runtime, APP_URL_OVERRIDE: origin }, uts.fetch)
      ).toMatchObject({
        redirectUri: `${origin}/api/auth/uts/callback`,
        appOrigin: origin,
      });
    }
    for (const override of [
      'https://localhost:3123',
      'http://evil.example:3123',
      'http://0.0.0.0:3123',
    ]) {
      expect(browserSessionSetup({ ...runtime, APP_URL_OVERRIDE: override }, uts.fetch)).toBeNull();
    }
  });
});

describe('safeReturnPath', () => {
  test.each([
    ['/profile', '/profile'],
    ['/cloud/sessions/abc?at=12', '/cloud/sessions/abc?at=12'],
    ['//evil.example', null],
    ['/\\evil.example', null],
    ['https://evil.example/', null],
    ['/api/auth/uts/end', null],
    ['/API/x', null],
    ['/a/../api/x', null],
    ['/a%2F..', null],
    ['/a#fragment', null],
  ])('%s -> %s', (candidate, expected) => {
    expect(safeReturnPath(candidate)).toBe(expected);
  });

  test('accepts up to 2048 characters and rejects 2049', () => {
    const prefix = '/a?b=';
    const atLimit = prefix + 'x'.repeat(2048 - prefix.length);
    const overLimit = prefix + 'x'.repeat(2049 - prefix.length);
    expect(atLimit).toHaveLength(2048);
    expect(overLimit).toHaveLength(2049);
    expect(safeReturnPath(atLimit)).toBe(atLimit);
    expect(safeReturnPath(overLimit)).toBeNull();
  });
});

describe('startBrowserSignIn', () => {
  test('sends exactly the kilo-web authorization request with PKCE S256', () => {
    const pending = start();
    expect(`${pending.location.origin}${pending.location.pathname}`).toBe(
      'http://localhost:8800/authorize'
    );
    expect(Object.fromEntries(pending.location.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'kilo-web',
      redirect_uri: REDIRECT_URI,
      dev_handoff: 'signin',
      scope: 'uts:browser-session.read',
      resource: 'http://localhost:8800',
      state: pending.state,
      code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    expect(pending.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pending.state).not.toBe(pending.verifier);
  });

  test("carries an IdP-initiated sign-in's connection as connection_id", () => {
    const connection = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
    const pending = startBrowserSignIn(setup, null, undefined, connection);
    expect(new URL(pending.location).searchParams.get('connection_id')).toBe(connection);
    // Every other start names no connection, so UTS selects as it always does.
    expect(
      new URL(startBrowserSignIn(setup, null).location).searchParams.has('connection_id')
    ).toBe(false);
  });

  test('carries the sign-up mode into the authorize query only with the option', async () => {
    expect(
      new URL(
        startBrowserSignIn(setup, '/profile', undefined, null, 'signup').location
      ).searchParams.get('mode')
    ).toBe('signup');
    expect(new URL(startBrowserSignIn(setup, '/profile').location).searchParams.has('mode')).toBe(
      false
    );
    const recovered = await startBrowserRecovery(setup, '/profile', undefined, 'signup');
    if (recovered === null) throw new Error('expected a recovery start');
    expect(new URL(recovered.location).searchParams.get('mode')).toBe('signup');
  });

  test('the transaction cookie is HTTP-only, Lax, 10 minutes; __Host- and Secure when deployed', () => {
    clock = 1_700_000_000_000;
    const startedAtSeconds = Math.floor(clock / 1000);
    const transactionExp = (value: string) =>
      (JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { exp: number }).exp;
    const { setCookie, location } = startBrowserSignIn(setup, '/profile');
    const parsed = parseSetCookie(setCookie);
    expect(parsed).toMatchObject({
      name: `kilo-web-tx-${new URL(location).searchParams.get('state')}`,
      attributes: [
        'Path=/',
        `Max-Age=${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS}`,
        'HttpOnly',
        'SameSite=Lax',
      ],
    });
    expect(transactionExp(parsed.value)).toBe(
      startedAtSeconds + UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS
    );
    const production = browserSessionSetup({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    if (production === null) throw new Error('expected a production setup');
    const deployed = startBrowserSignIn(production, null);
    const deployedParsed = parseSetCookie(deployed.setCookie);
    expect(deployedParsed).toMatchObject({
      name: `__Host-kilo-web-tx-${new URL(deployed.location).searchParams.get('state')}`,
      attributes: [
        'Path=/',
        `Max-Age=${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS}`,
        'HttpOnly',
        'Secure',
        'SameSite=Lax',
      ],
    });
    expect(transactionExp(deployedParsed.value)).toBe(
      startedAtSeconds + UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS
    );

    mockEmailChallengeLifetime.seconds = 1234;
    const overridden = startBrowserSignIn(setup, '/profile');
    const overriddenParsed = parseSetCookie(overridden.setCookie);
    expect(overriddenParsed.attributes).toContain('Max-Age=1234');
    expect(transactionExp(overriddenParsed.value)).toBe(startedAtSeconds + 1234);
  });

  test('an unsafe return path returns to /', async () => {
    const pending = start('//evil.example/x');
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: pending.cookieHeader,
      }),
      admitAll
    );
    expect(outcome).toMatchObject({ kind: 'signed_in', location: 'http://localhost:3000/' });
  });
});

describe('completeBrowserSignIn', () => {
  test('a recent-sign-in callback cannot replace the session with another account', async () => {
    const prior = await signIn();
    const signed = await startBrowserRecovery(setup, '/profile');
    if (signed === null) throw new Error('expected a signed recovery start');
    const pending = pendingOf(signed);
    const proof = pending.location.searchParams.get('recovery_request');
    if (proof === null) throw new Error('expected a recovery request object');
    const checked = await jwtVerify(proof, key.publicKey, {
      audience: `${uts.issuer}/authorize`,
      issuer: 'kilo-web',
    });
    expect(checked.protectedHeader.typ).toBe('kilo-web-recovery+jwt');
    expect(checked.payload).toMatchObject({
      sub: 'kilo-web',
      state: pending.state,
      code_challenge: pending.location.searchParams.get('code_challenge'),
      fresh_after: expect.any(Number),
    });
    expect(pending.location.searchParams.has('fresh_after')).toBe(false);
    expect(pending.location.searchParams.has('login_hint')).toBe(false);
    expect(JSON.stringify(checked.payload)).not.toContain(SUBJECT);
    const endSession = jest.spyOn(setup.client, 'endSession');
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({
          code: codeFor(pending, 'different-account'),
          state: pending.state,
          iss: uts.issuer,
        }),
        cookieHeader: `${pending.cookieHeader}; ${prior.sessionCookie}`,
      }),
      admitAll,
      async () => ({
        kind: 'ready',
        priorCookieHeader: prior.sessionCookie,
        scoped: true,
        reauthSubject: SUBJECT,
      })
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      code: 'reauth_not_confirmed',
      userId: SUBJECT,
    });
    // The other account's fresh session ends at once; only the prior session stays live.
    expect(endSession).toHaveBeenCalledTimes(1);
    expect((await readBrowserSession(setup, prior.sessionCookie)).status).toBe('active');
  });

  test('a reauth defers the prior end, so a failed publication leaves the old session usable', async () => {
    const prior = await signIn();
    const signed = await startBrowserRecovery(setup, '/profile');
    if (signed === null) throw new Error('expected a signed recovery start');
    const pending = pendingOf(signed);
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: `${pending.cookieHeader}; ${prior.sessionCookie}`,
      }),
      admitAll,
      async () => ({
        kind: 'ready',
        priorCookieHeader: prior.sessionCookie,
        scoped: true,
        reauthSubject: SUBJECT,
      })
    );
    expect(outcome.kind).toBe('signed_in');
    if (outcome.kind !== 'signed_in') throw new Error('expected signed_in');
    const priorHandle = parseSetCookie(prior.sessionCookie).value.split('.')[0];
    expect(outcome.priorHandlesToEnd).toEqual([priorHandle]);
    // Publication has not happened yet; the old session is still the live one.
    expect((await readBrowserSession(setup, prior.sessionCookie)).status).toBe('active');
  });

  test('names at most eight distinct prior handles, however often the cookie repeats', async () => {
    const binding = browserSessionPepperBinding('pepper-1');
    const handles = Array.from({ length: 10 }, (_, index) =>
      String.fromCharCode(65 + index).repeat(43)
    );
    const repeated = [...handles, ...handles]
      .map(handle => `${setup.cookies.session}=${handle}.${binding}`)
      .join('; ');
    const { outcome } = await signIn(SUBJECT, repeated);
    expect(outcome.priorHandlesToEnd).toEqual(handles.slice(0, 8));
  });

  test('exchanges the code and returns the session credential to publish with cleanup cookies only', async () => {
    const { outcome, session, pending } = await signIn();
    expect(outcome.location).toBe('http://localhost:3000/profile');
    expect(outcome.userId).toBe(SUBJECT);
    const [handle, binding] = session.value.split('.');
    expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(binding).toBe(browserSessionPepperBinding('pepper-1'));
    expect(setup.cookies.session).toBe('kilo-web-session');
    expect(Date.parse(outcome.expiresAt)).toBeGreaterThan(
      Date.now() + 30 * 24 * 3600 * 1000 - 60_000
    );
    expect(parseSetCookie(outcome.setCookies[0])).toMatchObject({
      name: `kilo-web-tx-${pending.state}`,
      value: '',
      attributes: expect.arrayContaining(['Max-Age=0']),
    });
    expect(outcome.setCookies.join(' ')).not.toContain('at-');
    expect(outcome.setCookies.join(' ')).not.toContain(setup.cookies.session);
    expect(uts.calls).toEqual([{ path: '/token', status: 200 }]);
  });

  test('a callback without its transaction, with another state or issuer is refused before UTS', async () => {
    const pending = start();
    const code = codeFor(pending);
    const cases: Array<[Record<string, string>, string, string]> = [
      [{ code, state: pending.state, iss: uts.issuer }, '', 'no_transaction'],
      [{ code, state: 'x'.repeat(43), iss: uts.issuer }, pending.cookieHeader, 'no_transaction'],
      [{ code, state: pending.state }, pending.cookieHeader, 'issuer_mismatch'],
      [
        { code, state: pending.state, iss: 'https://uts.kiloapps.io' },
        pending.cookieHeader,
        'issuer_mismatch',
      ],
    ];
    for (const [params, cookieHeader, reason] of cases) {
      const outcome = await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: callbackUrl(params), cookieHeader }),
        admitAll
      );
      expect(outcome).toEqual({ kind: 'restart', reason, setCookies: [] });
    }
    expect(uts.calls).toEqual([]);
  });

  test.each(['older first', 'older last'])(
    'overlapping starts, %s, expire only their own attempt',
    async order => {
      const old = start('/old');
      const fresh = start('/fresh');
      const staleValue = Buffer.from(
        JSON.stringify({
          v: 1,
          state: old.state,
          verifier: old.verifier,
          return_to: '/old',
          exp: Math.floor(Date.now() / 1000) - 1,
        })
      ).toString('base64url');
      const stalePair = `kilo-web-tx-${old.state}=${staleValue}`;
      const jar = new Map<string, string>();
      for (const pair of order === 'older first'
        ? [stalePair, fresh.cookieHeader]
        : [fresh.cookieHeader, stalePair]) {
        jar.set(pair.split('=')[0], pair);
      }
      const finish = (pending: Pending) =>
        completeBrowserSignIn(
          setup,
          callbackRequest({
            requestUrl: callbackUrl({
              code: codeFor(pending),
              state: pending.state,
              iss: uts.issuer,
            }),
            cookieHeader: [...jar.values()].join('; '),
          }),
          admitAll
        );
      const expired = await finish(old);
      expect(expired).toMatchObject({ kind: 'restart', reason: 'transaction_expired' });
      expect(expired.setCookies.map(cookie => parseSetCookie(cookie).name)).toEqual([
        `kilo-web-tx-${old.state}`,
      ]);
      expect(uts.calls).toEqual([]);
      jar.delete(parseSetCookie(expired.setCookies[0]).name);
      expect(await finish(fresh)).toMatchObject({
        kind: 'signed_in',
        location: 'http://localhost:3000/fresh',
      });
      expect(uts.calls).toEqual([{ path: '/token', status: 200 }]);
    }
  );

  test('a repeated parameter, another path or two transaction cookies never reach UTS', async () => {
    const pending = start();
    const code = codeFor(pending);
    const repeated = `${callbackUrl({ code, state: pending.state, iss: uts.issuer })}&code=${code}`;
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: repeated, cookieHeader: pending.cookieHeader }),
        admitAll
      )
    ).toMatchObject({ kind: 'restart', reason: 'malformed_callback' });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({
          requestUrl: callbackUrl(
            { code, state: pending.state, iss: uts.issuer },
            '/api/auth/uts/other'
          ),
          cookieHeader: pending.cookieHeader,
        }),
        admitAll
      )
    ).toMatchObject({ kind: 'restart', reason: 'malformed_callback' });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({
          requestUrl: callbackUrl({ code, state: pending.state, iss: uts.issuer }),
          cookieHeader: `${pending.cookieHeader}; ${pending.cookieHeader}`,
        }),
        admitAll
      )
    ).toMatchObject({ kind: 'restart', reason: 'no_transaction' });
    expect(uts.calls).toEqual([]);
  });

  test('only the registered scheme, host and port complete a sign-in; others change nothing', async () => {
    const pending = start();
    const path = `/api/auth/uts/callback?${new URLSearchParams({
      code: codeFor(pending),
      state: pending.state,
      iss: uts.issuer,
    })}`;
    const refused: Array<[string, Record<string, string>]> = [
      [`https://localhost:3000${path}`, {}],
      [`http://127.0.0.1:3000${path}`, {}],
      [`http://localhost:3001${path}`, {}],
      // The URL names the app; a scheme or host signal names another origin.
      [`http://localhost:3000${path}`, { 'x-forwarded-proto': 'https' }],
      [`http://localhost:3000${path}`, { 'x-forwarded-host': 'evil.example' }],
      [`http://localhost:3000${path}`, { host: 'localhost:3001' }],
      // The development bind address needs a host signal naming the registered loopback host.
      [`http://0.0.0.0:3000${path}`, {}],
      [`http://0.0.0.0:3000${path}`, { host: '127.0.0.1:3000' }],
      [`http://0.0.0.0:3000${path}`, { host: 'localhost:3000', 'x-forwarded-proto': 'https' }],
      [`http://0.0.0.0:3001${path}`, { host: 'localhost:3000' }],
      // A matching host signal never replaces another origin in the URL.
      [
        `http://127.0.0.1:3000${path}`,
        { host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000' },
      ],
    ];
    for (const [url, headers] of refused) {
      const request = new Request(url, { headers: { cookie: pending.cookieHeader, ...headers } });
      expect(await completeBrowserSignIn(setup, request, admitAll)).toEqual({
        kind: 'restart',
        reason: 'malformed_callback',
        setCookies: [],
      });
    }
    expect(uts.calls).toEqual([]);

    // The unspent code still completes on the registered origin, as Next forwards it from a
    // server bound to another address (`0.0.0.0` in local development).
    const accepted = await completeBrowserSignIn(
      setup,
      new Request(`http://0.0.0.0:3000${path}`, {
        headers: {
          cookie: pending.cookieHeader,
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'localhost:3000',
        },
      }),
      admitAll
    );
    expect(accepted).toMatchObject({
      kind: 'signed_in',
      location: 'http://localhost:3000/profile',
    });
    expect(uts.calls).toEqual([{ path: '/token', status: 200 }]);
  });

  test('a deployment completes a sign-in only at its own HTTPS URL, whatever the signals say', async () => {
    const production = productionSetup();
    const { appOrigin, redirectUri } = production;
    const host = new URL(appOrigin).host;
    const pending = pendingOf(startBrowserSignIn(production, '/profile'));
    const code = uts.issueCode(
      SUBJECT,
      redirectUri,
      createHash('sha256').update(pending.verifier).digest('base64url')
    );
    const query = new URLSearchParams({ code, state: pending.state, iss: uts.issuer });
    const vercel = (origin: string, host: string, proto: string) =>
      new Request(`${origin}/api/auth/uts/callback?${query}`, {
        headers: {
          cookie: pending.cookieHeader,
          host,
          'x-forwarded-host': host,
          'x-forwarded-proto': proto,
        },
      });

    for (const request of [
      vercel(appOrigin, host, 'http'),
      vercel(appOrigin, 'cloud-git-main-kilocode.vercel.app', 'https'),
      // Another origin in the URL is refused even when every signal names the app.
      vercel('https://cloud-git-main-kilocode.vercel.app', host, 'https'),
      vercel(`http://${host}`, host, 'https'),
      vercel('https://0.0.0.0', host, 'https'),
    ]) {
      expect(await completeBrowserSignIn(production, request, admitAll)).toEqual({
        kind: 'restart',
        reason: 'malformed_callback',
        setCookies: [],
      });
    }
    expect(uts.calls).toEqual([]);
    expect(
      await completeBrowserSignIn(production, vercel(appOrigin, host, 'https'), admitAll)
    ).toMatchObject({ kind: 'signed_in', location: `${appOrigin}/profile` });
  });

  test('an end submission needs the app origin in its URL, its signals and its Origin', () => {
    const production = productionSetup();
    const { appOrigin } = production;
    const host = new URL(appOrigin).host;
    const signals = {
      host,
      'x-forwarded-host': host,
      'x-forwarded-proto': 'https',
      origin: appOrigin,
    };
    const post = (url: string, headers: Record<string, string>) =>
      isAppOriginSubmission(production, new Request(url, { method: 'POST', headers }));
    const END = '/api/auth/uts/end';
    expect(post(`${appOrigin}${END}`, signals)).toBe(true);
    expect(post(`https://cloud-git-main-kilocode.vercel.app${END}`, signals)).toBe(false);
    expect(post(`https://0.0.0.0${END}`, signals)).toBe(false);
    expect(post(`${appOrigin}${END}`, { ...signals, 'x-forwarded-proto': 'http' })).toBe(false);
    expect(post(`${appOrigin}${END}`, { ...signals, host: 'evil.example' })).toBe(false);
    expect(post(`${appOrigin}${END}`, { ...signals, origin: `http://${host}` })).toBe(false);
  });

  test('an expired transaction is cleared', async () => {
    const pending = start();
    const stale = Buffer.from(
      JSON.stringify({
        v: 1,
        state: pending.state,
        verifier: pending.verifier,
        return_to: '/',
        exp: Math.floor(Date.now() / 1000) - 1,
      })
    ).toString('base64url');
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: `kilo-web-tx-${pending.state}=${stale}`,
      }),
      admitAll
    );
    expect(outcome).toMatchObject({ kind: 'restart', reason: 'transaction_expired' });
    expect(outcome.setCookies).toHaveLength(1);
  });

  test('an authorization error ends the transaction without a session', async () => {
    const pending = start();
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ error: 'access_denied', state: pending.state, iss: uts.issuer }),
        cookieHeader: pending.cookieHeader,
      }),
      admitAll
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'authorization_refused',
      code: 'access_denied',
    });
    expect(outcome.setCookies.map(value => parseSetCookie(value).name)).toEqual([
      `kilo-web-tx-${pending.state}`,
    ]);
  });

  test('a UTS 503 keeps the transaction for a reload; the reload gets the same handle', async () => {
    const pending = start();
    const params = { code: codeFor(pending), state: pending.state, iss: uts.issuer };
    uts.failNext('/token', 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
        admitAll
      )
    ).toEqual({ kind: 'retry', reason: 'unavailable', retryAfterSeconds: 7, setCookies: [] });
    const first = await completeBrowserSignIn(
      setup,
      callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
      admitAll
    );
    const second = await completeBrowserSignIn(
      setup,
      callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
      admitAll
    );
    if (first.kind !== 'signed_in' || second.kind !== 'signed_in') throw new Error('expected both');
    expect(first.credential).toBe(second.credential);
  });

  test('a UTS held answer keeps the transaction and the same callback completes after the hold', async () => {
    const pending = start();
    const params = { code: codeFor(pending), state: pending.state, iss: uts.issuer };
    uts.failNext('/token', 503, { error: 'account_held' }, { 'Retry-After': '2' });
    const held = await completeBrowserSignIn(
      setup,
      callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
      admitAll
    );
    // A prepared hold is retryable and clears nothing: the browser keeps its transaction cookie,
    // and UTS kept the code it refused, so the same callback URL completes once the hold aborts.
    expect(held).toEqual({
      kind: 'retry',
      reason: 'account_held',
      retryAfterSeconds: 2,
      setCookies: [],
    });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
        admitAll
      )
    ).toMatchObject({ kind: 'signed_in', location: 'http://localhost:3000/profile' });
    expect(uts.calls.map(call => call.path)).toEqual(['/token', '/token']);
  });

  test('a refused code, a malformed answer and a refused client fail without a session', async () => {
    const pending = start();
    const params = { code: codeFor(pending), state: pending.state, iss: uts.issuer };
    uts.failNext('/token', 400, { error: 'invalid_grant', error_description: 'gone' });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
        admitAll
      )
    ).toMatchObject({ kind: 'failed', reason: 'exchange_failed', code: 'invalid_grant' });
    uts.failNext('/token', 200, { access_token: 'x' });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({ requestUrl: callbackUrl(params), cookieHeader: pending.cookieHeader }),
        admitAll
      )
    ).toMatchObject({ kind: 'failed', reason: 'exchange_failed', code: 'malformed_response' });

    const other = createFakeUts(await generateKiloWebTestKey());
    const wrongKey = browserSessionSetup({ UTS_KILO_WEB_CLIENT_KEY: key.privateJwk }, other.fetch);
    if (wrongKey === null) throw new Error('expected a setup');
    const pendingOther = start();
    const challenge = createHash('sha256').update(pendingOther.verifier).digest('base64url');
    expect(
      await completeBrowserSignIn(
        wrongKey,
        callbackRequest({
          requestUrl: callbackUrl({
            code: other.issueCode(SUBJECT, REDIRECT_URI, challenge),
            state: pendingOther.state,
            iss: other.issuer,
          }),
          cookieHeader: pendingOther.cookieHeader,
        }),
        admitAll
      )
    ).toMatchObject({ kind: 'failed', reason: 'exchange_failed', code: 'invalid_client' });
  });

  test('a refused account ends the new UTS session and sets no session cookie', async () => {
    const pending = start();
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: pending.cookieHeader,
      }),
      async () => ({ decision: 'refuse' as const, reason: 'account_blocked' as const })
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'account_refused',
      code: 'account_blocked',
    });
    const attemptName = parseSetCookie(pending.cookieHeader).name;
    expect(attemptName).toMatch(/^kilo-web-tx-[A-Za-z0-9_-]{43}$/);
    const cleared = outcome.setCookies.map(value => parseSetCookie(value));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ name: attemptName, value: '' });
    expect(cleared[0].attributes).toContain('Max-Age=0');
    expect([...uts.sessions.values()].every(session => session.ended)).toBe(true);
    expect(uts.calls.map(call => call.path)).toEqual(['/token', '/account/browser-sessions/end']);
  });

  test('a new sign-in defers the end of the session the browser held before', async () => {
    const first = await signIn();
    const second = await signIn(SUBJECT, first.sessionCookie);
    const [firstHandle] = first.session.value.split('.');
    expect(second.outcome.priorHandlesToEnd).toEqual([firstHandle]);
    expect(uts.sessions.get(firstHandle)?.ended).toBe(false);
    expect(uts.calls.map(call => call.path)).not.toContain('/account/browser-sessions/end');
    expect(second.session.value).not.toBe(first.session.value);
  });

  test('an unconfirmed end of a refused new session withholds all cookies', async () => {
    const pending = start();
    uts.failNext('/account/browser-sessions/end', 403, { error: 'invalid_client' });
    const outcome = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: pending.cookieHeader,
      }),
      async () => ({ decision: 'refuse' as const, reason: 'account_blocked' as const })
    );
    expect(outcome).toEqual({
      kind: 'retry',
      reason: 'session_end_unavailable',
      retryAfterSeconds: null,
      setCookies: [],
    });
  });

  test('an accepted sign-in retires every NextAuth session cookie of the browser', async () => {
    const nextAuth =
      '__Secure-next-auth.session-token=a; next-auth.session-token.0=b; next-auth.csrf-token=c';
    const { outcome } = await signIn(SUBJECT, nextAuth);
    const retired = outcome.setCookies.slice(1).map(parseSetCookie);
    expect(retired).toEqual([
      {
        name: '__Secure-next-auth.session-token',
        value: '',
        attributes: ['Path=/', 'Max-Age=0', 'HttpOnly', 'Secure', 'SameSite=Lax'],
      },
      {
        name: 'next-auth.session-token.0',
        value: '',
        attributes: ['Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'],
      },
    ]);
  });

  test('a failed or retried sign-in leaves the NextAuth cookies in place', async () => {
    const pending = start();
    uts.failNext('/token', 503, { error: 'temporarily_unavailable' });
    const retried = await completeBrowserSignIn(
      setup,
      callbackRequest({
        requestUrl: callbackUrl({ code: codeFor(pending), state: pending.state, iss: uts.issuer }),
        cookieHeader: `${pending.cookieHeader}; next-auth.session-token=a`,
      }),
      admitAll
    );
    expect(retried).toMatchObject({ kind: 'retry', setCookies: [] });
  });

  test('an oversized UTS answer is malformed and never read in full', async () => {
    const pending = start();
    uts.failNext('/token', 200, { padding: 'x'.repeat(20 * 1024) });
    expect(
      await completeBrowserSignIn(
        setup,
        callbackRequest({
          requestUrl: callbackUrl({
            code: codeFor(pending),
            state: pending.state,
            iss: uts.issuer,
          }),
          cookieHeader: pending.cookieHeader,
        }),
        admitAll
      )
    ).toMatchObject({ kind: 'failed', reason: 'exchange_failed', code: 'malformed_response' });
  });
});

describe('readBrowserSession, touch and end', () => {
  test('reads the live session; a malformed or duplicate cookie is ended, an outage unavailable', async () => {
    const { sessionCookie } = await signIn();
    const read = await readBrowserSession(setup, sessionCookie);
    expect(read).toMatchObject({ status: 'active', session: { subject: SUBJECT, amr: ['email'] } });

    uts.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      {
        'Retry-After': '9',
      }
    );
    expect(await readBrowserSession(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      retryAfterSeconds: 9,
    });
    expect(await readBrowserSession(setup, `${sessionCookie}; ${sessionCookie}`)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
    expect(await readBrowserSession(setup, 'kilo-web-session=not-a-handle')).toEqual({
      status: 'ended',
      wellFormedHandle: false,
    });
    expect(await readBrowserSession(setup, null)).toEqual({ status: 'absent' });
    expect(await readBrowserSession(setup, 'next-auth.session-token=a')).toEqual({
      status: 'absent',
    });

    expect(await endBrowserSession(setup, sessionCookie)).toMatchObject({ kind: 'ended' });
    expect(await readBrowserSession(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test('reads a session whose in-place step-up moved auth_time past issued_at', async () => {
    const { sessionCookie } = await signIn();
    const now = Math.floor(clock / 1000);
    for (const session of uts.sessions.values()) {
      session.issued_at = now - 3600;
      session.auth_time = now - 60;
      session.amr = ['email', 'passkey'];
    }
    expect(await readBrowserSession(setup, sessionCookie)).toMatchObject({
      status: 'active',
      session: {
        subject: SUBJECT,
        auth_time: now - 60,
        issued_at: now - 3600,
        amr: ['email', 'passkey'],
      },
    });
  });

  test('the idle clock is due only once the session was last seen 10 minutes ago', async () => {
    const { sessionCookie } = await signIn();
    const read = await readBrowserSession(setup, sessionCookie);
    if (read.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(read.session)).toBe(false);
    uts.ageIdle(11 * 60);
    const aged = await readBrowserSession(setup, sessionCookie);
    if (aged.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(aged.session)).toBe(true);
    expect(await touchBrowserSession(setup, aged.handle)).toEqual({ kind: 'touched' });
    expect(uts.touches()).toBe(1);
    await endBrowserSession(setup, sessionCookie);
    expect(await touchBrowserSession(setup, aged.handle)).toEqual({ kind: 'ended' });
  });

  test('end clears the UTS and NextAuth cookies only once UTS confirms; repeats safely', async () => {
    const { sessionCookie } = await signIn();
    const browser = `${sessionCookie}; next-auth.session-token=a`;
    uts.failNext('/account/browser-sessions/end', 503, { error: 'temporarily_unavailable' });
    expect(await endBrowserSession(setup, browser)).toMatchObject({ kind: 'retry' });
    const ended = await endBrowserSession(setup, browser);
    if (ended.kind !== 'ended') throw new Error('expected ended');
    expect(ended.setCookies.map(parseSetCookie)).toEqual([
      {
        name: 'kilo-web-session',
        value: '',
        attributes: ['Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'],
      },
      {
        name: 'next-auth.session-token',
        value: '',
        attributes: ['Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'],
      },
    ]);
    expect([...uts.sessions.values()].every(session => session.ended)).toBe(true);
    expect((await endBrowserSession(setup, browser)).kind).toBe('ended');
    expect(await endBrowserSession(setup, null)).toEqual({
      kind: 'ended',
      setCookies: [],
      othersEnded: true,
    });
  });

  test('confirms sign-out everywhere after a lost response only on a marked replay', async () => {
    const { sessionCookie } = await signIn();
    let attempts = 0;
    const configured = browserSessionSetup(
      { UTS_KILO_WEB_CLIENT_KEY: key.privateJwk },
      async (input, init) => {
        const response = await uts.fetch(input, init);
        if (input !== `${uts.issuer}/account/browser-sessions/end-all`) return response;
        attempts += 1;
        if (attempts === 1) return new Response(null, { status: 503 });
        if (attempts === 2) return response;
        return Response.json(
          { status: 'ended', ended: 0 },
          {
            headers: {
              'Cache-Control': 'no-store',
              [UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER]: '1',
            },
          }
        );
      }
    );
    if (configured === null) throw new Error('expected a development setup');

    expect(await endBrowserSession(configured, sessionCookie, true, 'all')).toMatchObject({
      kind: 'retry',
    });
    expect([...uts.sessions.values()].every(session => session.ended)).toBe(true);
    expect(await endBrowserSession(configured, sessionCookie, true, 'all')).toMatchObject({
      kind: 'ended',
      othersEnded: false,
    });
    expect(await endBrowserSession(configured, sessionCookie, true, 'all')).toMatchObject({
      kind: 'ended',
      othersEnded: true,
    });
  });

  test('a duplicate cookie ends every well-formed handle it names', async () => {
    const first = await signIn();
    const second = await signIn();
    const ended = await endBrowserSession(setup, `${first.sessionCookie}; ${second.sessionCookie}`);
    expect(ended.kind).toBe('ended');
    expect([...uts.sessions.values()].every(session => session.ended)).toBe(true);
  });

  test('only NextAuth session cookies the request sent are retired', () => {
    expect(retiredNextAuthSessionCookies('a=1; next-auth.callback-url=x')).toEqual([]);
    expect(retiredNextAuthSessionCookies(null)).toEqual([]);
  });
});

describe('readBrowserSessionForRequest', () => {
  const READ_PATH = '/account/browser-sessions/read';
  const readCalls = () => uts.calls.filter(call => call.path === READ_PATH).length;

  test('one issuer read answers a burst of 60, and the next window reads again', async () => {
    const { sessionCookie } = await signIn();
    const before = readCalls();
    const burst = await Promise.all(
      Array.from({ length: 60 }, () => readBrowserSessionForRequest(setup, sessionCookie))
    );
    expect(burst.every(read => read.status === 'active')).toBe(true);
    expect(readCalls() - before).toBe(1);

    clock += BROWSER_SESSION_READ_REUSE_MS - 1;
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    expect(readCalls() - before).toBe(1);

    clock += 1;
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    expect(readCalls() - before).toBe(2);
  });

  test('a rate-limited read serves the last good session until the grace ends', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const readAt = clock;
    clock += BROWSER_SESSION_READ_REUSE_MS;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });

    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'active',
      session: { subject: SUBJECT },
    });
    expect(readCalls()).toBe(2);
    // The rate-limited serve spaces the next attempt out, so a burst is not one call per request.
    clock += BROWSER_SESSION_READ_REUSE_MS - 1;
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    expect(readCalls()).toBe(2);

    // Past the stale bound, the read is reported instead of answering with a stale session.
    clock = readAt + BROWSER_SESSION_READ_STALE_MAX_AGE_MS + 1;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'rate_limited',
      retryAfterSeconds: 20,
      counted: true,
    });
  });

  test('the stale serve cannot extend a cached read past the revocation bound', async () => {
    const maxAge = BROWSER_SESSION_READ_STALE_MAX_AGE_MS;
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const readAt = clock;

    // A grace serve at the end of the maximum age moves `usedAt` to almost that age.
    clock = readAt + maxAge - 1;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'active',
      session: { subject: SUBJECT },
    });

    // The reuse window has not expired, but the read is older than the maximum age.
    clock = readAt + maxAge + 1;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'rate_limited',
      retryAfterSeconds: 20,
      counted: true,
    });
    expect(readCalls()).toBe(3);
  });

  test('a pending refusal cannot serve a read past its maximum age', async () => {
    const maxAge = BROWSER_SESSION_READ_STALE_MAX_AGE_MS;
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const readAt = clock;

    // The refusal starts inside the bound and answers after it.
    clock = readAt + maxAge - 1;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    const delayed = gatedSetup();
    const pending = readBrowserSessionForRequest(delayed.setup, sessionCookie);
    await delayed.reached;
    clock = readAt + maxAge + 1;
    delayed.release();
    expect(await pending).toEqual({
      status: 'unavailable',
      reason: 'rate_limited',
      retryAfterSeconds: 20,
      counted: true,
    });
  });

  test('a pending refusal cannot serve a session past its idle deadline', async () => {
    const { sessionCookie } = await signIn();
    for (const session of uts.sessions.values()) {
      session.idle_expires_at = Math.floor(clock / 1000) + 40;
    }
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    clock += BROWSER_SESSION_READ_REUSE_MS;

    // The refusal starts while the session is live and answers after its idle deadline.
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    const delayed = gatedSetup();
    const pending = readBrowserSessionForRequest(delayed.setup, sessionCookie);
    await delayed.reached;
    clock += 15_000;
    delayed.release();
    expect(await pending).toEqual({
      status: 'unavailable',
      reason: 'rate_limited',
      retryAfterSeconds: 20,
      counted: true,
    });
  });

  test('a sign-out after the issuer answer is ready is not undone by that answer', async () => {
    const { sessionCookie } = await signIn();
    const delayed = gatedSetup();
    const pending = readBrowserSessionForRequest(delayed.setup, sessionCookie);
    await delayed.reached;
    const issuerAnswers = uts.calls.filter(call => call.path === READ_PATH).length;

    // The sign-out ends the issuer session and clears the entry while the active answer is ready.
    expect(await endBrowserSession(setup, sessionCookie)).toMatchObject({ kind: 'ended' });
    delayed.release();
    // The request that was already in flight keeps its answer.
    expect(await pending).toMatchObject({ status: 'active' });

    // The answer never reaches the cache: a later request is not served from it.
    expect(uts.calls.filter(call => call.path === READ_PATH)).toHaveLength(issuerAnswers);
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test.each([
    ['fresh', 0],
    ['fresh', 1],
    ['reuse', 0],
    ['reuse', 1],
  ] as const)(
    'a delayed %s read cannot overwrite step-up completed %i seconds after sign-in',
    async (olderPolicy, seconds) => {
      const { sessionCookie } = await signIn();
      const session = [...uts.sessions.values()].find(value => value.subject === SUBJECT);
      if (session === undefined) throw new Error('Expected the issuer session');
      const originalAuthTime = session.auth_time;
      const delayed = gatedSetup();
      const [olderRead, newerRead] =
        olderPolicy === 'fresh'
          ? [readBrowserSession, readBrowserSessionForRequest]
          : [readBrowserSessionForRequest, readBrowserSession];
      const pending = olderRead(delayed.setup, sessionCookie);
      await delayed.reached;

      clock += seconds * 1000;
      session.auth_time += seconds;
      session.amr = ['email', 'passkey'];
      const steppedUp = {
        status: 'active',
        session: { auth_time: session.auth_time, amr: ['email', 'passkey'] },
      };
      try {
        expect(await newerRead(setup, sessionCookie)).toMatchObject(steppedUp);
      } finally {
        delayed.release();
      }

      expect(await pending).toMatchObject({
        status: 'active',
        session: { auth_time: originalAuthTime, amr: ['email'] },
      });
      const calls = readCalls();
      expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject(steppedUp);
      expect(readCalls()).toBe(calls);
    }
  );

  test('a fresh read that finds the session ended drops the cached answer', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    for (const session of uts.sessions.values()) session.ended = true;

    // Credential issuance and staff step-up read the issuer, which reports the session ended.
    expect(await readBrowserSession(setup, sessionCookie)).toMatchObject({ status: 'ended' });

    // An ordinary request must not use the answer that check discredited.
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test('a sign-out that completes around the read answer never reaches the cache', async () => {
    // The sign-out is resolved a different number of microtasks after the answer in each pass, so
    // the case where it lands between the read and its cache write is covered, not only the case
    // where it lands before or after.
    for (let hops = 0; hops <= 24; hops += 1) {
      const { sessionCookie } = await signIn();
      const delayed = gatedSetup();
      let resolveEnd!: (outcome: { kind: 'ok'; value: null }) => void;
      setup.client.endSession = () =>
        new Promise<{ kind: 'ok'; value: null }>(resolve => {
          resolveEnd = resolve;
        });
      const pending = readBrowserSessionForRequest(delayed.setup, sessionCookie);
      await delayed.reached;
      const ending = endBrowserSession(setup, sessionCookie);
      delayed.release();
      for (let hop = 0; hop < hops; hop += 1) await Promise.resolve();
      for (const session of uts.sessions.values()) session.ended = true;
      resolveEnd({ kind: 'ok', value: null });
      await ending;
      expect(await pending).toMatchObject({ status: 'active' });

      const next = await readBrowserSessionForRequest(setup, sessionCookie);
      expect({ hops, status: next.status }).toEqual({ hops, status: 'ended' });
    }
  });

  test('one issuer refusal writes one grace warning for every request it answers', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const counted = countedIssuerRefusalWarningsForTest();
    clock += BROWSER_SESSION_READ_REUSE_MS;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    const served = await Promise.all([
      readBrowserSessionForRequest(setup, sessionCookie),
      readBrowserSessionForRequest(setup, sessionCookie),
    ]);
    expect(served.map(read => read.status)).toEqual(['active', 'active']);
    expect(countedIssuerRefusalWarningsForTest() - counted).toBe(1);
  });

  test('one issuer refusal past the grace writes one warning', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const counted = countedIssuerRefusalWarningsForTest();
    clock += BROWSER_SESSION_READ_STALE_MAX_AGE_MS + 1;
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    const refused = await Promise.all([
      readBrowserSessionForRequest(setup, sessionCookie),
      readBrowserSessionForRequest(setup, sessionCookie),
    ]);
    expect(refused).toEqual([
      { status: 'unavailable', reason: 'rate_limited', retryAfterSeconds: 20, counted: true },
      { status: 'unavailable', reason: 'rate_limited', retryAfterSeconds: 20, counted: true },
    ]);
    expect(countedIssuerRefusalWarningsForTest() - counted).toBe(1);
  });

  test('a slow positive read is dated at its request start, not its answer', async () => {
    const { sessionCookie } = await signIn();
    const startedAt = clock;
    const delayed = gatedSetup();
    const pending = readBrowserSessionForRequest(delayed.setup, sessionCookie);
    await delayed.reached;
    // The issuer has answered, but the stale bound counts from when this call began.
    clock = startedAt + BROWSER_SESSION_READ_STALE_MAX_AGE_MS - 1;
    delayed.release();
    expect(await pending).toMatchObject({ status: 'active', session: { subject: SUBJECT } });

    // One second past the bound from the request start, a transient refusal must not answer from
    // that read even though its answer arrived a moment ago.
    clock = startedAt + BROWSER_SESSION_READ_STALE_MAX_AGE_MS + 1;
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      retryAfterSeconds: 7,
      counted: true,
    });
  });

  test('an account_held 503 outranks the cached session and recovers', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const before = readCalls();
    clock += BROWSER_SESSION_READ_REUSE_MS;
    uts.failNext(READ_PATH, 503, { error: 'account_held' }, { 'Retry-After': '5' });

    // The deliberate hold outranks a cached `active`: the refusal stands and the cookies stay.
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'account_held',
      retryAfterSeconds: 5,
      counted: true,
    });
    expect(readCalls() - before).toBe(1);

    // The cached answer was evicted: a later transient refusal cannot fall back to it, even
    // though that answer is still inside the 60-second stale bound.
    uts.failNext(READ_PATH, 429, { error: 'slow_down' }, { 'Retry-After': '20' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'rate_limited',
      retryAfterSeconds: 20,
      counted: true,
    });
    expect(readCalls() - before).toBe(2);

    // Once the hold clears, the same cookies read active again.
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'active',
      handle: expect.any(String),
      session: { subject: SUBJECT },
    });
    expect(readCalls() - before).toBe(3);
  });

  test('an uncached account_held read evicts the cached session too', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const before = readCalls();
    // The flow-level read asks the issuer each time; its hold must outrank the cached `active`.
    uts.failNext(READ_PATH, 503, { error: 'account_held' }, { 'Retry-After': '4' });
    expect(await readBrowserSession(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'account_held',
      retryAfterSeconds: 4,
    });
    expect(readCalls() - before).toBe(1);
    // The cached entry is gone, so the next ordinary read cannot serve it: the session UTS
    // ended meanwhile is reported as ended, and the cookie is kept for that answer.
    for (const session of uts.sessions.values()) session.ended = true;
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
    expect(readCalls() - before).toBe(2);
  });

  test('a held touch answers account_held and drops the cached read', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    uts.ageIdle(11 * 60);
    clock += BROWSER_SESSION_READ_REUSE_MS;
    const aged = await readBrowserSessionForRequest(setup, sessionCookie);
    if (aged.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(aged.session)).toBe(true);
    uts.failNext(
      '/account/browser-sessions/token',
      503,
      { error: 'account_held' },
      { 'Retry-After': '2' }
    );
    expect(await touchBrowserSession(setup, aged.handle)).toEqual({
      kind: 'account_held',
      retryAfterSeconds: 2,
    });
    expect(uts.touches()).toBe(0);
    // The touch's hold retired the cached positive read: the next ordinary read asks UTS again.
    for (const session of uts.sessions.values()) session.ended = true;
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test('a 503 or a 5xx serves the last good session only within the 60-second bound', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    const readAt = clock;

    clock += BROWSER_SESSION_READ_REUSE_MS;
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'active',
      session: { subject: SUBJECT },
    });

    // Other 5xx responses (indeterminate upstream errors) fail closed instead of serving grace.
    clock += BROWSER_SESSION_READ_REUSE_MS;
    uts.failNext(READ_PATH, 500, { error: 'server_error' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'unavailable',
      reason: 'upstream_error',
    });

    // Past the bound the refusal stands and no cookie is cleared, so the next attempt after the
    // outage is the issuer's own answer again.
    clock = readAt + BROWSER_SESSION_READ_STALE_MAX_AGE_MS + 1;
    uts.failNext(READ_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      retryAfterSeconds: 7,
      counted: true,
    });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toMatchObject({
      status: 'active',
      session: { subject: SUBJECT },
    });
  });

  test('a 5xx past the bound answers retryable unavailable', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    clock += BROWSER_SESSION_READ_STALE_MAX_AGE_MS + 1;
    uts.failNext(READ_PATH, 502, {});
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'unavailable',
      reason: 'upstream_error',
      retryAfterSeconds: null,
    });
  });

  test('an ended session is never served after the window, and an end here drops it at once', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    expect(await endBrowserSession(setup, sessionCookie)).toMatchObject({ kind: 'ended' });
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });

    const { sessionCookie: other } = await signIn();
    expect((await readBrowserSessionForRequest(setup, other)).status).toBe('active');
    clock += BROWSER_SESSION_READ_REUSE_MS;
    for (const session of uts.sessions.values()) session.ended = true;
    expect(await readBrowserSessionForRequest(setup, other)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test('a cached read never outlives the session it names', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    clock += 31 * 24 * 60 * 60 * 1000;
    expect(await readBrowserSessionForRequest(setup, sessionCookie)).toEqual({
      status: 'ended',
      wellFormedHandle: true,
    });
  });

  test('a touch drops the cached read, so the next request reads the moved idle clock', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    uts.ageIdle(11 * 60);
    clock += BROWSER_SESSION_READ_REUSE_MS;
    const aged = await readBrowserSessionForRequest(setup, sessionCookie);
    if (aged.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(aged.session)).toBe(true);
    expect(await touchBrowserSession(setup, aged.handle)).toEqual({ kind: 'touched' });

    const after = await readBrowserSessionForRequest(setup, sessionCookie);
    if (after.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(after.session)).toBe(false);
    expect(uts.touches()).toBe(1);
  });

  test('a touch with session_deadline advances idle_expires_at in place without an extra read, and fails closed if invalidated mid-flight', async () => {
    const { sessionCookie } = await signIn();
    expect((await readBrowserSessionForRequest(setup, sessionCookie)).status).toBe('active');
    uts.ageIdle(11 * 60);
    clock += BROWSER_SESSION_READ_REUSE_MS;
    const aged = await readBrowserSessionForRequest(setup, sessionCookie);
    if (aged.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(aged.session)).toBe(true);
    const readsBeforeTouch = readCalls();

    expect(await touchBrowserSession(setup, aged.handle)).toEqual({ kind: 'touched' });
    const after = await readBrowserSessionForRequest(setup, sessionCookie);
    if (after.status !== 'active') throw new Error('expected active');
    expect(isBrowserSessionTouchDue(after.session)).toBe(false);
    expect(after.fromCache).toBe(true);
    expect(readCalls()).toBe(readsBeforeTouch);

    // If a local invalidation (e.g. sign-out) lands while a touch is in flight, the touch fails
    // closed instead of returning `touched`.
    const releaseTouch = Promise.withResolvers<void>();
    const touchStarted = Promise.withResolvers<void>();
    const originalTouch = setup.client.touchSession;
    const delayedSetup: BrowserSessionSetup = {
      ...setup,
      client: {
        ...setup.client,
        async touchSession(handle) {
          const reply = await originalTouch(handle);
          touchStarted.resolve();
          await releaseTouch.promise;
          return reply;
        },
      },
    };
    const pendingTouch = touchBrowserSession(delayedSetup, aged.handle);
    await touchStarted.promise;
    expect(await endBrowserSession(setup, sessionCookie)).toMatchObject({ kind: 'ended' });
    releaseTouch.resolve();
    expect(await pendingTouch).toEqual({ kind: 'account_held', retryAfterSeconds: null });

    // An indeterminate touch failure (e.g. timeout) after a local invalidation also fails closed
    // instead of returning permissive `failed`.
    const { sessionCookie: secondCookie } = await signIn();
    const secondRead = await readBrowserSessionForRequest(setup, secondCookie);
    if (secondRead.status !== 'active') throw new Error('expected active');
    const releaseTimeout = Promise.withResolvers<void>();
    const timeoutStarted = Promise.withResolvers<void>();
    const timeoutSetup: BrowserSessionSetup = {
      ...setup,
      client: {
        ...setup.client,
        async touchSession() {
          timeoutStarted.resolve();
          await releaseTimeout.promise;
          return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
        },
      },
    };
    const pendingTimeoutTouch = touchBrowserSession(timeoutSetup, secondRead.handle);
    await timeoutStarted.promise;
    expect(await endBrowserSession(setup, secondCookie)).toMatchObject({ kind: 'ended' });
    releaseTimeout.resolve();
    expect(await pendingTimeoutTouch).toEqual({ kind: 'account_held', retryAfterSeconds: null });

    // Overlapping touches against a rolled-back issuer that omits `session_deadline` drop only the
    // read cache and never misclassify a sibling touch as `account_held`.
    const { sessionCookie: thirdCookie } = await signIn();
    const thirdRead = await readBrowserSessionForRequest(setup, thirdCookie);
    if (thirdRead.status !== 'active') throw new Error('expected active');
    const releaseFirst = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let touchCount = 0;
    const noDeadlineSetup: BrowserSessionSetup = {
      ...setup,
      client: {
        ...setup.client,
        async touchSession() {
          const idx = ++touchCount;
          await (idx === 1 ? releaseFirst.promise : releaseSecond.promise);
          return { kind: 'ok', value: { sessionDeadline: null } };
        },
      },
    };
    const t1 = touchBrowserSession(noDeadlineSetup, thirdRead.handle);
    const t2 = touchBrowserSession(noDeadlineSetup, thirdRead.handle);
    releaseFirst.resolve();
    expect(await t1).toEqual({ kind: 'touched' });
    releaseSecond.resolve();
    expect(await t2).toEqual({ kind: 'touched' });

    // A committed authority hold advancing browserSessionReadEpoch while a touch `ok` reply is in
    // flight drops the cached read instead of extending it, so the next request asks UTS freshly.
    const { sessionCookie: fourthCookie } = await signIn();
    const fourthRead = await readBrowserSessionForRequest(setup, fourthCookie);
    if (fourthRead.status !== 'active') throw new Error('expected active');
    const releaseHoldTouch = Promise.withResolvers<void>();
    const holdTouchStarted = Promise.withResolvers<void>();
    const holdSetup: BrowserSessionSetup = {
      ...setup,
      client: {
        ...setup.client,
        async touchSession(handle) {
          const reply = await originalTouch(handle);
          holdTouchStarted.resolve();
          await releaseHoldTouch.promise;
          return reply;
        },
      },
    };
    const readsBeforeHold = readCalls();
    const pendingHoldTouch = touchBrowserSession(holdSetup, fourthRead.handle);
    await holdTouchStarted.promise;
    bumpBrowserSessionReadEpoch();
    releaseHoldTouch.resolve();
    expect(await pendingHoldTouch).toEqual({ kind: 'touched' });
    expect((await readBrowserSessionForRequest(setup, fourthCookie)).status).toBe('active');
    expect(readCalls()).toBe(readsBeforeHold + 1);
  });
});

describe('browser session token coalescing', () => {
  async function mintFixture() {
    const { sessionCookie } = await signIn();
    const read = await readBrowserSession(setup, sessionCookie);
    if (read.status !== 'active') throw new Error('Expected an active session');
    const { handle, session } = read;
    const input = {
      setup,
      session: {
        handle,
        expiresAt: session.expires_at,
        generation: 'generation-1',
        reservationLive: false,
        sso: null,
      },
      userId: session.subject,
      webSessionId: session.session_id,
      target: { scope: 'kilo-chat:chat.use' },
    } satisfies MintFromRequestSessionInput;

    const mint = jest
      .spyOn(setup.client, 'mintAccountTokenWithDeadline')
      .mockImplementation(async (_handle, target) => {
        const exp = Math.floor(Date.now() / 1000) + 600;
        const token = await signToken(
          target.scope,
          exp,
          target.org,
          target.cloudSession,
          target.revokeKid,
          target.recoveryClear
        );
        return { kind: 'ok', value: { token, sessionDeadline: session.expires_at } };
      });
    async function signToken(
      scope: string,
      exp: number,
      org?: string,
      cloudSession?: string,
      revokeKid?: string,
      recoveryClear?: { subject: string; operation_id: string }
    ) {
      return new SignJWT({
        ...fixtureBrowserMintClaims({
          scope,
          aud: audienceOfScope(scope),
          sid: session.session_id,
          sub: session.subject,
          exp,
        }),
        ...(org === undefined ? {} : { org }),
        ...(cloudSession === undefined ? {} : { cloud_session: cloudSession }),
        ...(scope === 'sts:secret-crud.approve'
          ? {
              decision_binding: {
                action: 'secret_crud_approve',
                request_id: '00000000-0000-4000-8000-000000000001',
                nonce: '0'.repeat(32),
              },
            }
          : scope === 'uts:keys.revoke-kid' && revokeKid !== undefined
            ? {
                decision_binding: {
                  action: 'revoke_kid',
                  kid: revokeKid,
                },
              }
            : scope === 'uts:recovery.clear' && recoveryClear !== undefined
              ? {
                  decision_binding: {
                    action: 'recovery_clear',
                    ...recoveryClear,
                  },
                }
              : {}),
      })
        .setProtectedHeader({ alg: 'HS256' })
        .sign(new Uint8Array(32));
    }
    return { input, mint, signToken, sessionCookie, handle };
  }

  test('coalesces a concurrent burst, then mints live again sequentially', async () => {
    const { input, mint, signToken } = await mintFixture();
    const token = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });
    const first = mintFromRequestSession(input);
    const concurrent = mintFromRequestSession(input);
    gate.resolve();

    await expect(first).resolves.toMatchObject({ kind: 'issued', token });
    await expect(concurrent).resolves.toMatchObject({ kind: 'issued', token });
    expect(mint).toHaveBeenCalledTimes(1);

    // No completed-token caching: the next sequential call hits UTS again, so a
    // newly prepared authority hold or membership change is seen live.
    await expect(mintFromRequestSession(input)).resolves.toMatchObject({ kind: 'issued' });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('never coalesces org-scoped mints even for an otherwise allowlisted scope', async () => {
    const { input, mint, signToken } = await mintFixture();
    const gate = Promise.withResolvers<void>();
    const target = {
      scope: 'kilo-api:organizations.read',
      org: crypto.randomUUID(),
    } satisfies MintFromRequestSessionInput['target'];
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      const token = await signToken(target.scope, Math.floor(clock / 1000) + 600, target.org);
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });
    const first = mintFromRequestSession({ ...input, target });
    const second = mintFromRequestSession({ ...input, target });
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe('issued');
    expect(b.kind).toBe('issued');
    expect(a).not.toEqual(b);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('an aborted caller cannot cancel the identical mint another caller is waiting on', async () => {
    const { input, mint, signToken } = await mintFixture();
    const token = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    const gate = Promise.withResolvers<void>();
    let upstream: AbortSignal | undefined;
    mint.mockImplementationOnce(async (_handle, _target, signal) => {
      upstream = signal;
      signal?.addEventListener('abort', () => gate.resolve(), { once: true });
      await gate.promise;
      if (signal?.aborted) return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });
    const first = new AbortController();
    const aborted = mintFromRequestSession({ ...input, signal: first.signal });
    const waiting = mintFromRequestSession(input);
    first.abort();
    try {
      await expect(aborted).resolves.toEqual({
        kind: 'retryable',
        reason: 'timeout',
        retryAfterSeconds: null,
      });
      expect(upstream?.aborted).toBe(false);
      expect(mint).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
    }
    await expect(waiting).resolves.toMatchObject({ kind: 'issued', token });
  });

  test('aborts and retires a shared mint if its last caller cancels', async () => {
    const { input, mint } = await mintFixture();
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async (_handle, _target, signal) => {
      signal?.addEventListener('abort', () => gate.resolve(), { once: true });
      await gate.promise;
      return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
    });
    const first = new AbortController();
    const second = new AbortController();
    const aborted = mintFromRequestSession({ ...input, signal: first.signal });
    const waiting = mintFromRequestSession({ ...input, signal: second.signal });
    first.abort();
    second.abort();
    await expect(aborted).resolves.toMatchObject({ kind: 'retryable', reason: 'timeout' });
    await expect(waiting).resolves.toMatchObject({ kind: 'retryable', reason: 'timeout' });
    try {
      expect(mint).toHaveBeenCalledTimes(1);
      expect(mint.mock.calls[0]?.[2]?.aborted).toBe(true);
    } finally {
      gate.resolve();
    }
    await expect(mintFromRequestSession(input)).resolves.toMatchObject({ kind: 'issued' });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('a rolled-back issuer can issue a token without enabling coalescing of completed tokens', async () => {
    const { input, mint, signToken } = await mintFixture();
    const token = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    mint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline: null } });

    await expect(mintFromRequestSession(input)).resolves.toMatchObject({ kind: 'issued', token });
    await expect(mintFromRequestSession(input)).resolves.toMatchObject({ kind: 'issued', token });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('mints again sequentially even inside the expiry margin', async () => {
    const { input, mint, signToken } = await mintFixture();
    clock = Math.floor(clock / 1000) * 1000;
    const exp = clock / 1000 + 34;
    const token = await signToken(input.target.scope, exp);
    mint.mockResolvedValueOnce({ kind: 'ok', value: { token, sessionDeadline: exp } });
    await expect(mintFromRequestSession(input)).resolves.toMatchObject({ kind: 'issued', token });
    await expect(mintFromRequestSession(input)).resolves.not.toMatchObject({ token });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test.each([
    'uts:pats.manage',
    'uts:bot-keys.manage',
    'uts:keys.revoke-kid',
    'uts:recovery.clear',
    'sts:secret-crud',
    'sts:secret-crud.approve',
    'internal-read-proxy:staff.manage',
  ])('does not coalesce or reuse sensitive scope %s', async scope => {
    const { input, mint } = await mintFixture();
    const target =
      scope === 'uts:keys.revoke-kid'
        ? { scope, revokeKid: `uts-token-07-${'A'.repeat(43)}` }
        : scope === 'uts:recovery.clear'
          ? {
              scope,
              recoveryClear: {
                subject: 'oauth/quarantined-1',
                operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
              },
            }
          : { scope };
    const invoke = () => mintFromRequestSession({ ...input, target });
    const [first, second] = await Promise.all([invoke(), invoke()]);
    expect(first.kind).toBe('issued');
    expect(second.kind).toBe('issued');
    expect(first).not.toEqual(second);
    await expect(invoke()).resolves.toMatchObject({ kind: 'issued' });
    expect(mint).toHaveBeenCalledTimes(3);
  });

  test('never coalesces concurrent mints when a request carries a confirmation code', async () => {
    const { input, mint, signToken } = await mintFixture();
    const gate = Promise.withResolvers<void>();
    const target = { ...input.target, confirmationCode: '' };
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      const token = await signToken(target.scope, Math.floor(clock / 1000) + 600);
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });
    const first = mintFromRequestSession({ ...input, target });
    const second = mintFromRequestSession({ ...input, target });
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe('issued');
    expect(b.kind).toBe('issued');
    expect(a).not.toEqual(b);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('isolates concurrent mints by cloud session, deadline requirement, and generation', async () => {
    const { input, mint, signToken } = await mintFixture();
    const gate = Promise.withResolvers<void>();
    const baseTarget = {
      scope: 'cloud-agent-next:sessions.read',
      cloudSession: crypto.randomUUID(),
    } satisfies MintFromRequestSessionInput['target'];
    mint.mockImplementation(async (_handle, target) => {
      await gate.promise;
      const token = await signToken(
        target.scope,
        Math.floor(clock / 1000) + 600,
        target.org,
        target.cloudSession
      );
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });

    const base = mintFromRequestSession({ ...input, target: baseTarget });
    const same = mintFromRequestSession({ ...input, target: baseTarget });
    const diffCloud = mintFromRequestSession({
      ...input,
      target: { ...baseTarget, cloudSession: crypto.randomUUID() },
    });
    const diffDeadline = mintFromRequestSession({
      ...input,
      target: baseTarget,
      requireSessionDeadline: true,
    });
    const diffGen = mintFromRequestSession({
      ...input,
      target: baseTarget,
      session: { ...input.session, generation: 'generation-2' },
    });
    gate.resolve();
    const [rBase, rSame, rCloud, rDeadline, rGen] = await Promise.all([
      base,
      same,
      diffCloud,
      diffDeadline,
      diffGen,
    ]);
    expect(rBase).toEqual(rSame);
    expect(rCloud).not.toEqual(rBase);
    expect(rDeadline).not.toEqual(rBase);
    expect(rGen).not.toEqual(rBase);
    expect(mint).toHaveBeenCalledTimes(4);
  });

  test('an epoch bump isolates subsequent callers without failing pre-bump in-flight mints', async () => {
    const { input, mint, signToken } = await mintFixture();
    const preBumpToken = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      return {
        kind: 'ok',
        value: { token: preBumpToken, sessionDeadline: input.session.expiresAt },
      };
    });
    const preBump = mintFromRequestSession(input);
    bumpBrowserSessionReadEpoch();
    // A caller arriving after an authority epoch bump must start a fresh UTS mint rather
    // than joining the pre-bump in-flight call.
    const postBump = mintFromRequestSession(input);
    gate.resolve();
    const [rPre, rPost] = await Promise.all([preBump, postBump]);
    expect(rPre).toMatchObject({ kind: 'issued', token: preBumpToken });
    expect(rPost.kind).toBe('issued');
    expect(rPost).not.toEqual(rPre);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test('invalidating this handle during an in-flight mint returns retryable', async () => {
    const { input, mint, signToken, sessionCookie } = await mintFixture();
    const pendingToken = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      return {
        kind: 'ok',
        value: { token: pendingToken, sessionDeadline: input.session.expiresAt },
      };
    });
    const pending = mintFromRequestSession(input);
    await expect(endBrowserSession(setup, sessionCookie, true)).resolves.toMatchObject({
      kind: 'ended',
    });
    gate.resolve();
    await expect(pending).resolves.toEqual({ kind: 'retryable', retryAfterSeconds: null });
    expect(mint).toHaveBeenCalledTimes(1);
  });

  test('a cache-only touch drop does not fence an in-flight mint for the same handle', async () => {
    const { input, mint, signToken, handle } = await mintFixture();
    const pendingToken = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      return {
        kind: 'ok',
        value: { token: pendingToken, sessionDeadline: input.session.expiresAt },
      };
    });
    const pending = mintFromRequestSession(input);
    jest.spyOn(setup.client, 'touchSession').mockResolvedValueOnce({
      kind: 'ok',
      value: { sessionDeadline: null },
    });
    await expect(touchBrowserSession(setup, handle)).resolves.toEqual({ kind: 'touched' });
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ kind: 'issued', token: pendingToken });
    expect(mint).toHaveBeenCalledTimes(1);
  });

  test('reset clears in-flight state even when callers keep their setup', async () => {
    const { input, mint, signToken } = await mintFixture();
    const gate = Promise.withResolvers<void>();
    mint.mockImplementationOnce(async () => {
      await gate.promise;
      const token = await signToken(input.target.scope, Math.floor(clock / 1000) + 600);
      return { kind: 'ok', value: { token, sessionDeadline: input.session.expiresAt } };
    });
    const first = mintFromRequestSession(input);
    resetBrowserSessionReadCacheForTest();
    const second = mintFromRequestSession(input);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe('issued');
    expect(b.kind).toBe('issued');
    expect(a).not.toEqual(b);
    expect(mint).toHaveBeenCalledTimes(2);
  });
});

describe('browserSessionResponse', () => {
  test('is no-store, sends no referrer and carries every cookie', () => {
    const response = browserSessionResponse({
      status: 303,
      location: 'http://localhost:3000/',
      setCookies: ['a=1', 'b=2'],
      retryAfterSeconds: 3,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Location')).toBe('http://localhost:3000/');
    expect(response.headers.get('Retry-After')).toBe('3');
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  test('the reset page posts to the reset route with an Origin the route admits', async () => {
    const response = browserResetResponse(setup.appOrigin);
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Retry-After')).toBeNull();
    // `no-referrer` would make Chromium send `Origin: null`, which the reset route refuses.
    expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(response.headers.get('Content-Security-Policy')).toContain(
      `form-action 'self' ${setup.appOrigin};`
    );
    expect(response.headers.getSetCookie()).toEqual([]);
    const html = await response.text();
    expect(html).toContain(
      `<form method="post" action="${setup.appOrigin}/api/auth/uts/reset-browser"><button type="submit">Reset this browser session</button></form>`
    );
    expect(html).not.toContain('Try again');
  });
});
