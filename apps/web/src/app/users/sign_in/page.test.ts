import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignInPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});
const mockHeaders = jest.fn();
const mockBrowserState = jest.fn();
const mockGetUserFromAuth = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: () => mockBrowserState(),
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));

jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: ({ title, error }: { title: string; error?: string }) =>
    React.createElement(
      'div',
      null,
      React.createElement('h1', null, title),
      error === undefined ? null : React.createElement('p', null, `error:${error}`)
    ),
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

const START_PATH = '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in';

beforeEach(() => {
  mockGetUserFromAuth.mockReset().mockResolvedValue({ user: null });
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockBrowserState.mockReset().mockResolvedValue({ status: 'signed_out' });
  mockRedirect.mockClear();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
  });
});
afterEach(() => jest.restoreAllMocks());

describe('SignInPage', () => {
  it('starts the UTS sign-in with no prior Web session', async () => {
    await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      `redirect:${START_PATH}`
    );
    expect(mockRedirect).toHaveBeenCalledWith(START_PATH);
  });

  it('carries a validated callback path into the after-sign-in route', async () => {
    await expect(
      SignInPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    ).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile'
    );
  });

  it('keeps an integration connect destination that the UTS return path itself refuses', async () => {
    await expect(
      SignInPage({
        searchParams: Promise.resolve({ callbackPath: '/api/integrations/slack/connect' }),
      })
    ).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fapi%252Fintegrations%252Fslack%252Fconnect'
    );
  });

  it('shows a UTS error with a retry instead of a legacy form', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'access_denied' }) })
    );
    expect(html).toContain('The sign-in did not finish.');
    expect(html).toContain('Access Denied');
    expect(html).toContain('Start the sign-in again');
    expect(html).toContain(`href="${START_PATH}"`);
  });

  it('shows specific guidance for a standard OAuth callback error', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'OAuthCallback' }) })
    );
    expect(html).toContain('Sign-In Could Not Be Completed');
    expect(html).toContain('We could not complete sign-in with your provider.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Oops! Something went wrong trying to log in.');
  });

  it('offers Try again for a retryable UTS error', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'SIGN-IN-UNFINISHED' }) })
    );
    expect(html).toContain('The sign-in did not finish.');
    expect(html).toContain('Try again');
    expect(html).toContain(`href="${START_PATH}"`);
    expect(html).not.toContain('cannot continue');
  });

  it('explains a different next step for a non-retryable error', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'Configuration' }) })
    );
    expect(html).toContain('Sign-In Unavailable');
    expect(html).toContain('cannot continue');
    expect(html).toContain('different');
    expect(html).toContain('organization admin');
    expect(html).toContain('href="/"');
    expect(html).toContain('Start the sign-in again');
  });

  it('shows specific guidance for EMAIL-ALREADY-USED without a Try again retry', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'EMAIL-ALREADY-USED' }) })
    );
    expect(html).toContain('Account Already Exists');
    expect(html).toContain('already exists for this email address');
    expect(html).toContain('cannot continue');
    expect(html).not.toContain('>Try again<');
  });

  it('shows the blocked notice for BLOCKED with no retry action', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'BLOCKED' }) })
    );
    expect(html).toContain('Account Blocked');
    expect(html).not.toContain('The sign-in did not finish.');
    expect(html).not.toContain('Try a different sign-in method');
    expect(html).not.toContain('Start the sign-in again');
    expect(html).not.toContain('>Try again<');
  });

  it('keeps required-method guidance for SIGNUP-STEP-UP on the sign-in surface', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ error: 'SIGNUP-STEP-UP', methods: 'google' }),
      })
    );
    expect(html).toContain('Finish Creating Your Account');
    expect(html).toContain('continue with Google');
    expect(html).not.toContain('>Try again<');
  });

  it.each(['cross-site', 'same-site'])(
    'redirects a %s arrival straight to the start route, which owns the Continue page',
    async fetchSite => {
      mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': fetchSite }));
      await expect(
        SignInPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
      ).rejects.toThrow(
        'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile'
      );
      expect(mockRedirect).toHaveBeenCalledWith(
        '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile'
      );
    }
  );

  it('starts a UTS sign-up for ?signup=true', async () => {
    await expect(SignInPage({ searchParams: Promise.resolve({ signup: 'true' }) })).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3Fsignup%3Dtrue&mode=signup'
    );
  });

  it('redirects a live UTS session, and reads no session without a UTS cookie', async () => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'kilo-web-session=handle' }));
    mockBrowserState.mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });
    await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/users/after-sign-in'
    );
    // `?uts=1` is the reauth opt-in, not a new identity: the page keeps the UTS entry.
    mockRedirect.mockClear();
    await expect(SignInPage({ searchParams: Promise.resolve({ uts: '1' }) })).rejects.toThrow(
      `redirect:${START_PATH}`
    );
    // A retired NextAuth cookie names no UTS session, so the page does not read one.
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=retired' }));
    mockBrowserState.mockClear();
    await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      `redirect:${START_PATH}`
    );
    expect(mockBrowserState).not.toHaveBeenCalled();
  });

  it('keeps attribution in the sign-up callback', async () => {
    await expect(
      SignInPage({
        searchParams: Promise.resolve({
          signup: 'true',
          callbackPath: '/profile',
          source: 'marketing',
          utm_source: 'blog',
        }),
      })
    ).rejects.toThrow(
      'redirect:/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3Fsource%3Dmarketing%26utm_source%3Dblog%26callbackPath%3D%252Fprofile%26signup%3Dtrue&mode=signup'
    );
  });

  it('keeps the specific error guidance in a sign-up error bounce', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({
          signup: 'true',
          error: 'SIGNUP-STEP-UP',
          methods: 'google',
          callbackPath: '/profile',
        }),
      })
    );
    expect(html).toContain('Finish Creating Your Account');
    expect(html).toContain('continue with Google');
    expect(html).toContain('The sign-up did not finish.');
    expect(html).toContain(
      'href="/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile%26signup%3Dtrue&amp;mode=signup"'
    );
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('keeps the blocked notice without a retry in a sign-up error bounce', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ signup: 'true', error: 'BLOCKED' }) })
    );
    expect(html).toContain('Account Blocked');
    expect(html).not.toContain('Start the sign-up again');
    expect(html).not.toContain('>Try again<');
  });

  it('keeps a non-retryable sign-up error bounce non-retryable', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ signup: 'true', error: 'EMAIL-ALREADY-USED' }),
      })
    );
    expect(html).toContain('Account Already Exists');
    expect(html).toContain('cannot continue');
    expect(html).toContain('Start the sign-up again');
    expect(html).not.toContain('>Try again<');
  });

  it('keeps the NextAuth create form and its inline error on the rollback surface', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ signup: 'true', error: 'DIFFERENT-OAUTH' }),
      })
    );
    expect(html).toContain('<h1>Create your account</h1>');
    expect(html).toContain('error:DIFFERENT-OAUTH');
    expect(html).not.toContain('Your account is unchanged');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('warns on a local-only sign-out instead of redirecting straight to the start route', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ signout_scope: 'local', callbackPath: '/profile' }),
      })
    );
    expect(html).toContain(
      'Signed out of this browser. Sign-out on other browsers was not confirmed.'
    );
    expect(html).toContain('>Continue to Kilo<');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('shows no local-only notice without the scope parameter or for another scope', async () => {
    for (const searchParams of [
      { error: 'access_denied' },
      { error: 'access_denied', signout_scope: 'other' },
    ]) {
      const html = renderToStaticMarkup(
        await SignInPage({ searchParams: Promise.resolve(searchParams) })
      );
      expect(html).not.toContain('Signed out of this browser');
    }
  });

  it('shows the local-only notice above the rollback sign-in form', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ signout_scope: 'local' }) })
    );
    expect(html).toContain(
      'Signed out of this browser. Sign-out on other browsers was not confirmed.'
    );
    expect(html).toContain('<h1>Welcome.</h1>');
  });

  it('serves the NextAuth create form for ?signup=true outside a serving deployment', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ signup: 'true', callbackPath: '/profile' }),
      })
    );
    expect(html).toContain('<h1>Create your account</h1>');
    expect(html).not.toContain('/api/auth/uts/start');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a preview deployment serves no UTS sign-in',
      { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' },
    ],
  ])('serves the NextAuth sign-in form, never a UTS start, when %s', async (_case, env) => {
    Object.assign(process.env, env);
    for (const searchParams of [{}, { callbackPath: '/profile' }, { error: 'OAuthCallback' }]) {
      const html = renderToStaticMarkup(
        await SignInPage({ searchParams: Promise.resolve(searchParams) })
      );
      expect(html).toContain('<h1>Welcome.</h1>');
      expect(html).not.toContain('/api/auth/uts/start');
    }
    const sso = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ sso: 'true' }) })
    );
    expect(sso).toContain('<h1>Enterprise SSO</h1>');
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
