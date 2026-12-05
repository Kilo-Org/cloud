const mockHeaders = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT:${path}`);
});

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  hasNextAuthSessionCookie: () => true,
  hasUtsBrowserCookie: () => false,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin', () => ({
  utsSignInEntry: jest.fn(),
}));
jest.mock('@/components/auth/SignInForm', () => ({ SignInForm: () => null }));
jest.mock('@/components/auth/UtsSignInButton', () => ({ UtsSignInButton: () => null }));
jest.mock('../components/shell-outcome', () => ({ ShellOutcome: () => null }));

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { utsSignInEntry } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import AppShellSignInPage from './page';

// The page's JSX compiles with the classic runtime under Jest, which needs a React global.
const globalWithReact = globalThis as typeof globalThis & { React?: typeof React };
globalWithReact.React = React;

const state = jest.mocked(getBrowserSessionState);
const entry = jest.mocked(utsSignInEntry);

beforeEach(() => {
  state.mockReset();
  entry.mockReset();
  mockRedirect.mockClear();
  mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=value' }));
  state.mockResolvedValue({
    status: 'signed_in',
    family: 'nextauth',
    expires: new Date(Date.now() + 60_000).toISOString(),
    isNewUser: false,
  });
  entry.mockResolvedValue({ surface: 'nextauth' });
});

const page = () =>
  AppShellSignInPage({ searchParams: Promise.resolve({ uts: '1', callbackPath: '/app-shell' }) });

test('a signed-in browser returns to the app, even with the reauth opt-in', async () => {
  await expect(page()).rejects.toThrow('NEXT_REDIRECT:/app-shell');
  expect(entry).not.toHaveBeenCalled();
});

test('an anonymous browser gets the sign-in entry', async () => {
  state.mockResolvedValue({ status: 'signed_out' });
  await expect(page()).resolves.toBeTruthy();
  expect(entry).toHaveBeenCalledWith('next-auth.session-token=value', true);
});

test.each([17, null])('keeps an unavailable session on the retry page (%s)', async seconds => {
  state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: seconds });
  const html = renderToStaticMarkup(await page());
  expect(html).toContain('Could not check your sign-in');
  expect(html).toContain(seconds === null ? 'in a moment' : `in ${seconds} seconds`);
  expect(entry).not.toHaveBeenCalled();
  expect(mockRedirect).not.toHaveBeenCalled();
});
