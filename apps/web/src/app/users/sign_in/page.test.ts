import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignInPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});
const mockHeaders = jest.fn();

jest.mock('next/navigation', () => ({
  redirect: (path: string) => mockRedirect(path),
}));

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

const START_PATH = '/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in';

beforeEach(() => {
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockRedirect.mockClear();
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

function previewDeployment() {
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = 'preview';
}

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
    expect(html).toContain('Start the sign-in again');
    expect(html).toContain(`href="${START_PATH}"`);
  });

  it.each(['cross-site', 'same-site'])(
    'offers an app-origin Continue action to a %s arrival',
    async fetchSite => {
      mockHeaders.mockResolvedValue(new Headers({ 'sec-fetch-site': fetchSite }));
      const html = renderToStaticMarkup(
        await SignInPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
      );
      expect(html).toContain('Sign in to Kilo.');
      expect(html).toContain(
        'href="/api/auth/uts/start?callbackPath=%2Fusers%2Fafter-sign-in%3FcallbackPath%3D%252Fprofile"'
      );
      expect(mockRedirect).not.toHaveBeenCalled();
    }
  );

  it('disables sign-in on a preview deployment and links to the canonical app', async () => {
    previewDeployment();
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('Sign-in is unavailable here.');
    expect(html).toContain('https://app.kilo.ai');
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
