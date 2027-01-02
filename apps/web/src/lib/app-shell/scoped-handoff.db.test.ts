import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { RequestCookiesAdapter } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { and, eq } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { resetBrowserSessionReadCacheForTest } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import type * as NextHeaders from 'next/headers';
import type * as AuthAudit from '@/lib/auth/auth-audit';
import type * as BrowserSignIn from '@/app/api/auth/uts/start/route';
import type * as BrowserCallback from '@/app/api/auth/uts/callback/route';
import type * as BrowserEnd from '@/app/api/auth/uts/end/route';
import type * as HandoffStart from '@/app/(app-shell)/app-shell/handoff/start/route';
import type * as Handoff from '@/app/(app-shell)/app-shell/handoff/route';
import type * as GithubAppPage from '@/app/(app-shell)/app-shell/github-app/page';
import type * as UnavailablePage from '@/app/(app-shell)/app-shell/unavailable/page';
import type * as ShellPaths from '@/lib/app-shell/shell-paths';
import type * as Session from './session';
import { createAppShellHandoff } from './handoff-token';

jest.mock('next/headers', () => ({ headers: jest.fn(), cookies: jest.fn() }));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual<typeof AuthAudit>('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/components/integrations/GitHubIntegrationDetails', () => ({
  GitHubIntegrationDetails: jest.fn(() => React.createElement('button', null, 'Open GitHub setup')),
}));

const { headers, cookies } = jest.requireMock<typeof NextHeaders>('next/headers');
const { GET: startSignIn } = jest.requireActual<typeof BrowserSignIn>(
  '@/app/api/auth/uts/start/route'
);
const { GET: finishSignIn } = jest.requireActual<typeof BrowserCallback>(
  '@/app/api/auth/uts/callback/route'
);
const { POST: endSignIn } = jest.requireActual<typeof BrowserEnd>('@/app/api/auth/uts/end/route');
const { GET: mint } = jest.requireActual<typeof HandoffStart>(
  '@/app/(app-shell)/app-shell/handoff/start/route'
);
const { GET: redeem } = jest.requireActual<typeof Handoff>(
  '@/app/(app-shell)/app-shell/handoff/route'
);
// The page and outcome JSX compile to `React.createElement`, and Next supplies
// the binding its own build; here it comes from the test.
Object.assign(globalThis, { React });

const { default: AppShellGitHubAppPage } = jest.requireActual<typeof GithubAppPage>(
  '@/app/(app-shell)/app-shell/github-app/page'
);
const { default: AppShellUnavailablePage } = jest.requireActual<typeof UnavailablePage>(
  '@/app/(app-shell)/app-shell/unavailable/page'
);
const { APP_SHELL_SESSION_COOKIE, requireAppShellUser, verifyAppShellSessionToken } =
  jest.requireActual<typeof Session>('./session');
const { isAllowedAppShellSignInCallbackPath } = jest.requireActual<typeof ShellPaths>(
  '@/lib/app-shell/shell-paths'
);

const APP_ORIGIN = 'http://localhost:3000';
const START_PATH = '/app-shell/handoff/start?page=connected-accounts';
const EXPIRED_PATH = '/app-shell/expired';

/**
 * A request the route reads both directly and through `next/headers`. By default
 * it is the user's tap on a page of this origin, the only request that mints.
 */
function browserRequest(path: string, cookie = '', extra: Record<string, string> = {}) {
  const request = new NextRequest(new URL(path, APP_ORIGIN), {
    headers: {
      cookie,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'sec-fetch-user': '?1',
      ...extra,
    },
  });
  jest.mocked(headers).mockResolvedValue(request.headers);
  return request;
}

function location(response: Response): string {
  const value = response.headers.get('location');
  if (!value) throw new Error(`Missing redirect, status ${response.status}`);
  return value;
}

const SIGN_IN_PATH = `/app-shell/sign-in?${new URLSearchParams({ callbackPath: START_PATH })}`;

async function signIn(uts: FakeUts, subject: string): Promise<string> {
  const startPath = '/api/auth/uts/start';
  const started = await startSignIn(browserRequest(startPath));
  const startCookies = started.headers.getSetCookie().map(header => header.split(';')[0]);
  const bindingCookie = startCookies.find(pair => pair.includes('kilo-web-binding-'));
  const transaction = startCookies.find(pair => pair.includes('kilo-web-tx'));
  if (!bindingCookie) throw new Error('Expected browser binding cookie');
  const authorization = new URL(location(started));
  const state = authorization.searchParams.get('state');
  const challenge = authorization.searchParams.get('code_challenge');
  const callbackUri = authorization.searchParams.get('redirect_uri');
  if (!transaction || !state || !challenge || !callbackUri) throw new Error('Expected PKCE start');
  const code = uts.issueCode(subject, callbackUri, challenge);
  const callback = await finishSignIn(
    browserRequest(
      `${callbackUri}?${new URLSearchParams({ state, code, iss: uts.issuer })}`,
      `${bindingCookie}; ${transaction}`
    )
  );
  expect(callback.status).toBe(303);
  const published = callback.headers.getSetCookie().map(header => header.split(';')[0]);
  expect(published.some(pair => pair.startsWith('kilo-web-authority-'))).toBe(true);
  expect(published.some(pair => pair.startsWith('kilo-web-session='))).toBe(false);
  const jar = new Map<string, string>();
  for (const pair of [bindingCookie, ...published]) {
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);
    if (separator === pair.length - 1) jar.delete(name);
    else jar.set(name, pair);
  }
  return [...jar.values()].join('; ');
}

async function readShell(browserCookie: string, shellCookie: string) {
  const request = browserRequest(
    '/app-shell/connected-accounts',
    `${browserCookie}; ${shellCookie}`
  );
  jest.mocked(headers).mockResolvedValue(request.headers);
  jest.mocked(cookies).mockResolvedValue(RequestCookiesAdapter.seal(request.cookies));
  return requireAppShellUser();
}

async function endSession(cookie: string) {
  const end = (body: Record<string, unknown>) =>
    endSignIn(
      new Request(`${APP_ORIGIN}/api/auth/uts/end`, {
        method: 'POST',
        headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  const prepared = await end({ action: 'prepare', revokeAllBrowsers: false });
  expect(prepared.status).toBe(200);
  const { receipt } = await prepared.json();
  const ended = await end({ action: 'commit', receipt });
  expect(ended.status).toBe(200);
  await expect(ended.json()).resolves.toEqual({ status: 'ended' });
}

async function installIssuer() {
  const key = await generateKiloWebTestKey();
  const uts = createFakeUts(key);
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_SESSIONS: 'on',
    UTS_KILO_WEB_CLIENT_KEY: key.privateJwk,
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
  return uts;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('app-shell hand-off with scoped sign-in', () => {
  test('redeems using the authority cookie published by the scoped sign-in callback', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const session = uts.sessions.values().next().value;
    if (!session) throw new Error('Missing issuer session');
    const token = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/connected-accounts',
      utsSessionId: session.session_id,
    });
    const response = await redeem(
      browserRequest(`/app-shell/handoff?${new URLSearchParams({ token })}`, browser)
    );
    expect(location(response)).toBe('/app-shell/connected-accounts');
  });

  test('the callback publishes the only browser credential that can mint, redeem and read the shell', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser({ web_session_pepper: 'original-pepper' });
    const original = await signIn(uts, user.id);
    const other = await signIn(uts, user.id);
    expect(location(await mint(browserRequest(START_PATH)))).toBe(SIGN_IN_PATH);
    expect(
      location(
        await mint(browserRequest(START_PATH, original, { authorization: 'Bearer synthetic' }))
      )
    ).toBe(EXPIRED_PATH);
    expect(
      location(await mint(browserRequest('/app-shell/handoff/start?page=credits', original)))
    ).toBe(EXPIRED_PATH);
    const generation = original.split('; ').find(pair => pair.startsWith('kilo-web-authority-'));
    if (!generation) throw new Error('Missing published authority cookie');
    // A generation without its binding can never be resolved again, so it mints nothing
    // and signs in afresh instead of offering a retry that cannot succeed.
    expect(location(await mint(browserRequest(START_PATH, generation)))).toBe(SIGN_IN_PATH);

    const handoff = location(await mint(browserRequest(START_PATH, original)));
    expect(new URL(handoff, APP_ORIGIN).pathname).toBe('/app-shell/handoff');
    const refused = await redeem(browserRequest(handoff, other));
    expect(location(refused)).toBe(EXPIRED_PATH);
    expect(refused.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();

    const opened = await redeem(browserRequest(handoff, original));
    expect(location(opened)).toBe('/app-shell/connected-accounts');
    const token = opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value;
    if (!token) throw new Error('Missing shell cookie');
    expect(await verifyAppShellSessionToken(token)).toMatchObject({
      userId: user.id,
      utsSessionId: expect.any(String),
    });
    const shellCookie = `${APP_SHELL_SESSION_COOKIE}=${token}`;
    await expect(readShell(other, shellCookie)).resolves.toBeNull();
    await expect(readShell(original, shellCookie)).resolves.toMatchObject({ id: user.id });
    expect(location(await redeem(browserRequest(handoff, original)))).toBe(EXPIRED_PATH);

    const pending = location(await mint(browserRequest(START_PATH, original)));
    await endSession(original);
    expect(
      uts.calls.some(call => call.path === '/account/browser-sessions/end' && call.status === 200)
    ).toBe(true);
    const [account] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(account.pepper).toBe('original-pepper');
    await expect(readShell(original, shellCookie)).resolves.toBeNull();
    expect(location(await redeem(browserRequest(pending, original)))).toBe(EXPIRED_PATH);
  });

  test('refuses legacy unbound hand-offs and validates bound tokens after rollback', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const session = uts.sessions.values().next().value;
    if (!session) throw new Error('Missing issuer session');
    const boundPath = location(await mint(browserRequest(START_PATH, browser)));
    const legacyToken = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      utsSessionId: session.session_id,
    });
    // Simulate a legacy row minted before hand-offs required a UTS binding.
    await db
      .update(app_shell_handoff_tokens)
      .set({ uts_session_id: null })
      .where(
        and(
          eq(app_shell_handoff_tokens.kilo_user_id, user.id),
          eq(app_shell_handoff_tokens.target_path, '/app-shell/github-app')
        )
      );
    const legacyPath = `/app-shell/handoff?${new URLSearchParams({ token: legacyToken })}`;

    const unknown = await redeem(browserRequest('/app-shell/handoff?token=unknown', browser));
    expect(location(unknown)).toBe(EXPIRED_PATH);
    const legacy = await redeem(browserRequest(legacyPath, browser));
    expect(location(legacy)).toBe(EXPIRED_PATH);
    expect(legacy.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
    const [legacyRow] = await db
      .select({ consumedAt: app_shell_handoff_tokens.consumed_at })
      .from(app_shell_handoff_tokens)
      .where(
        and(
          eq(app_shell_handoff_tokens.kilo_user_id, user.id),
          eq(app_shell_handoff_tokens.target_path, '/app-shell/github-app')
        )
      );
    expect(legacyRow?.consumedAt).toBeNull();
    // The per-request reuse has expired, so the next handoff asks the issuer again.
    resetBrowserSessionReadCacheForTest();
    uts.failNext('/account/browser-sessions/read', 503, { error: 'temporarily_unavailable' });
    const unavailable = await redeem(browserRequest(boundPath, browser));
    expect(location(unavailable)).toBe(EXPIRED_PATH);
    const recovered = await redeem(browserRequest(boundPath, browser));
    expect(location(recovered)).toBe('/app-shell/connected-accounts');
  });

  test('returns a terminal shell page for an organization deleted after sign-in', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const organization = await createTestOrganization('Deleted shell organization', user.id, 0);
    const browser = await signIn(uts, user.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    const target = `/app-shell/handoff/start?page=organization-sso&organizationId=${organization.id}`;
    const response = await mint(browserRequest(target, browser));
    expect(location(response)).toBe(EXPIRED_PATH);
  });

  test('refuses cross-site, subresource and headerless redemption without spending the hand-off', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const handoff = new URL(location(await mint(browserRequest(START_PATH, browser))), APP_ORIGIN);
    const path = `${handoff.pathname}${handoff.search}`;

    const refusedHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'none' },
      { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-dest': 'iframe' },
      { purpose: 'prefetch' },
      { origin: 'https://evil.example' },
    ];
    for (const headers of refusedHeaders) {
      const refused = await redeem(browserRequest(path, browser, headers));
      expect(location(refused)).toBe(EXPIRED_PATH);
      expect(refused.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
    }
    const headerless = await redeem(
      new NextRequest(new URL(path, APP_ORIGIN), { headers: { cookie: browser } })
    );
    expect(location(headerless)).toBe(EXPIRED_PATH);
    expect(headerless.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();

    const opened = await redeem(browserRequest(path, browser));
    expect(location(opened)).toBe('/app-shell/connected-accounts');
    expect(opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value).toBeTruthy();
  });

  test('a different account cannot redeem a browser-bound hand-off and the owner still can', async () => {
    const uts = await installIssuer();
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const ownerBrowser = await signIn(uts, owner.id);
    const otherBrowser = await signIn(uts, other.id);
    const handoff = new URL(
      location(await mint(browserRequest(START_PATH, ownerBrowser))),
      APP_ORIGIN
    );
    const path = `${handoff.pathname}${handoff.search}`;

    const signedOut = await redeem(browserRequest(path));
    expect(location(signedOut)).toBe(EXPIRED_PATH);
    expect(signedOut.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
    const wrongAccount = await redeem(browserRequest(path, otherBrowser));
    expect(location(wrongAccount)).toBe(EXPIRED_PATH);
    expect(wrongAccount.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();

    const opened = await redeem(browserRequest(path, ownerBrowser));
    expect(location(opened)).toBe('/app-shell/connected-accounts');
    expect(opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value).toBeTruthy();
  });

  test('only the matching browser sees the restricted-account outcome', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const other = await signIn(uts, user.id);
    const handoff = location(await mint(browserRequest(START_PATH, browser)));
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, user.id));

    const wrongBrowser = await redeem(browserRequest(handoff, other));
    expect(location(wrongBrowser)).toBe(EXPIRED_PATH);
    const restricted = await redeem(browserRequest(handoff, browser));
    expect(location(restricted)).toBe('/app-shell/account-unavailable');
    expect(restricted.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();
    expect(location(await redeem(browserRequest(handoff, browser)))).toBe(EXPIRED_PATH);
  });

  test('a live issuer session whose web pepper rotated cannot mint or redeem', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser({ web_session_pepper: 'old-pepper' });
    const browser = await signIn(uts, user.id);
    const handoff = location(await mint(browserRequest(START_PATH, browser)));
    const opened = await redeem(browserRequest(handoff, browser));
    const cookie = opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value;
    if (!cookie) throw new Error('Missing shell cookie');
    const pending = location(await mint(browserRequest(START_PATH, browser)));
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'new-pepper' })
      .where(eq(kilocode_users.id, user.id));
    // The rotated pepper ended this browser's session, so the start asks it to sign in again.
    expect(location(await mint(browserRequest(START_PATH, browser)))).toBe(SIGN_IN_PATH);
    expect(location(await redeem(browserRequest(pending, browser)))).toBe(EXPIRED_PATH);
    await expect(readShell(browser, `${APP_SHELL_SESSION_COOKIE}=${cookie}`)).resolves.toBeNull();
  });
});

describe('app-shell start from the system browser', () => {
  test('sends a signed-out browser to the shell sign-in page, which returns it to the same start query', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const signInRedirect = new URL(location(await mint(browserRequest(START_PATH))), APP_ORIGIN);
    // The full-web sign-in page drops `/app-shell` callbacks, so the browser
    // signs in on the shell page and returns to the start route itself.
    expect(signInRedirect.pathname).toBe('/app-shell/sign-in');
    const callbackPath = signInRedirect.searchParams.get('callbackPath');
    if (!callbackPath) throw new Error('Missing sign-in callback path');
    expect(isAllowedAppShellSignInCallbackPath(callbackPath)).toBe(true);
    expect(callbackPath).toBe(START_PATH);

    const browser = await signIn(uts, user.id);
    const handoff = location(await mint(browserRequest(callbackPath, browser)));
    expect(new URL(handoff, APP_ORIGIN).pathname).toBe('/app-shell/handoff');
    expect(location(await redeem(browserRequest(handoff, browser)))).toBe(
      '/app-shell/connected-accounts'
    );
  });

  // The header set an Android Custom Tab sent when the app opened the start URL.
  const CUSTOM_TAB_OPEN = {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  };

  test('sends the signed-out Custom Tab the app opens to sign in', async () => {
    await installIssuer();
    expect(location(await mint(browserRequest(START_PATH, '', CUSTOM_TAB_OPEN)))).toBe(
      SIGN_IN_PATH
    );
  });

  test('a Custom Tab with a live session never mints until the Continue tap', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const continuePath = location(await mint(browserRequest(START_PATH, browser, CUSTOM_TAB_OPEN)));
    expect(continuePath).toBe('/app-shell/handoff/continue?page=connected-accounts');
    const embedded = { ...CUSTOM_TAB_OPEN, 'sec-fetch-dest': 'iframe' };
    expect(location(await mint(browserRequest(START_PATH, browser, embedded)))).toBe(EXPIRED_PATH);

    const handoff = location(await mint(browserRequest(START_PATH, browser)));
    expect(new URL(handoff, APP_ORIGIN).pathname).toBe('/app-shell/handoff');
    expect(location(await redeem(browserRequest(handoff, browser)))).toBe(
      '/app-shell/connected-accounts'
    );
  });

  test('only the user tap on a page of this origin mints', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const continuePath = '/app-shell/handoff/continue?page=connected-accounts';
    const notTaps: Record<string, string>[] = [
      { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-user': '' },
      { 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-site': 'none' },
      { 'sec-fetch-user': '' },
    ];
    for (const headers of notTaps) {
      expect(location(await mint(browserRequest(START_PATH, browser, headers)))).toBe(continuePath);
    }
  });

  test('a repeated target field is refused', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const repeated = `${START_PATH}&page=github-app`;
    expect(location(await mint(browserRequest(repeated, browser)))).toBe(EXPIRED_PATH);
    expect(location(await mint(browserRequest(repeated, '', CUSTOM_TAB_OPEN)))).toBe(EXPIRED_PATH);
  });
});

/**
 * Walks the system-browser path the app opens for an organization's GitHub App:
 * the Custom Tab lands on Continue, its tap mints, and the hand-off lands on the
 * shell page. Returns the cookie jar the page then reads.
 */
async function openGithubAppAfterContinue(browser: string, organizationId: string) {
  const query = new URLSearchParams({ page: 'github-app', organizationId });
  const open = `/app-shell/handoff/start?${query}`;
  expect(
    location(await mint(browserRequest(open, browser, { 'sec-fetch-site': 'cross-site' })))
  ).toBe(`/app-shell/handoff/continue?${query}`);
  const handoff = location(await mint(browserRequest(open, browser)));
  const opened = await redeem(browserRequest(handoff, browser));
  expect(location(opened)).toBe(`/app-shell/github-app?organizationId=${organizationId}`);
  const token = opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value;
  if (!token) throw new Error('Missing shell cookie');
  return `${browser}; ${APP_SHELL_SESSION_COOKIE}=${token}`;
}

async function renderGithubAppPage(cookie: string, organizationId: string) {
  const request = browserRequest(`/app-shell/github-app?organizationId=${organizationId}`, cookie);
  jest.mocked(headers).mockResolvedValue(request.headers);
  jest.mocked(cookies).mockResolvedValue(RequestCookiesAdapter.seal(request.cookies));
  return renderToStaticMarkup(
    await AppShellGitHubAppPage({ searchParams: Promise.resolve({ organizationId }) })
  );
}

describe('app-shell GitHub App page role gate', () => {
  test('a member who continued is refused with no install action; an owner is permitted', async () => {
    const uts = await installIssuer();
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization('Shell GitHub App organization', owner.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });

    const memberMarkup = await renderGithubAppPage(
      await openGithubAppAfterContinue(await signIn(uts, member.id), organization.id),
      organization.id
    );
    expect(memberMarkup).toContain('Ask an organization owner or admin');
    expect(memberMarkup).toContain(
      'Only an organization owner or admin can install the Kilo GitHub App'
    );
    expect(memberMarkup).not.toContain('Open GitHub setup');

    const ownerMarkup = await renderGithubAppPage(
      await openGithubAppAfterContinue(await signIn(uts, owner.id), organization.id),
      organization.id
    );
    expect(ownerMarkup).toContain('Open GitHub setup');
    expect(ownerMarkup).not.toContain('Ask an organization owner or admin');
  });
});

/**
 * Makes the session read answer 503 for the rest of the test, as a UTS outage
 * does, while leaving every other endpoint live. Returns the restore.
 */
function failSessionReads(uts: FakeUts): { restore: () => void; readCount: () => number } {
  const live = uts.fetch;
  let reads = 0;
  const spy = jest.spyOn(globalThis, 'fetch');
  spy.mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/account/browser-sessions/read')) {
      reads += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 })
      );
    }
    return live(input, init);
  });
  return { restore: () => spy.mockImplementation(live), readCount: () => reads };
}

describe('app-shell start when the session check is unavailable', () => {
  const CUSTOM_TAB = { 'sec-fetch-site': 'cross-site' };
  const UNAVAILABLE_PATH = '/app-shell/unavailable?page=connected-accounts';

  test('a Custom Tab open offers the same entry again, and the retry mints', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const { restore } = failSessionReads(uts);

    const unavailable = await mint(browserRequest(START_PATH, browser, CUSTOM_TAB));
    expect(location(unavailable)).toBe(UNAVAILABLE_PATH);
    expect(unavailable.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();

    restore();
    // The retry page's Try again form is a same-origin tap on the same URL.
    const handoff = location(await mint(browserRequest(START_PATH, browser)));
    expect(new URL(handoff, APP_ORIGIN).pathname).toBe('/app-shell/handoff');
    expect(location(await redeem(browserRequest(handoff, browser)))).toBe(
      '/app-shell/connected-accounts'
    );
  });

  test('the Continue tap is retryable too, with the same start URL', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser();
    const browser = await signIn(uts, user.id);
    const { restore, readCount } = failSessionReads(uts);

    expect(location(await mint(browserRequest(START_PATH, browser)))).toBe(UNAVAILABLE_PATH);
    expect(readCount()).toBe(1);

    restore();
    expect(
      new URL(location(await mint(browserRequest(START_PATH, browser))), APP_ORIGIN).pathname
    ).toBe('/app-shell/handoff');
  });

  test('the retry page submits the same start route with the same target', async () => {
    const markup = renderToStaticMarkup(
      await AppShellUnavailablePage({
        searchParams: Promise.resolve({ page: 'connected-accounts' }),
      })
    );
    expect(markup).toContain('Try again');
    expect(markup).toContain('action="/app-shell/handoff/start"');
    expect(markup).toContain('name="page"');
    expect(markup).toContain('value="connected-accounts"');
  });
});
