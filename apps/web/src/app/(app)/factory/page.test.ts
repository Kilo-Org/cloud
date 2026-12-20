import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const mockGetUserFromAuth = jest.fn();
const mockGetFactoryAccess = jest.fn();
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
jest.mock('@/lib/factory/runtime', () => ({ getFactoryAccess: mockGetFactoryAccess }));
jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: ({ title }: { title: string }) => React.createElement('h1', null, title),
}));

const user = { id: 'oauth/factory-user', is_admin: true };

describe('FactoryPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'session',
      authFailedResponse: null,
    });
    mockGetFactoryAccess.mockResolvedValue('allowed');
  });

  it('uses the Cloud PageLayout for an allowed UTS browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'uts_session',
      authFailedResponse: null,
    });
    const { default: FactoryPage } = await import('./page');

    const html = renderToStaticMarkup(await FactoryPage());

    expect(html).toContain('<h1>Factory</h1>');
    expect(html).toContain('No Factory plans yet.');
    expect(mockGetFactoryAccess).toHaveBeenCalledWith(user.id);
  });

  it('shows a generic retry state when Factory is unavailable', async () => {
    mockGetFactoryAccess.mockResolvedValue('unavailable');
    const { default: FactoryPage } = await import('./page');

    expect(renderToStaticMarkup(await FactoryPage())).toContain(
      'Factory is temporarily unavailable.'
    );
  });

  it('does not bypass a denied Factory permission for a Cloud admin', async () => {
    mockGetFactoryAccess.mockResolvedValue('denied');
    const { default: FactoryPage } = await import('./page');

    await expect(FactoryPage()).rejects.toThrow('Not found');
  });

  it('does not check the permission for a non-browser credential', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'human_bearer',
      authFailedResponse: null,
    });
    const { default: FactoryPage } = await import('./page');

    await expect(FactoryPage()).rejects.toThrow('Not found');
    expect(mockGetFactoryAccess).not.toHaveBeenCalled();
  });

  it('sends an unauthenticated visitor to sign-in with the Factory callback', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: { status: 401 } });
    const { default: FactoryPage } = await import('./page');

    await expect(FactoryPage()).rejects.toThrow('Redirect to /users/sign_in?callbackPath=/factory');
    expect(mockGetFactoryAccess).not.toHaveBeenCalled();
  });

  it('preserves the existing retry boundary for an unchecked browser session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: { status: 503 },
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    });
    const { default: FactoryPage } = await import('./page');

    await expect(FactoryPage()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockGetFactoryAccess).not.toHaveBeenCalled();
  });
});
