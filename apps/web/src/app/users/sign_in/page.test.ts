import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import GlobalError from '../../global-error';
import SignInPage from './page';

const mockGetUserFromAuth = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`Unexpected redirect to ${path}`);
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));

jest.mock('next/navigation', () => ({
  redirect: (path: string) => mockRedirect(path),
}));

beforeEach(() => {
  mockGetUserFromAuth.mockReset().mockResolvedValue({ user: null });
  mockRedirect.mockClear();
});

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: ({
    title,
    error,
    accountMismatch,
  }: {
    title: string;
    error?: string;
    accountMismatch?: { expectedEmail: string; signedInEmail: string };
  }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement('h1', null, title),
      error ? React.createElement('span', { 'data-error': error }) : null,
      accountMismatch
        ? React.createElement('span', {
            'data-account-mismatch': `${accountMismatch.signedInEmail},${accountMismatch.expectedEmail}`,
          })
        : null
    ),
}));

describe('SignInPage titles', () => {
  it.each([
    ['normal email-first sign-in', {}, 'Welcome.'],
    ['existing-provider selection', { email: 'user@example.com' }, 'Welcome.'],
    ['unknown-account selection', { email: 'new@example.com' }, 'Welcome.'],
    ['explicit sign-up', { signup: 'true' }, 'Create your account'],
    ['enterprise SSO', { sso: 'true' }, 'Enterprise SSO'],
  ])('uses %s title', async (_flow, searchParams, expectedTitle) => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve(searchParams) })
    );

    expect(html).toContain(`<h1>${expectedTitle}</h1>`);
  });

  it('forwards an SSO account mismatch to the sign-in form', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: { google_user_email: 'b@example.com' } });
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ sso: 'true', email: 'a@example.com' }) })
    );

    expect(html).toContain('data-account-mismatch="b@example.com,a@example.com"');
  });

  it('forwards no mismatch when the visitor is signed out', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({
        searchParams: Promise.resolve({ sso: 'true', email: 'b@example.com' }),
      })
    );

    expect(html).not.toContain('data-account-mismatch');
  });

  it('redirects an already signed-in visitor when the SSO address matches', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: { google_user_email: 'b@example.com' } });
    await expect(
      SignInPage({ searchParams: Promise.resolve({ sso: 'true', email: 'b@example.com' }) })
    ).rejects.toThrow('Unexpected redirect');
    expect(mockRedirect).toHaveBeenCalledWith(
      '/users/after-sign-in?sso=true&email=b%40example.com'
    );
  });

  it('renders the sign-out notice for a browser a UTS session holds, without a redirect', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: { google_user_email: 'b@example.com' },
      browserSessionFamily: 'uts',
    });
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'SIGN-OUT-REQUIRED' }) })
    );

    expect(html).toContain('data-error="SIGN-OUT-REQUIRED"');
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});

it('refuses to render sign-in during a session check outage and renders the retry view', async () => {
  mockGetUserFromAuth.mockResolvedValue({
    user: null,
    sessionCheckUnavailable: { retryAfterSeconds: 7 },
  });

  const page = SignInPage({ searchParams: Promise.resolve({}) });
  await expect(page).rejects.toMatchObject({ retryAfterSeconds: 7 });
  expect(mockRedirect).not.toHaveBeenCalled();
  const error: unknown = await page.catch((caught: unknown) => caught);
  if (!(error instanceof SessionCheckUnavailableError)) {
    throw new Error('Expected the sign-in page to report an unavailable session check', {
      cause: error,
    });
  }

  // Render the actual Next global error component with the error thrown by the route.
  const savedReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
  Object.assign(globalThis, { React });
  try {
    const html = renderToStaticMarkup(React.createElement(GlobalError, { error }));
    expect(html).toContain('<h2>We couldn&#x27;t check your sign-in</h2>');
    expect(html).toContain('Nothing was signed out.');
    expect(html).toContain('<button type="button">Try again</button>');
    expect(html).not.toMatch(/<(?:form|input)\b/);
  } finally {
    if (savedReact) Object.defineProperty(globalThis, 'React', savedReact);
    else Reflect.deleteProperty(globalThis, 'React');
  }
});
