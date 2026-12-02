import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SignInPage from './page';

const mockRedirect = jest.fn((path: string) => {
  throw new Error(`redirect:${path}`);
});

jest.mock('next/navigation', () => ({
  redirect: (path: string) => mockRedirect(path),
}));

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

beforeEach(() => {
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
      'redirect:/api/auth/uts/start'
    );
    expect(mockRedirect).toHaveBeenCalledWith('/api/auth/uts/start');
  });

  it('carries a validated callback path into the UTS sign-in', async () => {
    await expect(
      SignInPage({ searchParams: Promise.resolve({ callbackPath: '/profile' }) })
    ).rejects.toThrow('redirect:/api/auth/uts/start?callbackPath=%2Fprofile');
  });

  it('shows a UTS error with a retry instead of a legacy form', async () => {
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: 'access_denied' }) })
    );
    expect(html).toContain('The sign-in did not finish.');
    expect(html).toContain('Start the sign-in again');
    expect(html).toContain('href="/api/auth/uts/start"');
  });

  it('disables sign-in on a preview deployment and links to the canonical app', async () => {
    previewDeployment();
    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({}) })
    );
    expect(html).toContain('Sign-in is unavailable here.');
    expect(html).toContain('https://app.kilo.ai');
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
