import * as React from 'react';
import { redirect } from 'next/navigation';
import { renderToStaticMarkup } from 'react-dom/server';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import DeviceAuthPage from './page';

// @swc/jest compiles JSX with the classic runtime, and the page imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: jest.fn(),
}));

jest.mock('@/lib/device-auth/device-auth-viewer-token', () => ({
  createDeviceAuthViewerToken: jest.fn(),
}));

jest.mock('@/lib/device-auth/device-auth', () => ({
  getDeviceAuthPendingLinkForRequest: jest.fn(async () => null),
  getDeviceAuthRequest: jest.fn(),
  isDeviceAuthRequestExpired: jest.fn(),
}));

const requestedClient = {
  requesting_client_id: 'client-abc',
  requesting_client_name: 'Claude Desktop',
  requesting_redirect_origin: 'https://client.test',
  status: 'pending',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
};

const mockedRedirect = jest.mocked(redirect);
const mockedGetUserFromAuthOrRedirect = jest.mocked(getUserFromAuthOrRedirect);
const { getDeviceAuthPendingLinkForRequest, getDeviceAuthRequest, isDeviceAuthRequestExpired } =
  jest.requireMock('@/lib/device-auth/device-auth') as {
    getDeviceAuthPendingLinkForRequest: jest.Mock;
    getDeviceAuthRequest: jest.Mock;
    isDeviceAuthRequestExpired: jest.Mock;
  };

describe('DeviceAuthPage missing code handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each([{}, { code: '' }, { code: '   ' }])(
    'redirects malformed device-auth links without authenticating: %j',
    async searchParams => {
      await DeviceAuthPage({ searchParams: Promise.resolve(searchParams) });

      expect(mockedRedirect).toHaveBeenCalledWith('/');
      expect(mockedGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    }
  );
});

describe('DeviceAuthPage requesting client', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuthOrRedirect.mockResolvedValue({
      id: 'user-1',
      google_user_name: 'Ada Lovelace',
      google_user_email: 'ada@kilo.test',
      google_user_image_url: '',
    } as never);
  });

  test('hands the approval page the client the request names', async () => {
    getDeviceAuthRequest.mockResolvedValue(requestedClient);
    isDeviceAuthRequestExpired.mockReturnValue(false);

    const element = (await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'ABCD-1234' }),
    })) as { props: { requestingClient: unknown } };

    expect(element.props.requestingClient).toEqual({
      clientId: 'client-abc',
      clientName: 'Claude Desktop',
      redirectOrigin: 'https://client.test',
    });
  });

  test.each([
    ['lower case without the separator', 'abcd1234'],
    ['a typed space in place of the separator', 'abcd 1234'],
    ['the canonical form', 'ABCD-1234'],
  ])('resolves a code typed as %s', async (_label, typed) => {
    getDeviceAuthRequest.mockResolvedValue(requestedClient);
    isDeviceAuthRequestExpired.mockReturnValue(false);

    const element = (await DeviceAuthPage({
      searchParams: Promise.resolve({ code: typed }),
    })) as { props: { code: string } };

    // The page, its stored lookup and every redirect must use one canonical code.
    expect(element.props.code).toBe('ABCD-1234');
  });

  test('hands no client for a request that names none', async () => {
    getDeviceAuthRequest.mockResolvedValue({
      ...requestedClient,
      requesting_client_id: null,
      requesting_client_name: null,
      requesting_redirect_origin: null,
    });
    isDeviceAuthRequestExpired.mockReturnValue(false);

    const element = (await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'ABCD-1234' }),
    })) as { props: { requestingClient: unknown } };

    expect(element.props.requestingClient).toBeNull();
  });

  test('hands the approval page the pending link the request carries', async () => {
    getDeviceAuthRequest.mockResolvedValue(requestedClient);
    isDeviceAuthRequestExpired.mockReturnValue(false);
    getDeviceAuthPendingLinkForRequest.mockResolvedValue({
      provider: 'github',
      email: 'octo@example.com',
      displayName: 'octocat',
      needsEmailedCode: true,
    });

    const element = (await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'ABCD-1234' }),
    })) as { props: { pendingLink: unknown } };

    expect(element.props.pendingLink).toEqual({
      provider: 'github',
      email: 'octo@example.com',
      displayName: 'octocat',
      needsEmailedCode: true,
    });
    expect(getDeviceAuthPendingLinkForRequest).toHaveBeenCalledWith(requestedClient);
    expect(getDeviceAuthRequest).toHaveBeenCalledTimes(1);
  });

  test('renders the terminal card for a request that can no longer be approved', async () => {
    getDeviceAuthRequest.mockResolvedValue(requestedClient);
    isDeviceAuthRequestExpired.mockReturnValue(true);

    const element = await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'ABCD-1234' }),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain('This sign-in code is invalid or expired');
    expect(html).toContain('start again on your device');
    // The row is read once, after sign-in: an unauthenticated visitor cannot probe codes.
    expect(mockedGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
    expect(getDeviceAuthRequest).toHaveBeenCalledTimes(1);
    expect(getDeviceAuthPendingLinkForRequest).not.toHaveBeenCalled();
  });

  test.each([
    ['an unknown code', null, 'This sign-in code is invalid or expired'],
    ['an approved request', { ...requestedClient, status: 'approved' }, 'already approved'],
    ['a denied request', { ...requestedClient, status: 'denied' }, 'already denied'],
  ])('renders the terminal card for %s', async (_label, row, copy) => {
    getDeviceAuthRequest.mockResolvedValue(row);
    isDeviceAuthRequestExpired.mockReturnValue(false);

    const element = await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'ABCD-1234' }),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain(copy);
    expect(mockedGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
    expect(getDeviceAuthRequest).toHaveBeenCalledTimes(1);
  });

  test('rejects a syntactically invalid code before any database lookup', async () => {
    const element = await DeviceAuthPage({
      searchParams: Promise.resolve({ code: 'nope' }),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain('This sign-in code is invalid or expired');
    expect(getDeviceAuthRequest).not.toHaveBeenCalled();
    expect(mockedGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
  });
});
