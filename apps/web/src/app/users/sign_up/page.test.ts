import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignUpPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});
const mockHeaders = jest.fn();
const mockState = jest.fn();
const mockGetUserFromAuth = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: (...args: unknown[]) => mockState(...args),
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));

jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: ({ title }: { title: string }) => React.createElement('h1', null, title),
}));

jest.mock('next/navigation', () => ({
  redirect: (path: string) => mockRedirect(path),
}));

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

jest.mock('@/components/auth/BlockedNotification', () => ({
  BlockedNotification: () => React.createElement('div', null, 'Account Blocked'),
}));

const START_PATH =
  '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3Fsignup%3Dtrue&mode=signup';

beforeEach(() => {
  mockGetUserFromAuth.mockReset().mockResolvedValue({ user: null });
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockState.mockReset();
  mockRedirect.mockClear();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
  });
});
afterEach(() => jest.restoreAllMocks());

describe('SignUpPage', () => {
  it('starts a UTS sign-up with the create mode and signup in the callback', async () => {
    await expect(SignUpPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      `redirect:${START_PATH}`
    );
    expect(mockRedirect).toHaveBeenCalledWith(START_PATH);
  });

  it('keeps the existing session when the session check fails', async () => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'kilo-web-session=synthetic-handle' }));
    mockState.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 7 });
    await expect(SignUpPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      name: 'SessionCheckUnavailableError',
      retryAfterSeconds: 7,
    });
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('offers Try again for a retryable error', async () => {
    const html = renderToStaticMarkup(
      await SignUpPage({ searchParams: Promise.resolve({ error: 'OAuthCallback' }) })
    );
    expect(html).toContain('Sign-In Could Not Be Completed');
    expect(html).toContain('We could not complete sign-in with your provider.');
    expect(html).toContain('The sign-up did not finish.');
    expect(html).toContain('Try again');
    expect(html).toContain(`href="${START_PATH.replaceAll('&', '&amp;')}"`);
  });

  it('explains a different next step for a non-retryable error', async () => {
    const html = renderToStaticMarkup(
      await SignUpPage({ searchParams: Promise.resolve({ error: 'account_refused' }) })
    );
    expect(html).toContain('cannot continue');
    expect(html).toContain('different');
    expect(html).toContain('organization admin');
    expect(html).toContain('href="/"');
  });

  it('shows specific guidance for EMAIL-ALREADY-USED without a Try again retry', async () => {
    const html = renderToStaticMarkup(
      await SignUpPage({ searchParams: Promise.resolve({ error: 'EMAIL-ALREADY-USED' }) })
    );
    expect(html).toContain('Account Already Exists');
    expect(html).toContain('cannot continue');
    expect(html).not.toContain('>Try again<');
  });

  it('shows the blocked notice for BLOCKED with no retry action', async () => {
    const html = renderToStaticMarkup(
      await SignUpPage({ searchParams: Promise.resolve({ error: 'BLOCKED' }) })
    );
    expect(html).toContain('Account Blocked');
    expect(html).not.toContain('The sign-up did not finish.');
    expect(html).not.toContain('Try a different sign-in method');
    expect(html).not.toContain('Start the sign-up again');
    expect(html).not.toContain('>Try again<');
  });

  it('keeps required-method guidance for SIGNUP-STEP-UP', async () => {
    const html = renderToStaticMarkup(
      await SignUpPage({
        searchParams: Promise.resolve({ error: 'SIGNUP-STEP-UP', methods: 'google' }),
      })
    );
    expect(html).toContain('Finish Creating Your Account');
    expect(html).toContain('continue with Google');
    expect(html).not.toContain('>Try again<');
  });

  it('keeps attribution in the callback and drops repeated one-value names', async () => {
    await expect(
      SignUpPage({
        searchParams: Promise.resolve({
          callbackPath: '/profile',
          source: 'marketing',
          utm_source: 'blog',
          mode: 'signup',
        }),
      })
    ).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3Fsource%3Dmarketing%26utm_source%3Dblog%26callbackPath%3D%252Fprofile%26signup%3Dtrue&mode=signup'
    );
  });

  it('keeps the NextAuth create form when the deployment does not serve UTS sign-in', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const html = renderToStaticMarkup(
      await SignUpPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    );
    expect(html).toContain('<h1>Create your account</h1>');
    expect(html).not.toContain('/api/auth/uts/start');
    expect(mockState).not.toHaveBeenCalled();
  });

  it('redirects a cross-site arrival straight to the start route, which owns the Continue page', async () => {
    mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': 'cross-site' }));
    await expect(
      SignUpPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    ).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile%26signup%3Dtrue&mode=signup'
    );
    expect(mockRedirect).toHaveBeenCalledWith(
      '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile%26signup%3Dtrue&mode=signup'
    );
  });

  it('redirects a live session into the app with signup in the callback', async () => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'kilo-web-session=synthetic-handle' }));
    mockState.mockResolvedValue({ status: 'signed_in' });
    await expect(SignUpPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/users/after-sign-in?signup=true'
    );
  });
});
