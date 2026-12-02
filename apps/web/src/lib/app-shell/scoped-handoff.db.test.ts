import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
import type * as Session from './session';

jest.mock('next/headers', () => ({ headers: jest.fn(), cookies: jest.fn() }));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual<typeof AuthAudit>('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(() => Promise.resolve()),
}));

const { headers, cookies } = jest.requireMock<typeof NextHeaders>('next/headers');
const { GET: startSignIn } = jest.requireActual<typeof BrowserSignIn>('@/app/api/auth/uts/start/route');
const { GET: finishSignIn } = jest.requireActual<typeof BrowserCallback>('@/app/api/auth/uts/callback/route');
const { POST: endSignIn } = jest.requireActual<typeof BrowserEnd>('@/app/api/auth/uts/end/route');
const { GET: mint } = jest.requireActual<typeof HandoffStart>('@/app/(app-shell)/app-shell/handoff/start/route');
const { GET: redeem } = jest.requireActual<typeof Handoff>('@/app/(app-shell)/app-shell/handoff/route');
const { APP_SHELL_SESSION_COOKIE, requireAppShellUser, verifyAppShellSessionToken } =
  jest.requireActual<typeof Session>('./session');

const APP_ORIGIN = 'http://localhost:3000';
const START_PATH = '/app-shell/handoff/start?page=connected-accounts';
const EXPIRED_PATH = '/app-shell/expired';

function browserRequest(path: string, cookie = '', headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, APP_ORIGIN), {
    headers: { cookie, 'sec-fetch-site': 'none', ...headers },
  });
}

function location(response: Response): string {
  const value = response.headers.get('location');
  if (!value) throw new Error(`Missing redirect, status ${response.status}`);
  return value;
}

async function signIn(uts: FakeUts, subject: string): Promise<string> {
  const startPath = '/api/auth/uts/start';
  const binding = await startSignIn(browserRequest(startPath));
  const bindingCookie = binding.headers.getSetCookie()[0]?.split(';')[0];
  if (!bindingCookie) throw new Error('Expected browser binding cookie');
  const started = await startSignIn(browserRequest(startPath, bindingCookie));
  const authorization = new URL(location(started));
  const transaction = started.headers.getSetCookie()[0]?.split(';')[0];
  const state = authorization.searchParams.get('state');
  const challenge = authorization.searchParams.get('code_challenge');
  const callbackUri = authorization.searchParams.get('redirect_uri');
  if (!transaction || !state || !challenge || !callbackUri) throw new Error('Expected PKCE start');
  const code = uts.issueCode(subject, callbackUri, challenge);
  const callback = await finishSignIn(
    browserRequest(`${callbackUri}?${new URLSearchParams({ state, code, iss: uts.issuer })}`, `${bindingCookie}; ${transaction}`)
  );
  expect(callback.status).toBe(303);
  const published = callback.headers.getSetCookie().map(header => header.split(';')[0]);
  expect(published.some(pair => pair.startsWith('kilo-web-authority-'))).toBe(true);
  expect(published.some(pair => pair.startsWith('kilo-web-session='))).toBe(false);
  return [bindingCookie, ...published.filter(pair => !pair.endsWith('='))].join('; ');
}

async function readShell(browserCookie: string, shellCookie: string) {
  const request = browserRequest('/app-shell/connected-accounts', `${browserCookie}; ${shellCookie}`);
  jest.mocked(headers).mockResolvedValue(request.headers);
  jest.mocked(cookies).mockResolvedValue(request.cookies);
  return requireAppShellUser();
}

async function endSession(cookie: string) {
  const end = (body: Record<string, unknown>) => endSignIn(new Request(`${APP_ORIGIN}/api/auth/uts/end`, {
    method: 'POST',
    headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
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
    APP_SHELL_HANDOFF_ISSUER: 'uts',
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(uts.fetch);
  return uts;
}

afterEach(() => jest.restoreAllMocks());

describe('app-shell hand-off with scoped sign-in', () => {
  test('the callback publishes the only browser credential that can mint, redeem and read the shell', async () => {
    const uts = await installIssuer();
    const user = await insertTestUser({ web_session_pepper: 'original-pepper' });
    const original = await signIn(uts, user.id);
    const other = await signIn(uts, user.id);
    expect(location(await mint(browserRequest(START_PATH)))).toBe(EXPIRED_PATH);
    expect(location(await mint(browserRequest(START_PATH, original, { authorization: 'Bearer synthetic' })))).toBe(EXPIRED_PATH);
    expect(location(await mint(browserRequest('/app-shell/handoff/start?page=credits', original)))).toBe(EXPIRED_PATH);
    const generation = original.split('; ').find(pair => pair.startsWith('kilo-web-authority-'));
    if (!generation) throw new Error('Missing published authority cookie');
    expect(location(await mint(browserRequest(START_PATH, generation)))).toBe(EXPIRED_PATH);

    const handoff = location(await mint(browserRequest(START_PATH, original)));
    expect(new URL(handoff, APP_ORIGIN).pathname).toBe('/app-shell/handoff');
    const refused = await redeem(browserRequest(handoff, other));
    expect(location(refused)).toBe(EXPIRED_PATH);
    expect(refused.cookies.get(APP_SHELL_SESSION_COOKIE)).toBeUndefined();

    const opened = await redeem(browserRequest(handoff, original));
    expect(location(opened)).toBe('/app-shell/connected-accounts');
    const token = opened.cookies.get(APP_SHELL_SESSION_COOKIE)?.value;
    if (!token) throw new Error('Missing shell cookie');
    expect(await verifyAppShellSessionToken(token)).toMatchObject({ userId: user.id, utsSessionId: expect.any(String) });
    const shellCookie = `${APP_SHELL_SESSION_COOKIE}=${token}`;
    await expect(readShell(other, shellCookie)).resolves.toBeNull();
    await expect(readShell(original, shellCookie)).resolves.toMatchObject({ id: user.id });
    expect(location(await redeem(browserRequest(handoff, original)))).toBe(EXPIRED_PATH);

    const pending = location(await mint(browserRequest(START_PATH, original)));
    await endSession(original);
    expect(uts.calls.some(call => call.path === '/account/browser-sessions/end' && call.status === 200)).toBe(true);
    const [account] = await db.select({ pepper: kilocode_users.web_session_pepper }).from(kilocode_users).where(eq(kilocode_users.id, user.id));
    expect(account.pepper).toBe('original-pepper');
    await expect(readShell(original, shellCookie)).resolves.toBeNull();
    expect(location(await redeem(browserRequest(pending, original)))).toBe(EXPIRED_PATH);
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
    await db.update(kilocode_users).set({ web_session_pepper: 'new-pepper' }).where(eq(kilocode_users.id, user.id));
    expect(location(await mint(browserRequest(START_PATH, browser)))).toBe(EXPIRED_PATH);
    expect(location(await redeem(browserRequest(pending, browser)))).toBe(EXPIRED_PATH);
    await expect(readShell(browser, `${APP_SHELL_SESSION_COOKIE}=${cookie}`)).resolves.toBeNull();
  });
});
