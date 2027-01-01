const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockBeforeOrganizationSsoRead = jest.fn<Promise<void>, [string]>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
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

// The local STS mint behind `/internal/*` calls; the fake UTS checks only that a bearer arrives.
jest.mock('@/lib/auth/uts-internal-connection', () => ({
  utsInternalConnection: () => ({
    issuer:
      jest.requireActual<typeof UtsContracts>('@kilocode/uts-contracts').UTS_ENDPOINTS.development
        .issuer,
    mint: async () => 'fixture-sts-token',
  }),
}));

// The signup-JA4 registration mints through `stsServiceTokenWithin`; the other STS readers keep
// their actual implementations, and the mock only answers when a test enables the selector.
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/sts-service-tokens'
  );
  return { ...actual, stsServiceTokenWithin: jest.fn() };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<{ publishBrowserAuthority: typeof publishBrowserAuthority }>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return { ...actual, publishBrowserAuthority: jest.fn(actual.publishBrowserAuthority) };
});

import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  auth_audit_logs,
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organization_sso_domains,
  organizations,
  web_browser_authorities,
} from '@kilocode/db/schema';
import { UTS_BROWSER_SESSION_TOKEN_PATH } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as organizationSsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import { RequestCookies } from 'next/dist/server/web/spec-extension/cookies';
import type { ReadonlyRequestCookies } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as WebBrowserAuthority from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  getBrowserSessionState,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import {
  readWebSessionPepper,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
  type FakeSignIn,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { CLIENT_USER_OMITTED_KEYS } from '@/lib/user/client-user';
import { GET as start, POST as startSubmission } from './start/route';
import { GET as callback } from './callback/route';
import { GET as session } from './session/route';
import { GET as sessionViewer } from './session/viewer/route';
import { POST as end } from './end/route';
import { POST as mintChatToken } from '../../kilo-chat/token/route';
import { POST as mintOrganizationToken } from '../../organizations/[id]/user-tokens/route';

const APP = 'http://localhost:3000';
const publishBrowserAuthorityActual = jest.requireActual<{
  publishBrowserAuthority: typeof publishBrowserAuthority;
}>('@kilocode/web-shared/lib/uts-bff/web-browser-authority').publishBrowserAuthority;
const REDIRECT_URI = `${APP}/api/auth/uts/callback`;
const DEPLOYMENT_ENV_VARIABLES = ['VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
type DeploymentEnvironment = Record<(typeof DEPLOYMENT_ENV_VARIABLES)[number], string | undefined>;
const UNSERVED_DEPLOYMENT = {
  VERCEL: '1',
  VERCEL_ENV: 'preview',
  VERCEL_TARGET_ENV: 'preview',
} as const;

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

beforeEach(async () => {
  const key = await generateKiloWebTestKey();
  uts = createFakeUts(key);
  process.env.UTS_KILO_WEB_CLIENT_KEY = key.privateJwk;
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
  mockHeaders.mockReset();
  mockHeaders.mockResolvedValue(new Headers());
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.UTS_KILO_WEB_CLIENT_KEY;
  restoreDeploymentEnvironment(initialDeploymentEnvironment);
});

const firstPair = (setCookie: string) => setCookie.split(';')[0];

/** A plain-HTTP cookie jar: name-keyed replacement, Max-Age winning over Expires, deletion on expiry. */
type TestCookieJar = Map<string, { pair: string; expiresAt: number }>;
const JAR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function cookieJar(...pairs: readonly string[]): TestCookieJar {
  const jar: TestCookieJar = new Map();
  for (const pair of pairs) {
    jar.set(pair.slice(0, pair.indexOf('=')), { pair, expiresAt: Date.now() + JAR_MAX_AGE_MS });
  }
  return jar;
}

function applySetCookies(
  jar: TestCookieJar,
  setCookies: readonly string[],
  now = Date.now()
): void {
  for (const header of setCookies) {
    const [pair, ...attributes] = header.split('; ');
    if (pair === undefined) continue;
    const name = pair.slice(0, pair.indexOf('='));
    const maxAge = attributes.find(attribute => attribute.startsWith('Max-Age='))?.slice(8);
    const expires = attributes.find(attribute => attribute.startsWith('Expires='))?.slice(8);
    const expiresAt =
      maxAge !== undefined
        ? now + Number(maxAge) * 1000
        : expires === undefined
          ? now + JAR_MAX_AGE_MS
          : Date.parse(expires);
    if (expiresAt <= now) jar.delete(name);
    else jar.set(name, { pair, expiresAt });
  }
}

function jarCookieHeader(jar: TestCookieJar): string {
  return [...jar.values()].map(cookie => cookie.pair).join('; ');
}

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
  const started = await start(navigation(url));
  const cookies = started.headers.getSetCookie().map(firstPair);
  const binding = cookies.find(pair => pair.startsWith('kilo-web-binding-'));
  const transaction = cookies.find(pair => pair.startsWith('kilo-web-tx-'));
  if (binding === undefined || transaction === undefined) {
    throw new Error('Expected a first-party browser binding and transaction');
  }
  return { started, binding };
}

/** A real start's pending callback: the transaction cookie the start route stored. */
async function pendingBrowserFlow(userId: string) {
  const { started, binding } = await startWithBinding();
  const transaction = firstPair(started.headers.getSetCookie()[0] ?? '');
  const { verifier } = JSON.parse(
    Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
  ) as { verifier: string };
  const state = new URL(started.headers.get('location') ?? '').searchParams.get('state') ?? '';
  const code = uts.issueCode(
    userId,
    REDIRECT_URI,
    createHash('sha256').update(verifier).digest('base64url')
  );
  return {
    binding,
    transaction,
    request: () =>
      callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({ code, state, iss: uts.issuer })}`,
          {
            headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
          }
        )
      ),
  };
}

/** The start route, a fake UTS sign-in, and the callback; the browser's cookies afterwards. */
async function signIn(userId: string, signInMethod?: FakeSignIn, ...priorCookies: string[]) {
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
      headers: {
        cookie: [binding, transaction, ...priorCookies].join('; '),
        'sec-fetch-site': 'cross-site',
      },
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
    pending: issued.find(pair => pair.startsWith('__Host-kilo-web-dbsc-pending=')),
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
  test('every route is absent outside a serving deployment', async () => {
    process.env.VERCEL_TARGET_ENV = 'preview';
    expect((await start(navigation(`${APP}/api/auth/uts/start`))).status).toBe(404);
    expect((await callback(new NextRequest(`${REDIRECT_URI}?code=x&state=y`))).status).toBe(404);
    expect((await session()).status).toBe(404);
    expect((await end(new Request(`${APP}/api/auth/uts/end`, { method: 'POST' }))).status).toBe(
      404
    );
  });

  test('start is absent outside a serving deployment', async () => {
    const prior = captureDeploymentEnvironment();
    Object.assign(process.env, UNSERVED_DEPLOYMENT);
    try {
      const response = await start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`));
      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(await response.text()).toContain('Sign-in is not available');
    } finally {
      restoreDeploymentEnvironment(prior);
    }
  });

  test('start begins a fresh UTS sign-in with no prior Web session', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const fresh = await start(navigation(url));
    expect(fresh.status).toBe(303);
    const location = new URL(fresh.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:8800/authorize');
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    const cookies = fresh.headers.getSetCookie().map(firstPair);
    expect(cookies.some(pair => pair.startsWith('kilo-web-binding-'))).toBe(true);
    expect(cookies.some(pair => pair.startsWith('kilo-web-tx-'))).toBe(true);
  });

  test('start replaces overlapping starts in the same browser and reaches the approval page', async () => {
    const user = await insertTestUser();
    const url = `${APP}/api/auth/uts/start`;
    const starts = await Promise.all([start(navigation(url)), start(navigation(url))]);
    const browser = cookieJar();
    for (const response of starts) {
      expect(response.status).toBe(303);
      applySetCookies(browser, response.headers.getSetCookie());
    }
    const [first, second] = [...browser.values()]
      .map(cookie => cookie.pair)
      .filter(pair => pair.startsWith('kilo-web-binding-'));
    if (!first || !second) throw new Error('Expected two independently issued bindings');
    const destination = '/device-auth?code=ABCD-EFGH';
    const response = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=${encodeURIComponent(destination)}`, {
        cookie: jarCookieHeader(browser),
      })
    );
    expect(response.status).toBe(303);
    const setCookies = response.headers.getSetCookie();
    const expire = (pair: string) =>
      `${pair.slice(0, pair.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
    expect(setCookies).toEqual(expect.arrayContaining([expire(first), expire(second)]));
    applySetCookies(browser, setCookies);

    // The replacement leaves exactly one binding, new and distinct from both expired bindings.
    const bindings = [...browser].filter(([name]) => name.startsWith('kilo-web-binding-'));
    expect(bindings).toHaveLength(1);
    const [bindingName, binding] = bindings[0] ?? [];
    expect(bindingName).not.toBe(first.slice(0, first.indexOf('=')));
    expect(bindingName).not.toBe(second.slice(0, second.indexOf('=')));
    expect(binding?.pair).toBeDefined();
    const issuedTransaction = setCookies
      .map(firstPair)
      .find(pair => pair.startsWith('kilo-web-tx-'));
    if (!issuedTransaction) throw new Error('Expected the replacement transaction');
    const transaction = browser.get(pairName(issuedTransaction))?.pair ?? '';

    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const state = new URL(response.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    const completed = await callback(
      new NextRequest(`${REDIRECT_URI}?${new URLSearchParams({ code, state, iss: uts.issuer })}`, {
        headers: { cookie: jarCookieHeader(browser), 'sec-fetch-site': 'cross-site' },
      })
    );
    applySetCookies(browser, completed.headers.getSetCookie());
    expect(completed.status).toBe(303);
    expect(completed.headers.get('location')).toBe(`${APP}${destination}`);
    const published = [...browser];
    expect(published.filter(([name]) => name.startsWith('kilo-web-authority-'))).toHaveLength(1);
    expect(published.filter(([name]) => name.startsWith('kilo-web-binding-'))).toHaveLength(1);
    browserSends(jarCookieHeader(browser));
    await expect(getBrowserSessionState()).resolves.toMatchObject({
      status: 'signed_in',
      family: 'uts',
    });
  });

  test('a callback that meets competing unused bindings restarts the sign-in', async () => {
    const user = await insertTestUser();
    const started = await start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`));
    expect(started.status).toBe(303);
    const issued = started.headers
      .getSetCookie()
      .map(firstPair)
      .filter(pair => !pair.endsWith('='));
    const binding = issued.find(pair => pair.startsWith('kilo-web-binding-')) ?? '';
    const transaction = issued.find(pair => pair.startsWith('kilo-web-tx-')) ?? '';
    // A duplicate start left a second unused binding in the same browser before the callback.
    const competing = firstPair(await createBrowserBinding(false));
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const state = new URL(started.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    let response: Response;
    try {
      response = await callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({ code, state, iss: uts.issuer })}`,
          {
            headers: {
              cookie: `${binding}; ${competing}; ${transaction}`,
              'sec-fetch-site': 'cross-site',
            },
          }
        )
      );
    } finally {
      setAuthActionSinkForTest(null);
    }
    // Stale cookies survive a reload, so the callback offers the restart page, not the retry page.
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('This sign-in can no longer finish');
    expect(html).toContain('href="/users/sign_in"');
    expect(html).not.toContain('Sign-in could not finish yet');
    // The restart publishes no session and never exchanges the code.
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.some(call => call.path === '/token')).toBe(false);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: 'stale_authority',
        stored: false,
      }),
    ]);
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
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^kilo-web-tx-[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/
    );
    expect(firstPair(response.headers.getSetCookie()[1] ?? '')).toMatch(/^kilo-web-binding-/);
  });

  test.each(['0.0.0.0', '127.0.0.1'])(
    'a navigation through the %s Next dev bind starts at the registered Web origin',
    async bind => {
      jest.replaceProperty(process, 'env', { ...process.env, NEXT_DEV_HOSTNAME: bind });
      const path = '/api/auth/uts/start?callbackPath=/profile';
      const url = `http://${bind}:3000${path}`;
      const headers = {
        host: 'localhost:3000',
        'x-forwarded-host': 'localhost:3000',
        'x-forwarded-proto': 'http',
      };
      const started = await start(navigation(url, headers));
      expect(started.status).toBe(303);
      const location = new URL(started.headers.get('Location') ?? '');
      expect(`${location.origin}${location.pathname}`).toBe('http://localhost:8800/authorize');
      expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
      const cookies = started.headers.getSetCookie().map(firstPair);
      expect(cookies.some(pair => pair.startsWith('kilo-web-binding-'))).toBe(true);
      expect((await start(navigation(url, { ...headers, host: '127.0.0.1:3000' }))).status).toBe(
        403
      );
    }
  );

  test('start refuses another origin and a conflicting forwarded host', async () => {
    expect((await start(navigation('http://localhost:4000/api/auth/uts/start'))).status).toBe(403);
    const conflicting = await start(
      navigation(`${APP}/api/auth/uts/start`, { 'x-forwarded-host': 'other.test' })
    );
    expect(conflicting.status).toBe(403);
    expect(conflicting.headers.getSetCookie()).toEqual([]);
  });

  test('a HEAD or speculative start is state-free', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const head = await start(
      new NextRequest(url, { method: 'HEAD', headers: { host: 'localhost:3000' } })
    );
    expect(head.status).toBe(204);
    expect(head.headers.getSetCookie()).toEqual([]);
    expect(head.headers.get('location')).toBeNull();
    const speculativeHeaders: Record<string, string>[] = [
      { 'next-router-prefetch': '1' },
      { 'sec-purpose': 'prefetch' },
      { purpose: 'prerender' },
    ];
    for (const headers of speculativeHeaders) {
      const speculative = await start(navigation(url, headers));
      expect(speculative.status).toBe(204);
      expect(speculative.headers.getSetCookie()).toEqual([]);
      expect(speculative.headers.get('location')).toBeNull();
    }
  });

  test('a cross-site or headerless arrival gets a state-free Continue page', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=%2Fprofile&sso=true&domain=ACME.com`;
    for (const request of [
      navigation(url, { 'sec-fetch-site': 'cross-site' }),
      navigation(url, { 'sec-fetch-site': 'same-site' }),
      new NextRequest(url, { headers: { host: 'localhost:3000' } }),
    ]) {
      const response = await start(request);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
      expect(response.headers.get('Content-Security-Policy')).toContain(
        `form-action 'self' ${APP};`
      );
      expect(response.headers.get('Content-Security-Policy')).not.toContain(
        new URL(uts.issuer).origin
      );
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get('location')).toBeNull();
      const html = await response.text();
      expect(html).toContain('<form method="post"');
      expect(html).toContain(`action="${APP}/api/auth/uts/start?`);
      expect(html).toContain('callbackPath=%2Fprofile');
      expect(html).toContain('domain=acme.com');
      expect(html).not.toContain('ACME.com');
    }
  });

  test('the Continue page submits a fresh admitted start', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=%2Fprofile`;
    const response = await startSubmission(
      new NextRequest(url, {
        method: 'POST',
        headers: { origin: APP, host: 'localhost:3000', 'sec-fetch-site': 'same-origin' },
      })
    );
    // A POST's whole redirect chain is governed by the posting page's `form-action` CSP, so the
    // handoff breaks it: the browser follows the authorization URL as a fresh GET.
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('content-security-policy')).not.toContain('form-action');
    const html = await response.text();
    expect(html).toContain(
      '<meta http-equiv="refresh" content="0;url=http://localhost:8800/authorize?'
    );
    const cookies = response.headers.getSetCookie().map(firstPair);
    expect(cookies.some(pair => pair.startsWith('kilo-web-tx-'))).toBe(true);
    expect(cookies.some(pair => pair.startsWith('kilo-web-binding-'))).toBe(true);
  });

  test('a Continue submission from another origin is refused without state', async () => {
    const response = await startSubmission(
      new NextRequest(`${APP}/api/auth/uts/start`, {
        method: 'POST',
        headers: { origin: 'http://other.test', host: 'localhost:3000' },
      })
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('carries the validated SSO hint to the UTS authorization request', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=%2Fprofile&sso=true&domain=Acme.COM`;
    const started = await start(navigation(url));
    const location = new URL(started.headers.get('Location') ?? '');
    expect(location.searchParams.get('sso')).toBe('true');
    expect(location.searchParams.get('domain')).toBe('acme.com');
  });

  test('drops a malformed domain hint instead of forwarding it', async () => {
    const url = `${APP}/api/auth/uts/start?callbackPath=%2Fprofile&sso=true&domain=not%20a%20domain`;
    const started = await start(navigation(url));
    const location = new URL(started.headers.get('Location') ?? '');
    expect(location.searchParams.get('sso')).toBe('true');
    expect(location.searchParams.get('domain')).toBeNull();
  });

  test('an ordinary start never replaces a live session', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    browserSends(cookie);
    const response = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie })
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/profile`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a missing credential cookie lets the same account recover', async () => {
    const user = await insertTestUser();
    const { binding } = await signIn(user.id);
    browserSends(binding);
    const started = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie: binding })
    );
    expect(started.status).toBe(303);
    const transaction = firstPair(started.headers.getSetCookie()[0] ?? '');
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const location = new URL(started.headers.get('Location') ?? '');
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    const completed = await callback(
      new NextRequest(
        `${REDIRECT_URI}?${new URLSearchParams({
          code,
          state: location.searchParams.get('state') ?? '',
          iss: uts.issuer,
        })}`,
        {
          headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
        }
      )
    );
    expect(completed.status).toBe(303);
    expect(
      completed.headers
        .getSetCookie()
        .some(value => firstPair(value).startsWith('kilo-web-authority-'))
    ).toBe(true);
  });

  test('a missing credential cookie cannot publish another account', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const { binding } = await signIn(owner.id);
    browserSends(binding);
    const started = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie: binding })
    );
    expect(started.status).toBe(303);
    const transaction = firstPair(started.headers.getSetCookie()[0] ?? '');
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const location = new URL(started.headers.get('Location') ?? '');
    const code = uts.issueCode(
      other.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    const completed = await callback(
      new NextRequest(
        `${REDIRECT_URI}?${new URLSearchParams({
          code,
          state: location.searchParams.get('state') ?? '',
          iss: uts.issuer,
        })}`,
        {
          headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
        }
      )
    );
    expect(completed.status).toBe(503);
    expect(completed.headers.getSetCookie()).toEqual([]);
  });

  test('a failed recovery publication answers 503 and the user can sign in again', async () => {
    const user = await insertTestUser();
    const { cookie, binding } = await signIn(user.id);
    const [sessionHandle] = [...uts.sessions.keys()];
    if (sessionHandle === undefined) throw new Error('Expected the sign-in session');
    browserSends(binding);
    const started = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie: binding })
    );
    expect(started.status).toBe(303);
    const transaction = firstPair(started.headers.getSetCookie()[0] ?? '');
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const location = new URL(started.headers.get('Location') ?? '');
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url'),
      undefined,
      { sessionHandle }
    );
    jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);
    let failed: Response;
    try {
      failed = await callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({
            code,
            state: location.searchParams.get('state') ?? '',
            iss: uts.issuer,
          })}`,
          {
            headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
          }
        )
      );
    } finally {
      jest.mocked(publishBrowserAuthority).mockReset();
      jest.mocked(publishBrowserAuthority).mockImplementation(publishBrowserAuthorityActual);
    }
    expect(failed.status).toBe(503);
    // The exchange rotated the approved session; the other tab's credential ends cleanly, and a
    // fresh start on the same binding begins a new flow instead of hanging on the dead handle.
    expect(uts.sessions.has(sessionHandle)).toBe(false);
    browserSends(cookie);
    const ended = await session();
    expect(ended.status).toBe(401);
    expect(await ended.json()).toEqual({ status: 'ended' });
    const retry = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie })
    );
    expect(retry.status).toBe(303);
    expect(new URL(retry.headers.get('Location') ?? '').origin).toBe(uts.issuer);
    // The released reservation lets the second callback finish the sign-in it just started.
    const retryTransaction = firstPair(retry.headers.getSetCookie()[0] ?? '');
    const { verifier: retryVerifier } = JSON.parse(
      Buffer.from(retryTransaction.slice(retryTransaction.indexOf('=') + 1), 'base64url').toString(
        'utf8'
      )
    ) as { verifier: string };
    const retryLocation = new URL(retry.headers.get('Location') ?? '');
    // Publication of the retry carries the predecessor handles into a retirement receipt.
    const previousCohortKey = process.env.UTS_BROWSER_COHORT_KEY;
    process.env.UTS_BROWSER_COHORT_KEY = 'test-cohort-key';
    let published: Response;
    try {
      published = await callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({
            code: uts.issueCode(
              user.id,
              REDIRECT_URI,
              createHash('sha256').update(retryVerifier).digest('base64url')
            ),
            state: retryLocation.searchParams.get('state') ?? '',
            iss: uts.issuer,
          })}`,
          {
            headers: { cookie: `${cookie}; ${retryTransaction}`, 'sec-fetch-site': 'cross-site' },
          }
        )
      );
    } finally {
      if (previousCohortKey === undefined) delete process.env.UTS_BROWSER_COHORT_KEY;
      else process.env.UTS_BROWSER_COHORT_KEY = previousCohortKey;
    }
    expect(published.status).toBe(303);
    expect(
      published.headers
        .getSetCookie()
        .some(value => firstPair(value).startsWith('kilo-web-authority-'))
    ).toBe(true);
  });

  test('a failed publication is retried by reloading the same callback', async () => {
    const user = await insertTestUser();
    const { binding } = await signIn(user.id);
    browserSends(binding);
    const started = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, { cookie: binding })
    );
    expect(started.status).toBe(303);
    const transaction = firstPair(started.headers.getSetCookie()[0] ?? '');
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const location = new URL(started.headers.get('Location') ?? '');
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    const request = () =>
      callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({
            code,
            state: location.searchParams.get('state') ?? '',
            iss: uts.issuer,
          })}`,
          {
            headers: { cookie: `${binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
          }
        )
      );
    jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);
    let failed: Response;
    try {
      failed = await request();
    } finally {
      jest.mocked(publishBrowserAuthority).mockReset();
      jest.mocked(publishBrowserAuthority).mockImplementation(publishBrowserAuthorityActual);
    }
    expect(failed.status).toBe(503);
    expect(failed.headers.getSetCookie()).toEqual([]);

    // The same browser reloads the same callback: the rolled-back publication restored the
    // continuation, and the repeated exchange returns the handle the first one secured.
    const reloaded = await request();
    expect(reloaded.status).toBe(303);
    expect(
      reloaded.headers
        .getSetCookie()
        .some(value => firstPair(value).startsWith('kilo-web-authority-'))
    ).toBe(true);
  });

  test('a reauth refusal links back to the initiating settings page', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const refused = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=/organizations/org-123&reauth=stale-ref`, {
        cookie,
      })
    );
    expect(refused.status).toBe(409);
    const html = await refused.text();
    expect(html).toContain('Your sign-in has changed. Reload the account page.');
    expect(html).toContain('href="/organizations/org-123"');
  });

  test('a failed reauth publication keeps the old session usable', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    const generation = authority.slice('kilo-web-authority-'.length, authority.indexOf('='));
    const recovery = await start(
      navigation(
        `${APP}/api/auth/uts/start?callbackPath=/profile&reauth=${encodeURIComponent(
          credentialSessionRef(generation)
        )}`,
        { cookie }
      )
    );
    expect(recovery.status).toBe(303);
    const transaction = firstPair(recovery.headers.getSetCookie()[0] ?? '');
    const { verifier } = JSON.parse(
      Buffer.from(transaction.slice(transaction.indexOf('=') + 1), 'base64url').toString('utf8')
    ) as { verifier: string };
    const location = new URL(recovery.headers.get('Location') ?? '');
    const code = uts.issueCode(
      user.id,
      REDIRECT_URI,
      createHash('sha256').update(verifier).digest('base64url')
    );
    jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);
    let failed: Response;
    try {
      failed = await callback(
        new NextRequest(
          `${REDIRECT_URI}?${new URLSearchParams({
            code,
            state: location.searchParams.get('state') ?? '',
            iss: uts.issuer,
          })}`,
          {
            headers: {
              cookie: `${cookie}; ${transaction}`,
              'sec-fetch-site': 'cross-site',
            },
          }
        )
      );
    } finally {
      // The once must not leak into the next test when this callback refuses before publication.
      jest.mocked(publishBrowserAuthority).mockReset();
      jest.mocked(publishBrowserAuthority).mockImplementation(publishBrowserAuthorityActual);
    }
    expect(failed.status).toBe(503);
    browserSends(cookie);
    const old = await session();
    expect(old.status).toBe(200);
  });

  test('the callback publishes the scoped session and retires legacy cookies only on success', async () => {
    const user = await insertTestUser();
    const legacy = ['next-auth.session-token', 'next-auth.session-token.0'];
    const { completed, transaction, authority, binding } = await signIn(
      user.id,
      undefined,
      ...legacy.map(name => `${name}=fixture`),
      'unrelated-cookie=keep'
    );
    expect(completed.status).toBe(303);
    expect(completed.headers.get('Location')).toBe(`${APP}/profile`);
    const cookies = completed.headers.getSetCookie();
    expect(firstPair(cookies[0] ?? '')).toBe(authority);
    expect(firstPair(cookies[1] ?? '')).toBe(binding);
    expect(cookies[2]).toBe(`${pairName(transaction)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    expect(cookies.slice(3)).toEqual([
      ...legacy.map(name => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`),
      expect.stringMatching(/^__Host-kilo-web-dbsc-pending=/),
    ]);
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');

    const forged = await callback(
      new NextRequest(`${REDIRECT_URI}?code=x&state=${'y'.repeat(43)}&iss=${uts.issuer}`, {
        headers: { cookie: `${transaction}; next-auth.session-token=fixture` },
      })
    );
    expect(forged.status).toBe(400);
    expect(forged.headers.getSetCookie()).toEqual([]);
  });

  test('recovery of an expired session starts a fresh UTS sign-in', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
    const response = await start(
      navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, { cookie })
    );
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(uts.issuer);
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });
  });

  test('recovery retries when its continuation could not persist', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
    const recover = () =>
      start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, { cookie }));
    await db.execute(sql`ALTER TABLE web_browser_continuations
      ADD CONSTRAINT synthetic_recovery_availability CHECK (kind <> 'uts_start') NOT VALID`);
    try {
      const deferred = await recover();
      expect(deferred.status).toBe(503);
      expect(deferred.headers.getSetCookie().some(value => value.startsWith('kilo-web-tx-'))).toBe(
        false
      );
      expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'recoverable' });
    } finally {
      await db.execute(
        sql`ALTER TABLE web_browser_continuations DROP CONSTRAINT synthetic_recovery_availability`
      );
    }
    const response = await recover();
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(uts.issuer);
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });
  });

  test('a cancelled recovery can restart on the same UTS binding', async () => {
    const owner = await insertTestUser();
    const recovered = await signIn(owner.id);
    const before = await readBrowserAuthority(recovered.cookie, false);
    if (before.kind !== 'current') throw new Error('Expected the original session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, before.authority.binding_hash));
    const launch = (cookie: string) =>
      start(navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, { cookie }));
    const first = await launch(recovered.cookie);
    expect(first.status).toBe(303);
    const firstUrl = new URL(first.headers.get('location') ?? '');
    const transaction = firstPair(first.headers.getSetCookie()[0]);
    const query = new URLSearchParams({
      iss: uts.issuer,
      state: firstUrl.searchParams.get('state') ?? '',
      error: 'access_denied',
    });
    const cancelled = await callback(
      new NextRequest(`${REDIRECT_URI}?${query}`, {
        headers: { cookie: `${recovered.binding}; ${transaction}`, 'sec-fetch-site': 'cross-site' },
      })
    );
    expect(cancelled.status).toBe(400);
    expect(cancelled.headers.getSetCookie().map(firstPair)).toEqual([`${pairName(transaction)}=`]);
    const restarted = await launch(recovered.binding);
    expect(restarted.status).toBe(303);
    const restartUrl = new URL(restarted.headers.get('location') ?? '');
    expect(restartUrl.origin).toBe(uts.issuer);
    expect(restartUrl.searchParams.get('state')).not.toBe(firstUrl.searchParams.get('state'));
  });

  test('an unregistered deployment leaves the pending flow intact', async () => {
    const owner = await insertTestUser();
    const flow = await pendingBrowserFlow(owner.id);
    const cookie = `${flow.binding}; ${flow.transaction}`;
    const before = await readBrowserAuthority(cookie, false);
    if (before.kind !== 'initial') throw new Error('Expected a pending initial authority');
    const callsBefore = uts.calls.length;
    const prior = captureDeploymentEnvironment();
    Object.assign(process.env, UNSERVED_DEPLOYMENT);
    try {
      const replayed = await flow.request();
      expect(replayed.status).toBe(404);
      expect(replayed.headers.getSetCookie()).toEqual([]);
      expect(uts.calls.length).toBe(callsBefore);
      expect(await readBrowserAuthority(cookie, false)).toEqual(before);
      // The disabled 404 consumed nothing: the same original flow now publishes.
      restoreDeploymentEnvironment(prior);
      const published = await flow.request();
      expect(published.status).toBe(303);
      expect(
        published.headers
          .getSetCookie()
          .some(value => firstPair(value).startsWith('kilo-web-authority-'))
      ).toBe(true);
      expect(uts.calls.some(call => call.path === '/token')).toBe(true);
    } finally {
      restoreDeploymentEnvironment(prior);
    }
  });

  test('a start with an orphan authority cookie expires it and binds the browser', async () => {
    const user = await insertTestUser();
    const { authority: orphan } = await signIn(user.id);
    // The browser still holds an authority cookie whose binding cookie is gone.
    expect(await readBrowserAuthority(orphan, false)).toEqual({ kind: 'unbound' });
    browserSends(orphan);
    const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const bound = await start(navigation(url, { cookie: orphan }));
    expect(bound.status).toBe(303);
    expect(new URL(bound.headers.get('location') ?? '').pathname).toBe('/authorize');
    const [transaction, expired, created] = bound.headers.getSetCookie();
    expect(firstPair(transaction ?? '')).toMatch(/^kilo-web-tx-/);
    expect(expired).toBe(`${pairName(orphan)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    const binding = firstPair(created ?? '');
    expect(binding).toMatch(/^kilo-web-binding-/);
    const next = await readBrowserAuthority(binding, false);
    expect(next.kind).toBe('initial');
  });

  test('only the same-origin check of the newly published session offers DBSC', async () => {
    const user = await insertTestUser();
    const { completed, cookie, pending } = await signIn(user.id);
    expect(completed.headers.has('secure-session-registration')).toBe(false);
    if (!pending) throw new Error('Missing DBSC challenge');
    const check = (cookies: string, site = 'same-origin', extra: Record<string, string> = {}) =>
      session(
        new Request(`${APP}/api/auth/uts/session`, {
          headers: { cookie: cookies, 'sec-fetch-site': site, ...extra },
        })
      );
    const eligible = `${cookie}; ${pending}`;
    const response = await check(eligible);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('secure-session-registration')).toBe(
      `(ES256 RS256);path="/api/auth/uts/dbsc/register";challenge="${pending.split('=')[1]}"`
    );
    const priorRead = globalThis.__kilocodeServerSecretRead;
    try {
      selectBrowserSigner('   ');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const failure = JSON.stringify({ event: 'uts.session.dbsc_unavailable' });
      for (const other of [`prefix-${pending}`, `theme=${pending}`, `${pending}; ${pending}`]) {
        const ignored = await check(`${cookie}; ${other}`);
        expect(ignored.status).toBe(200);
        expect(ignored.headers.has('secure-session-registration')).toBe(false);
      }
      expect(warn).not.toHaveBeenCalledWith(failure);
      const unavailable = await check(eligible);
      expect(warn).toHaveBeenCalledWith(failure);
      expect(unavailable.status).toBe(200);
      expect(await unavailable.json()).toMatchObject({ status: 'signed_in' });
      expect(unavailable.headers.has('secure-session-registration')).toBe(false);
      expect(unavailable.headers.getSetCookie()).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
    const crossSite = await check(eligible, 'cross-site');
    expect(crossSite.headers.has('secure-session-registration')).toBe(false);
    for (const origin of ['https://evil.example', 'null']) {
      const mismatch = await check(eligible, 'same-origin', { origin });
      expect(mismatch.status).toBe(200);
      expect(mismatch.headers.getSetCookie()).toEqual([]);
      expect(mismatch.headers.has('secure-session-registration')).toBe(false);
    }
    expect((await check(cookie)).headers.has('secure-session-registration')).toBe(false);
    const replacement = await signIn(user.id);
    const swapped = await check(`${replacement.cookie}; ${pending}`);
    expect(swapped.status).toBe(200);
    expect(swapped.headers.has('secure-session-registration')).toBe(false);
    const signedOut = await check(pending);
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.has('secure-session-registration')).toBe(false);
  });

  test('a standalone UTS cookie signs the viewer in but cannot authorize Chat or DBSC', async () => {
    const user = await insertTestUser();
    const { authority, pending } = await signIn(user.id);
    const credential = authority.slice(authority.indexOf('=') + 1);
    if (!pending) throw new Error('Missing DBSC challenge');
    const headers = {
      cookie: `kilo-web-session=${credential}; ${pending}`,
      'sec-fetch-site': 'same-origin',
    };
    const viewer = await session(new Request(`${APP}/api/auth/uts/session`, { headers }));
    expect(await viewer.json()).toMatchObject({ status: 'signed_in', family: 'uts' });
    expect(viewer.headers.has('secure-session-registration')).toBe(false);
    const before = uts.calls.length;
    const chat = await mintChatToken(
      new Request(`${APP}/api/kilo-chat/token`, { method: 'POST', headers })
    );
    expect(chat.status).toBe(401);
    expect(await chat.json()).toEqual({ error: 'uts_session_unscoped' });
    expect(chat.headers.getSetCookie()).toEqual([]);
    const paths = uts.calls.slice(before).map(call => call.path);
    expect(paths).not.toContain(UTS_BROWSER_SESSION_TOKEN_PATH);
  });

  test('the session route reports status without account or credential data', async () => {
    const user = await insertTestUser();
    const { cookie, authority } = await signIn(user.id);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await session();
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: 'signed_in',
      family: 'uts',
      expires: expect.any(String),
      isNewUser: false,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(user.id);
    expect(serialized).not.toContain(user.google_user_email);
    expect(serialized).not.toContain(authority.split('=')[1]?.split('.')[0]);
    for (const value of uts.sessions.values()) expect(serialized).not.toContain(value.session_id);
  });

  test('the session viewer route returns the sanitized client user beside the status', async () => {
    const user = await insertTestUser({
      is_admin: true,
      kiloclaw_early_access: true,
      can_access_factory: true,
    });
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await sessionViewer();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = (await response.json()) as {
      status: string;
      family: string;
      expires: string;
      isNewUser: boolean;
      user: Record<string, unknown>;
    };
    expect(body).toMatchObject({
      status: 'signed_in',
      family: 'uts',
      isNewUser: false,
      user: {
        id: user.id,
        google_user_email: user.google_user_email,
        is_admin: true,
        kiloclaw_early_access: true,
      },
    });
    for (const key of CLIENT_USER_OMITTED_KEYS) expect(body.user).not.toHaveProperty(key);
  });

  test('the session viewer route offers DBSC registration while writing no cookie', async () => {
    const user = await insertTestUser();
    const { cookie, pending } = await signIn(user.id);
    if (!pending) throw new Error('Missing DBSC challenge');

    const response = await sessionViewer(
      new Request(`${APP}/api/auth/uts/session/viewer`, {
        headers: {
          cookie: `${cookie}; ${pending}`,
          'sec-fetch-site': 'same-origin',
        },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('secure-session-registration')).toBe(
      `(ES256 RS256);path="/api/auth/uts/dbsc/register";challenge="${pending.split('=')[1]}"`
    );
    expect(await response.json()).toMatchObject({
      status: 'signed_in',
      user: { id: user.id, google_user_email: user.google_user_email },
    });
  });

  test('the session viewer route returns no account data for an ended session', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    for (const value of uts.sessions.values()) value.ended = true;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const response = await sessionViewer();
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toEqual({ status: 'ended' });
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

  test('a bare NextAuth cookie is the retired credential and names no session', async () => {
    browserSends('next-auth.session-token=retired-nextauth-cookie');
    const response = await session();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'signed_out' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(uts.calls).toEqual([]);
  });

  test('session and start retry an issuer outage without replacing the browser session', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const fullCookie = `${cookie}; next-auth.session-token=other-account`;
    browserSends(fullCookie);
    const startUrl = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const failRead = () =>
      uts.failNext(
        '/account/browser-sessions/read',
        503,
        { error: 'temporarily_unavailable' },
        { 'Retry-After': '7' }
      );

    failRead();
    const response = await session();
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(await response.json()).toEqual({ status: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);

    failRead();
    const unavailableStart = await start(navigation(startUrl, { cookie: fullCookie }));
    expect(unavailableStart.status).toBe(503);
    expect(unavailableStart.headers.get('Retry-After')).toBe('7');
    expect(unavailableStart.headers.getSetCookie()).toEqual([]);
    expect(unavailableStart.headers.get('Location')).toBeNull();

    const retry = await start(navigation(startUrl, { cookie: fullCookie }));
    expect(retry.status).toBe(303);
    expect(retry.headers.get('Location')).toBe(`${APP}/profile`);
    expect(retry.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
  });

  test('step-up keeps the established browser session and its original generation', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    browserSends(cookie);
    const live = await readBrowserAuthority(cookie, false);
    if (live.kind !== 'current') throw new Error('Expected the current browser authority');

    const before = await getUserFromSessionForCredentialIssuance();
    const issuerSession = [...uts.sessions.values()].find(value => value.subject === user.id);
    if (!issuerSession) throw new Error('Expected a live issuer session');
    expect(before.webSessionId).toBe(issuerSession.session_id);
    expect(before.authTimeFromStepUp).toBe(false);
    issuerSession.amr = ['email', 'passkey'];
    issuerSession.issued_at = issuerSession.auth_time - 60;

    const after = await getUserFromSessionForCredentialIssuance();
    expect(after).toMatchObject({
      webSessionId: before.webSessionId,
      authTimeFromStepUp: true,
      authenticatedAt: issuerSession.auth_time,
      utsPasskeyVerifiedAt: new Date(issuerSession.auth_time * 1000),
      utsBrowserSession: { generation: live.authority.generation },
    });
    const retry = await start(navigation(`${APP}/api/auth/uts/start`, { cookie }));
    expect(retry.headers.get('Location')).toBe(`${APP}/`);
    expect(retry.headers.getSetCookie()).toEqual([]);
  });

  test('a refused account is not signed out and the session route never clears its cookies', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'fixture-block' })
      .where(eq(kilocode_users.id, user.id));
    browserSends(cookie);

    const response = await session();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ status: 'refused' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect([...uts.sessions.values()].some(value => value.ended)).toBe(false);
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

  test('a successful stale sign-out also clears the unused bindings', async () => {
    const user = await insertTestUser();
    const pepper = await readWebSessionPepper(user.id);
    const signedIn = await signIn(user.id);
    const credential = signedIn.authority.slice(signedIn.authority.indexOf('=') + 1);
    const first = firstPair(await createBrowserBinding(false));
    const second = firstPair(await createBrowserBinding(false));
    // The session cookie carries the handle and its pepper binding, as the callback issued them.
    const cookie = `kilo-web-session=${credential}; ${first}; ${second}`;
    const response = await end(
      new Request(`${APP}/api/auth/uts/end`, {
        method: 'POST',
        headers: {
          cookie,
          host: 'localhost:3000',
          origin: APP,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'prepare', revokeAllBrowsers: true }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ended' });
    // The sign-out ended the live UTS session and rotated the pepper, not only the cookies.
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
    expect(await readWebSessionPepper(user.id)).not.toBe(pepper);
    const expire = (pair: string) =>
      `${pair.slice(0, pair.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expire(first),
        expire(second),
        'kilo-web-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
      ])
    );
  });

  test('a stale sign-out whose pepper rotated before its UTS end finishes through the handle', async () => {
    const user = await insertTestUser();
    const signedIn = await signIn(user.id);
    const credential = signedIn.authority.slice(signedIn.authority.indexOf('=') + 1);
    const first = firstPair(await createBrowserBinding(false));
    const second = firstPair(await createBrowserBinding(false));
    // A sign-out everywhere that rotated the pepper but has not reached UTS yet: Web refuses the
    // cookie as stale while its handle still holds the session.
    await revokeWebSessions(user.id);
    const cookie = `kilo-web-session=${credential}; ${first}; ${second}`;
    const response = await end(
      new Request(`${APP}/api/auth/uts/end`, {
        method: 'POST',
        headers: {
          cookie,
          host: 'localhost:3000',
          origin: APP,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'prepare', revokeAllBrowsers: true }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(uts.calls.some(call => call.path === '/account/browser-sessions/end-all')).toBe(true);
    expect([...uts.sessions.values()].every(value => value.ended)).toBe(true);
    const expire = (pair: string) =>
      `${pair.slice(0, pair.indexOf('='))}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expire(first),
        expire(second),
        'kilo-web-session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
      ])
    );
  });

  test('a fake-issuer sign-in through the callback writes a durable audit row', async () => {
    const user = await insertTestUser();
    await signIn(user.id);

    const rows = (
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).filter(row => row.action === 'auth.sign_in');
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'success',
        method: 'uts',
        user_id: user.id,
      }),
    ]);
  });

  test('a blocked account refusal through the real callback writes a durable failure row', async () => {
    const user = await insertTestUser({ blocked_reason: 'fixture-block' });
    const { request } = await pendingBrowserFlow(user.id);
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    try {
      expect((await request()).status).toBe(403);
      const rows = (
        await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
      ).filter(row => row.action === 'auth.sign_in');
      expect(rows).toEqual([
        expect.objectContaining({
          action: 'auth.sign_in',
          outcome: 'failure',
          method: 'uts',
          failure_reason: 'account_blocked',
          user_id: user.id,
        }),
      ]);
      expect(events).toEqual([
        expect.objectContaining({
          action: 'auth.sign_in',
          outcome: 'failure',
          userId: user.id,
          stored: true,
          persisted: true,
        }),
      ]);
    } finally {
      setAuthActionSinkForTest(null);
    }
  });

  test('a refused exchange through the real callback logs without a durable row', async () => {
    const user = await insertTestUser();
    const { request } = await pendingBrowserFlow(user.id);
    uts.failNext('/token', 400, { error: 'invalid_grant' });
    const events: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => events.push(event));
    const before = await db.select().from(auth_audit_logs);
    try {
      expect((await request()).status).toBe(400);
      expect(await db.select().from(auth_audit_logs)).toHaveLength(before.length);
      expect(events).toEqual([
        expect.objectContaining({
          action: 'auth.sign_in',
          outcome: 'failure',
          userId: null,
          stored: false,
          persisted: false,
        }),
      ]);
    } finally {
      setAuthActionSinkForTest(null);
    }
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
      expect(
        events.map(event => [
          event.action,
          event.outcome,
          event.method,
          event.userId,
          event.persisted,
        ])
      ).toEqual([['auth.sign_out', 'success', 'uts', user.id, true]]);
      const signOutRows = (
        await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
      ).filter(row => row.action === 'auth.sign_out');
      expect(signOutRows).toEqual([
        expect.objectContaining({
          action: 'auth.sign_out',
          outcome: 'success',
          method: 'uts',
          user_id: user.id,
        }),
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

  test('sign out everywhere ends every issuer session of the account, and an unconfirmed end-all is never success', async () => {
    const END_ALL_PATH = '/account/browser-sessions/end-all';
    const endAllCalls = () => uts.calls.filter(call => call.path === END_ALL_PATH);
    const user = await insertTestUser();
    // Browser Y: another browser signed in to the same account.
    await signIn(user.id);
    const { cookie: signInCookie, authority } = await signIn(user.id);
    const cookie = `${signInCookie}; next-auth.session-token=other-account`;
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const issuerSessions = () => {
      const all = [...uts.sessions.values()];
      expect(all).toHaveLength(2);
      return all;
    };

    const receipt = await prepareEnd(cookie, true);
    uts.failNext(END_ALL_PATH, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '7' });
    const failureEvents: AuthActionEvent[] = [];
    setAuthActionSinkForTest(event => failureEvents.push(event));
    const unfinished = await commitEnd(cookie, receipt).finally(() =>
      setAuthActionSinkForTest(null)
    );
    expect(unfinished.status).toBe(503);
    expect(unfinished.headers.get('Retry-After')).toBe('7');
    expect(unfinished.headers.getSetCookie()).toEqual([]);
    expect(uts.calls.some(call => call.path === '/account/browser-sessions/end')).toBe(false);
    // The unconfirmed account-wide sign-out is attributed and durable before the retry.
    expect(failureEvents).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        method: 'uts',
        userId: user.id,
        persisted: true,
      }),
    ]);
    const signOutFailures = (
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).filter(row => row.action === 'auth.sign_out' && row.outcome === 'failure');
    expect(signOutFailures).toEqual([
      expect.objectContaining({
        method: 'uts',
        user_id: user.id,
        failure_reason: expect.any(String),
      }),
    ]);

    // The end-all commit rotated the pepper before UTS failed, so the status read is ended and
    // the UTS handle stays for the explicit retry. No issuer session ended yet.
    const between = await session();
    expect(between.status).toBe(401);
    expect(await between.json()).toEqual({ status: 'ended' });
    expect(between.headers.getSetCookie()).toEqual([]);
    expect(issuerSessions().some(value => value.ended)).toBe(false);
    expect(endAllCalls().map(call => call.status)).toEqual([503]);

    const retried = await commitEnd(cookie, receipt);
    expect(retried.status).toBe(200);
    expect(endAllCalls().map(call => call.status)).toEqual([503, 200]);
    // Browser Y's issuer session ended too, so its next authorization asks for credentials.
    expect(issuerSessions().every(value => value.ended)).toBe(true);
    const cleared = retried.headers.getSetCookie().map(firstPair);
    expect(cleared).toHaveLength(1);
    expect(pairName(cleared[0] ?? '')).toBe(pairName(authority));
  });

  test('signing out this browser only leaves the account’s other issuer sessions live', async () => {
    const user = await insertTestUser();
    await signIn(user.id);
    const { cookie } = await signIn(user.id);
    const ended = await commitEnd(cookie, await prepareEnd(cookie, false));
    expect(ended.status).toBe(200);
    expect([...uts.sessions.values()].map(value => value.ended).sort()).toEqual([false, true]);
    expect(uts.calls.some(call => call.path === '/account/browser-sessions/end-all')).toBe(false);
  });

  test('outside production, after a lost end-all reply and reservation expiry, sign out everywhere answers 503 and a this-browser sign-out completes', async () => {
    const END_ALL_PATH = '/account/browser-sessions/end-all';
    const user = await insertTestUser();
    await signIn(user.id);
    const { cookie } = await signIn(user.id);
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected the signed-in browser authority');
    const expireReservation = () =>
      db
        .update(web_browser_authorities)
        .set({ reservation_expires_at: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));

    uts.failNext(END_ALL_PATH, 503, { error: 'temporarily_unavailable' });
    expect((await commitEnd(cookie, await prepareEnd(cookie, true))).status).toBe(503);
    // UTS had ended every session of the account; only its reply was lost.
    for (const value of uts.sessions.values()) value.ended = true;
    await expireReservation();

    // The handle now ends nothing, so nothing confirms the other browsers ended.
    const everywhere = await commitEnd(cookie, await prepareEnd(cookie, true));
    expect(everywhere.status).toBe(503);
    expect(everywhere.headers.getSetCookie()).toEqual([]);
    await expireReservation();

    const ended = await commitEnd(cookie, await prepareEnd(cookie, false));
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ status: 'ended' });
    expect(uts.calls.filter(call => call.path === END_ALL_PATH).map(call => call.status)).toEqual([
      503, 200,
    ]);
    expect(uts.calls.some(call => call.path === '/internal/subjects/end-browser-sessions')).toBe(
      false
    );
  });

  test.each(['handle already ended', 'Web session expired'] as const)(
    'outside production a sign out everywhere retried after a failed end-all answers 503 when its handle cannot end the others: %s',
    async arm => {
      const user = await insertTestUser();
      // Browser Y, then browser X, both signed in through UTS to the same account.
      await signIn(user.id);
      const { cookie } = await signIn(user.id);
      mockHeaders.mockResolvedValue(new Headers({ cookie }));
      const [other, own] = [...uts.sessions.values()];

      const receipt = await prepareEnd(cookie, true);
      uts.failNext('/account/browser-sessions/end-all', 503, { error: 'temporarily_unavailable' });
      expect((await commitEnd(cookie, receipt)).status).toBe(503);

      if (arm === 'handle already ended') {
        // X's issuer session ended on its own; its end-all would now end nothing.
        own.ended = true;
      } else {
        const selected = await readBrowserAuthority(cookie, false);
        if (selected.kind !== 'current')
          throw new Error('Expected the signed-in browser authority');
        await db
          .update(web_browser_authorities)
          .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
        expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'recoverable' });
      }

      const retried = await commitEnd(cookie, receipt);
      expect(retried.status).toBe(503);
      expect(uts.subjectOperations).toHaveLength(0);
      expect(other.ended).toBe(false);
    }
  );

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

describe('organization resource mint with inherited membership', () => {
  const scope = 'kilo-api:organizations.write';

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
        external_org_id: workosOrganizationId,
        require_seats: false,
      })
      .returning();
    await db.insert(organization_sso_domains).values({ organization_id: parent.id, domain });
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

describe('signup JA4 forwarding on /api/auth/uts/start', () => {
  const JA4 = '  T13D1516H2_8DAAF6CAFE  ';
  const CANONICAL_JA4 = 't13d1516h2_8daaf6cafe';
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    jest.mocked(stsServiceTokenWithin).mockReset();
    jest.mocked(stsServiceTokenWithin).mockResolvedValue('sts-ja4-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function withDeadline<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), 2000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function expectJa4OverlapsAuthorityWrite(
    method:
      | 'createBrowserBindingWithContinuation'
      | 'storeBrowserContinuation'
      | 'recoverBrowserAuthority',
    invoke: () => Promise<Response>
  ) {
    const authorityModule = jest.requireMock<typeof WebBrowserAuthority>(
      '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
    );
    const actual = jest.requireActual<typeof WebBrowserAuthority>(
      '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
    );
    const original = actual[method] as (...args: unknown[]) => Promise<unknown>;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });
    let markWriteEntered!: () => void;
    const writeEntered = new Promise<void>(resolve => {
      markWriteEntered = resolve;
    });
    const spy = jest.spyOn(authorityModule, method) as jest.SpyInstance;
    spy.mockImplementation(async (...args: unknown[]) => {
      markWriteEntered();
      await writeGate;
      return original(...args);
    });
    let releaseJa4!: () => void;
    const ja4Gate = new Promise<void>(resolve => {
      releaseJa4 = resolve;
    });
    let markJa4Entered!: () => void;
    const ja4Entered = new Promise<void>(resolve => {
      markJa4Entered = resolve;
    });
    let ja4Finished = false;
    const calls: string[] = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/internal/signup-ja4')) {
        calls.push(url);
        markJa4Entered();
        await ja4Gate;
        ja4Finished = true;
        return new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const responsePromise = invoke();
      // Neither the authority write nor the JA4 POST may wait for the other to finish before
      // starting, so both must enter while their gates are still held.
      await withDeadline(
        Promise.all([writeEntered, ja4Entered]),
        'JA4 registration did not overlap the authority write'
      );
      expect(ja4Finished).toBe(false);
      expect(calls).toHaveLength(1);
      // Release the fail-open registration before the real authority write runs, so the
      // production signup-JA4 deadline cannot race a slow database write.
      releaseJa4();
      releaseWrite();
      const response = await withDeadline(responsePromise, 'start did not answer');
      expect(response.status).toBe(303);
      expect(calls).toHaveLength(1);
    } finally {
      releaseWrite();
      releaseJa4();
      spy.mockRestore();
    }
  }

  test('starts signup JA4 registration while a fresh binding write is still pending', async () => {
    await expectJa4OverlapsAuthorityWrite('createBrowserBindingWithContinuation', () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  test('starts signup JA4 registration while a continuation write is still pending', async () => {
    const user = await insertTestUser();
    const { binding } = await signIn(user.id);
    // A live authority without its credential cookie is the continuation-store path.
    await expectJa4OverlapsAuthorityWrite('storeBrowserContinuation', () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          cookie: binding,
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  test('starts signup JA4 registration while a recovery write is still pending', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
    await expectJa4OverlapsAuthorityWrite('recoverBrowserAuthority', () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          cookie,
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  async function expectJa4CancelledWhenWriteDoesNotAdmit(
    method:
      | 'createBrowserBindingWithContinuation'
      | 'storeBrowserContinuation'
      | 'recoverBrowserAuthority',
    expectedStatus: number,
    invoke: () => Promise<Response>,
    rejection?: Error
  ) {
    const authorityModule = jest.requireMock<typeof WebBrowserAuthority>(
      '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
    );
    const spy = jest.spyOn(authorityModule, method) as jest.SpyInstance;
    if (rejection !== undefined) spy.mockRejectedValue(rejection);
    else if (method === 'recoverBrowserAuthority') spy.mockResolvedValue(undefined);
    else if (method === 'storeBrowserContinuation') spy.mockResolvedValue(false);
    else spy.mockRejectedValue(new Error('authority write failed'));
    let releaseMint!: () => void;
    const mintGate = new Promise<void>(resolve => {
      releaseMint = resolve;
    });
    let markMintEntered!: () => void;
    const mintEntered = new Promise<void>(resolve => {
      markMintEntered = resolve;
    });
    jest.mocked(stsServiceTokenWithin).mockImplementation(async () => {
      markMintEntered();
      await mintGate;
      return 'sts-ja4-token';
    });
    const calls: string[] = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/internal/signup-ja4')) {
        calls.push(url);
        return new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const responsePromise = invoke();
      await withDeadline(mintEntered, 'JA4 registration did not start');
      // Let the non-admitting write settle and cancel the registration before its mint returns.
      await new Promise<void>(resolve => setImmediate(resolve));
      releaseMint();
      const response = await withDeadline(responsePromise, 'start did not answer');
      expect(response.status).toBe(expectedStatus);
      expect(calls).toHaveLength(0);
      return { response, calls };
    } finally {
      releaseMint();
      spy.mockRestore();
    }
  }

  test('cancels signup JA4 registration when a fresh binding write rejects', async () => {
    await expectJa4CancelledWhenWriteDoesNotAdmit('createBrowserBindingWithContinuation', 503, () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  test('cancels signup JA4 registration when a continuation write is refused', async () => {
    const user = await insertTestUser();
    const { binding } = await signIn(user.id);
    await expectJa4CancelledWhenWriteDoesNotAdmit('storeBrowserContinuation', 429, () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          cookie: binding,
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  test('cancels signup JA4 registration when a continuation write rejects', async () => {
    const user = await insertTestUser();
    const { binding } = await signIn(user.id);
    const { response, calls } = await expectJa4CancelledWhenWriteDoesNotAdmit(
      'storeBrowserContinuation',
      503,
      () =>
        start(
          navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
            cookie: binding,
            'x-vercel-ja4-digest': JA4,
          })
        ),
      new Error('continuation write failed')
    );
    expect(response.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test('cancels signup JA4 registration when a recovery write does not admit', async () => {
    const user = await insertTestUser();
    const { cookie } = await signIn(user.id);
    const selected = await readBrowserAuthority(cookie, false);
    if (selected.kind !== 'current') throw new Error('Expected a current session');
    await db
      .update(web_browser_authorities)
      .set({ expires_at: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(web_browser_authorities.binding_hash, selected.authority.binding_hash));
    await expectJa4CancelledWhenWriteDoesNotAdmit('recoverBrowserAuthority', 503, () =>
      start(
        navigation(`${APP}/api/auth/uts/start?callbackPath=/profile`, {
          cookie,
          'x-vercel-ja4-digest': JA4,
        })
      )
    );
  });

  test('forwards canonical JA4 with the exact transaction tuple on the final admitted redirect', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/internal/signup-ja4')) {
        calls.push({ url, init });
        return new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const response = await start(navigation(url, { 'x-vercel-ja4-digest': JA4 }));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(new URL(uts.issuer).origin);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${new URL(uts.issuer).origin}/internal/signup-ja4`);
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer sts-ja4-token');
    const sentBody = calls[0]?.init?.body;
    expect(typeof sentBody).toBe('string');
    expect(JSON.parse(typeof sentBody === 'string' ? sentBody : '')).toEqual({
      state: location.searchParams.get('state'),
      code_challenge: location.searchParams.get('code_challenge'),
      ja4: CANONICAL_JA4,
    });
  });

  test('skips forwarding without a JA4 digest or on a speculative request, and fails open on 503', async () => {
    const calls: string[] = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/internal/signup-ja4')) {
        calls.push(url);
        return new Response(null, { status: 503 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const url = `${APP}/api/auth/uts/start?callbackPath=/profile`;
    const noDigest = await start(navigation(url));
    expect(noDigest.status).toBe(303);
    expect(calls).toHaveLength(0);
    const binding =
      noDigest.headers
        .getSetCookie()
        .map(firstPair)
        .find(pair => pair.startsWith('kilo-web-binding-')) ?? '';
    expect(binding).not.toBe('');

    const speculative = await start(
      navigation(url, { cookie: binding, 'x-vercel-ja4-digest': JA4, purpose: 'prefetch' })
    );
    expect(speculative.status).toBe(204);
    expect(calls).toHaveLength(0);

    const failedOpen = await start(
      navigation(url, { cookie: binding, 'x-vercel-ja4-digest': JA4 })
    );
    expect(failedOpen.status).toBe(303);
    expect(new URL(failedOpen.headers.get('location') ?? '').origin).toBe(
      new URL(uts.issuer).origin
    );
    expect(failedOpen.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
  });
});
