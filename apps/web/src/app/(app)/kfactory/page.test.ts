import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const mockGetUserFromAuth = jest.fn();
const mockGetKFactoryAccess = jest.fn();
const mockRedirect = jest.fn((path: string) => {
  throw new Error(`Redirect to ${path}`);
});

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('Not found');
  },
  redirect: mockRedirect,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: mockGetUserFromAuth }));
jest.mock('@/lib/kfactory/runtime', () => ({ getKFactoryAccess: mockGetKFactoryAccess }));
jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: ({ title }: { title: string }) => React.createElement('h1', null, title),
}));

const user = { id: 'oauth/factory-user', is_admin: true };

describe('KFactoryPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'session',
      authFailedResponse: null,
    });
    mockGetKFactoryAccess.mockResolvedValue('allowed');
  });

  it('uses the Cloud PageLayout for an allowed UTS browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'uts_session',
      authFailedResponse: null,
    });
    const { default: KFactoryPage } = await import('./page');

    const html = renderToStaticMarkup(await KFactoryPage());

    expect(html).toContain('<h1>KFactory</h1>');
    expect(html).toContain('No KFactory plans yet.');
    expect(mockGetKFactoryAccess).toHaveBeenCalledWith(user.id);
  });

  it('shows a generic retry state when KFactory is unavailable', async () => {
    mockGetKFactoryAccess.mockResolvedValue('unavailable');
    const { default: KFactoryPage } = await import('./page');

    expect(renderToStaticMarkup(await KFactoryPage())).toContain(
      'KFactory is temporarily unavailable.'
    );
  });

  it('does not bypass a denied KFactory permission for a Cloud admin', async () => {
    mockGetKFactoryAccess.mockResolvedValue('denied');
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow('Not found');
  });

  it('does not check the permission for a non-browser credential', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'human_bearer',
      authFailedResponse: null,
    });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow('Not found');
    expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
  });

  it('sends an unauthenticated visitor to sign-in with the KFactory callback', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: { status: 401 } });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toThrow(
      'Redirect to /users/sign_in?callbackPath=/kfactory'
    );
    expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
  });

  it('preserves the existing retry boundary for an unchecked browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: { status: 503 },
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    });
    const { default: KFactoryPage } = await import('./page');

    await expect(KFactoryPage()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
  });
});
