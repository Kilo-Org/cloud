import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignInPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});
const mockHeaders = jest.fn();
const mockBrowserState = jest.fn();

jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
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
  mockHeaders
    .mockReset()
    .mockResolvedValue(new Headers({ cookie: 'kilo-web-session=synthetic-handle' }));
  mockBrowserState.mockReset();
  mockRedirect.mockClear();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
  });
});
afterEach(() => jest.restoreAllMocks());

async function expectUtsEntry(): Promise<void> {
  await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
    /^redirect:\/api\/auth\/uts\/start\?/
  );
  expect(mockRedirect).not.toHaveBeenCalledWith('/users/after-sign-in');
}

describe('a bound but dead UTS handle stays on the UTS entry', () => {
  it('renders the UTS entry without redirecting to the app', async () => {
    mockBrowserState.mockResolvedValue({ status: 'signed_out', retirement: 'pending' });
    await expectUtsEntry();
  });

  it.each(['signed_out', 'refused'] as const)(
    'renders the UTS entry for a %s read',
    async status => {
      mockBrowserState.mockResolvedValue({ status });
      await expectUtsEntry();
    }
  );

  it('offers retry instead of a new sign-in when the browser session cannot be checked', async () => {
    mockBrowserState.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 7 });
    await expect(SignInPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      name: 'SessionCheckUnavailableError',
      retryAfterSeconds: 7,
    });
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('redirects only a live UTS session into the app', async () => {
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

  it('renders the NextAuth form where the deployment does not serve UTS', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('<h1>Welcome.</h1>');
    expect(mockBrowserState).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
