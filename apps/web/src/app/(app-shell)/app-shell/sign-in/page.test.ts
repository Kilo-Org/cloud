const mockHeaders = jest.fn();
const mockHasNextAuthCookie = jest.fn(() => true);
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT:${path}`);
});

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  hasNextAuthSessionCookie: () => mockHasNextAuthCookie(),
  hasUtsBrowserCookie: () => false,
}));
jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: () => 'nextauth-form',
}));
jest.mock('@/components/auth/UtsSignInButton', () => ({
  UtsSignInButton: () => 'uts-entry',
}));
jest.mock('../components/shell-outcome', () => ({ ShellOutcome: () => null }));

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import AppShellSignInPage from './page';

// The page's JSX compiles with the classic runtime under Jest, which needs a React global.
const globalWithReact = globalThis as typeof globalThis & { React?: typeof React };
globalWithReact.React = React;

const state = jest.mocked(getBrowserSessionState);
const savedDeployment = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

function restoreDeployment() {
  if (savedDeployment.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (savedDeployment.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedDeployment.VERCEL_ENV;
  if (savedDeployment.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = savedDeployment.VERCEL_TARGET_ENV;
}

beforeEach(() => {
  state.mockReset();
  mockRedirect.mockClear();
  restoreDeployment();
  mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=value' }));
  mockHasNextAuthCookie.mockReturnValue(true);
  state.mockResolvedValue({ status: 'signed_out' });
});

afterEach(() => {
  restoreDeployment();
  jest.restoreAllMocks();
});

const page = () =>
  AppShellSignInPage({ searchParams: Promise.resolve({ uts: '1', callbackPath: '/app-shell' }) });

test('a signed-in browser returns to the app, even with the reauth opt-in', async () => {
  state.mockResolvedValue({
    status: 'signed_in',
    family: 'nextauth',
    expires: new Date(Date.now() + 60_000).toISOString(),
    isNewUser: false,
  });
  await expect(page()).rejects.toThrow('NEXT_REDIRECT:/app-shell');
});

test('on an unregistered Vercel preview deployment renders only the NextAuth form', async () => {
  Object.assign(process.env, {
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  });
  const html = renderToStaticMarkup(await page());
  expect(html).toContain('nextauth-form');
  expect(html).not.toContain('uts-entry');
  expect(mockRedirect).not.toHaveBeenCalled();
});

test('on a local development deployment renders only the UTS entry', async () => {
  const html = renderToStaticMarkup(await page());
  expect(html).toContain('uts-entry');
  expect(html).not.toContain('nextauth-form');
  expect(mockRedirect).not.toHaveBeenCalled();
});

test.each([17, null])('keeps an unavailable session on the retry page (%s)', async seconds => {
  state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: seconds });
  const html = renderToStaticMarkup(await page());
  expect(html).toContain('Could not check your sign-in');
  expect(html).toContain(seconds === null ? 'in a moment' : `in ${seconds} seconds`);
  expect(mockRedirect).not.toHaveBeenCalled();
});

test.each(['none', 'same-origin'])(
  'redirects a %s arrival with no session to reconnect straight to the UTS start',
  async fetchSite => {
    mockHasNextAuthCookie.mockReturnValue(false);
    mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': fetchSite }));
    await expect(page()).rejects.toThrow(
      'NEXT_REDIRECT:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fapp-shell&sso=true'
    );
    expect(mockRedirect).toHaveBeenCalledWith(
      '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fapp-shell&sso=true'
    );
  }
);

test('keeps the reconnect button for a direct arrival that still holds a NextAuth session', async () => {
  mockHasNextAuthCookie.mockReturnValue(true);
  mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': 'none' }));
  const html = renderToStaticMarkup(await page());
  expect(html).toContain('uts-entry');
  expect(mockRedirect).not.toHaveBeenCalled();
});

test.each([
  ['next-router-prefetch', { 'next-router-prefetch': '1' }],
  ['purpose prefetch', { purpose: 'prefetch' }],
  ['sec-purpose prefetch', { 'sec-purpose': 'prefetch' }],
  ['sec-purpose prerender', { 'sec-purpose': 'prerender' }],
])(
  'keeps the button for a speculative %s arrival instead of auto-redirecting',
  async (_label, extra) => {
    mockHasNextAuthCookie.mockReturnValue(false);
    mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': 'none', ...extra }));
    const html = renderToStaticMarkup(await page());
    expect(html).toContain('uts-entry');
    expect(mockRedirect).not.toHaveBeenCalled();
  }
);
