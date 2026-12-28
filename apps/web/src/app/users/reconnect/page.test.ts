import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReconnectPage from './page';

const mockHeaders = jest.fn();
const mockGetBrowserSessionState = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('next/navigation', () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: () => mockGetBrowserSessionState(),
}));
jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

beforeEach(() => {
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockGetBrowserSessionState.mockReset().mockResolvedValue({ status: 'signed_out' });
  mockRedirect.mockClear();
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

describe('ReconnectPage', () => {
  it('offers the UTS sign-in to a browser holding only the NextAuth cookie', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'next-auth.session-token=legacy-credential' })
    );
    const html = renderToStaticMarkup(
      await ReconnectPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    );
    expect(html).toContain('Reconnect to Kilo');
    expect(html).toContain(
      'href="/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile"'
    );
    expect(html).not.toContain('legacy-credential');
  });

  it('sends a browser with no legacy credential to sign-in', async () => {
    await expect(
      ReconnectPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    ).rejects.toThrow('redirect:/users/sign_in');
  });

  it('returns an already signed-in browser to its page', async () => {
    mockGetBrowserSessionState.mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: '2026-12-03T00:00:00.000Z',
      isNewUser: false,
    });
    await expect(
      ReconnectPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    ).rejects.toThrow('redirect:/profile');
  });

  it.each([
    ['CRLF', '/cloud\r\nSet-Cookie: a=b'],
    ['NUL control character', '/profile?x=\x00'],
    ['DEL control character', '/cloud\x7f'],
    ['non-ByteString character', '/profile#\u0100'],
    ['surrogate half', '/profile\ud800'],
  ])(
    'falls back to root for a signed-in browser with an invalid callbackPath (%s)',
    async (_label, callbackPath) => {
      mockGetBrowserSessionState.mockResolvedValue({
        status: 'signed_in',
        family: 'uts',
        expires: '2026-12-03T00:00:00.000Z',
        isNewUser: false,
      });
      await expect(
        ReconnectPage({ searchParams: Promise.resolve({ callbackPath }) })
      ).rejects.toThrow('redirect:/');
    }
  );

  it('drops a callbackPath with invalid HTTP header characters from the reconnect link', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'next-auth.session-token=legacy-credential' })
    );
    const html = renderToStaticMarkup(
      await ReconnectPage({
        searchParams: Promise.resolve({ callbackPath: '/cloud\r\nSet-Cookie: a=b' }),
      })
    );
    expect(html).toContain('href="/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in"');
    expect(html).not.toContain('Set-Cookie');
  });

  it('does not offer to replace a legacy cookie while a UTS session cannot be checked', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ cookie: 'next-auth.session-token=legacy; kilo-web-session=synthetic' })
    );
    mockGetBrowserSessionState.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 7 });
    await expect(ReconnectPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      name: 'SessionCheckUnavailableError',
      retryAfterSeconds: 7,
    });
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('has nothing to reconnect on a deployment without browser sessions', async () => {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    await expect(ReconnectPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect:/users/sign_in'
    );
  });
});
