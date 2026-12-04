import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignInPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});
const mockHeaders = jest.fn();
const mockEntry = jest.fn();
const mockBrowserState = jest.fn();

jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => ({
  utsSignInEntry: (...args: unknown[]) => mockEntry(...args),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: () => mockBrowserState(),
}));
jest.mock('@/components/auth/SignInForm', () => ({
  SignInForm: ({ title }: { title: string }) => React.createElement('h1', null, title),
}));
jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) =>
    React.createElement('button', null, children),
}));
jest.mock('@/lib/auth/auth-page-wrapper', () => ({
  getAuthPageProps: async () => ({ params: {}, error: undefined, accountMismatch: undefined }),
}));
jest.mock('@/lib/getSignInCallbackUrl', () => ({
  __esModule: true,
  default: () => '/users/after-sign-in',
}));

beforeEach(() => {
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockEntry.mockReset();
  mockBrowserState.mockReset();
  mockRedirect.mockClear();
});

const signedInHint = { surface: 'uts', internal: false, alreadySignedIn: true } as const;

describe('a stale UTS handle cannot loop', () => {
  it.each(['off', 'internal', '10', '100'])(
    'sends an ended handle at stage %s to the reset route, never the app',
    async () => {
      mockEntry.mockResolvedValue(signedInHint);
      mockBrowserState.mockResolvedValue({ status: 'ended', retirement: 'pending' });
      await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
        'redirect:/api/auth/uts/reset'
      );
    }
  );

  it.each(['signed_out', 'refused'] as const)(
    'sends a %s session to the reset route',
    async status => {
      mockEntry.mockResolvedValue(signedInHint);
      mockBrowserState.mockResolvedValue({ status });
      await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
        'redirect:/api/auth/uts/reset'
      );
    }
  );

  it('renders the NextAuth form on the reset landing without another redirect', async () => {
    mockEntry.mockResolvedValue(signedInHint);
    mockBrowserState.mockResolvedValue({ status: 'ended', retirement: 'pending' });
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ uts_reset: '1' }) })
    );
    expect(html).toContain('<h1>Welcome.</h1>');
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('redirects a live UTS session into the app', async () => {
    mockEntry.mockResolvedValue(signedInHint);
    mockBrowserState.mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });
    await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/users/after-sign-in'
    );
  });
});
