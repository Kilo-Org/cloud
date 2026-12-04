import React from 'react';

const mockHeaders = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT:${path}`);
});

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  hasNextAuthSessionCookie: () => true,
  hasUtsBrowserCookie: () => false,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => ({
  readBrowserSignInStage: jest.fn(),
  utsCallbackMayPublish: jest.fn(),
  utsSignInEntry: jest.fn(),
}));
jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: () => React.createElement('h1', null, 'sso form'),
}));
jest.mock('@/components/auth/UtsSignInButton', () => ({
  UtsSignInButton: ({ children }: { children: React.ReactNode }) =>
    React.createElement('button', null, children),
}));
jest.mock('../components/shell-outcome', () => ({
  ShellOutcome: () => React.createElement('main', null, 'failure'),
}));

import { getBrowserSessionState, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  readBrowserSignInStage,
  utsCallbackMayPublish,
  utsSignInEntry,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import AppShellSignInPage from './page';

const state = jest.mocked(getBrowserSessionState);
const auth = jest.mocked(getUserFromAuth);
const stage = jest.mocked(readBrowserSignInStage);
const mayPublish = jest.mocked(utsCallbackMayPublish);
const entry = jest.mocked(utsSignInEntry);

const tester = { id: 'user-1', google_user_email: 'tester@kilocode.ai' };

beforeEach(() => {
  state.mockReset();
  auth.mockReset();
  stage.mockReset();
  mayPublish.mockReset();
  entry.mockReset();
  mockRedirect.mockClear();
  mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=value' }));
  state.mockResolvedValue({
    status: 'signed_in',
    family: 'nextauth',
    expires: new Date(Date.now() + 60_000).toISOString(),
    isNewUser: false,
  });
  auth.mockResolvedValue({ user: tester } as never);
  entry.mockResolvedValue({ surface: 'nextauth' });
});

const page = () =>
  AppShellSignInPage({ searchParams: Promise.resolve({ uts: '1', callbackPath: '/app-shell' }) });

test('the stage-0 opt-in returns a signed-in browser to the app at off', async () => {
  stage.mockResolvedValue({ kind: 'off' });
  await expect(page()).rejects.toThrow('NEXT_REDIRECT:/app-shell');
  expect(mayPublish).not.toHaveBeenCalled();
});

test('an internal tester continues to the UTS entry', async () => {
  stage.mockResolvedValue({ kind: 'internal' });
  mayPublish.mockResolvedValue(true);
  await expect(page()).resolves.toBeTruthy();
  expect(mayPublish).toHaveBeenCalledWith({ kind: 'internal' }, tester);
  expect(entry).toHaveBeenCalledWith('next-auth.session-token=value', true, null);
});

test('a non-tester at internal is returned to the app', async () => {
  stage.mockResolvedValue({ kind: 'internal' });
  mayPublish.mockResolvedValue(false);
  await expect(page()).rejects.toThrow('NEXT_REDIRECT:/app-shell');
});
