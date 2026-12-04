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

const boundHint = { surface: 'uts', internal: false, alreadySignedIn: true } as const;

async function expectUtsEntry(): Promise<void> {
  await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
    /^redirect:\/api\/auth\/uts\/start\?/
  );
  expect(mockRedirect).not.toHaveBeenCalledWith('/users/after-sign-in');
}

describe('a bound but dead UTS handle stays on the UTS entry', () => {
  it.each(['off', 'internal', '10', '100'])(
    'renders the UTS entry at stage %s without redirecting to the app',
    async () => {
      mockEntry.mockResolvedValue(boundHint);
      mockBrowserState.mockResolvedValue({ status: 'ended', retirement: 'pending' });
      await expectUtsEntry();
    }
  );

  it.each(['signed_out', 'refused'] as const)(
    'renders the UTS entry for a %s read',
    async status => {
      mockEntry.mockResolvedValue(boundHint);
      mockBrowserState.mockResolvedValue({ status });
      await expectUtsEntry();
    }
  );

  it('redirects only a live UTS session into the app', async () => {
    mockEntry.mockResolvedValue(boundHint);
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

  it('renders the NextAuth form for an unbound browser at off', async () => {
    mockEntry.mockResolvedValue({ surface: 'nextauth' });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('<h1>Welcome.</h1>');
    expect(mockBrowserState).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});

test('a rollout refusal explicitly shows the legacy form instead of starting UTS again', async () => {
  mockEntry.mockResolvedValue(boundHint);
  const html = renderToStaticMarkup(
    await SignInPage({
      searchParams: Promise.resolve({ entry: 'legacy', callbackPath: '/organizations/new' }),
    })
  );
  expect(html).toContain('<h1>Welcome.</h1>');
  expect(mockRedirect).not.toHaveBeenCalled();
  expect(mockEntry).not.toHaveBeenCalled();
});
