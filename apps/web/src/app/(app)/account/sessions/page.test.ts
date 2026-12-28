import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';

const mockGetUserFromAuth = jest.fn<(options?: unknown) => Promise<{ user: { id: string } }>>();
const mockUserOrRedirect = jest.fn<
  (auth: { user: { id: string } }, url: string, options?: unknown) => Promise<{ id: string }>
>(async auth => auth.user);
const mockCardReference = jest.fn<() => Promise<string | null>>();
const mockOrganizations = jest.fn<() => Promise<{ organizationId: string; name: string }[]>>();
const mockListSignedInDevicesForRender =
  jest.fn<
    (options: {
      userId: string;
      auth: { user: { id: string } };
      sessionRef: string | null;
      cookieHeader: string | null;
      signal?: AbortSignal;
    }) => Promise<unknown>
  >();
const mockDevices = jest.fn(() => null);
const mockSessionsPageContent = jest.fn(() => null);
const mockHeaders = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
  userOrRedirect: mockUserOrRedirect,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockCardReference,
  listSignedInDevicesForRender: mockListSignedInDevicesForRender,
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipNames: mockOrganizations,
}));
jest.mock('@/components/auth/SignedInDevicesCard', () => ({
  SignedInDevicesCard: mockDevices,
}));
jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('./SessionsPageContent', () => ({
  SessionsPageContent: mockSessionsPageContent,
}));

type PageElementProps = {
  children?: React.ReactNode;
  className?: string;
  state?: Parameters<typeof hydrate>[1];
};
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

const CHROME_MACOS =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function loadPage() {
  return (await import('./page')).default;
}

describe('SessionsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-1' } });
    mockCardReference.mockResolvedValue(null);
    mockListSignedInDevicesForRender.mockResolvedValue(null);
    mockOrganizations.mockResolvedValue([
      { organizationId: 'org-1', name: 'Acme Corp' },
      { organizationId: 'org-2', name: 'Acme Studio' },
    ]);
    mockHeaders.mockResolvedValue(new Headers({ 'user-agent': CHROME_MACOS }) as never);
  });

  it('captures request headers before async auth I/O and passes them to redirect handling', async () => {
    const requestHeaders = new Headers({ 'user-agent': CHROME_MACOS });
    let phase: 'render' | 'after' = 'render';
    mockHeaders.mockImplementation(async () => {
      if (phase === 'after') throw new Error('headers() called during after()');
      return requestHeaders as never;
    });
    mockGetUserFromAuth.mockImplementation(async () => {
      phase = 'after';
      return { user: { id: 'user-1' } };
    });
    mockCardReference.mockResolvedValue(null);
    const SessionsPage = await loadPage();

    await SessionsPage();

    expect(mockHeaders).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    });
    expect(mockUserOrRedirect).toHaveBeenCalledWith({ user: { id: 'user-1' } }, '/users/sign_in', {
      requestHeaders,
    });
  });

  it('keeps the existing session controls when this browser cannot manage newer devices', async () => {
    const SessionsPage = await loadPage();

    const page = await SessionsPage();
    const content = collectElements(page).find(element => element.type === mockSessionsPageContent);

    expect(collectElements(page).some(element => element.type === mockDevices)).toBe(false);
    expect(
      collectElements(page).some(
        element =>
          element.props.children ===
          'This browser can’t list devices that use the newer sign-in method.'
      )
    ).toBe(true);
    expect(content?.props).toEqual({
      currentBrowserLabel: 'Chrome on macOS',
      currentUserId: 'user-1',
    });
  });

  it('also shows issuer-managed devices with the current browser reference', async () => {
    mockCardReference.mockResolvedValue('browser-ref');
    mockHeaders.mockResolvedValue(new Headers() as never);
    const SessionsPage = await loadPage();

    const page = await SessionsPage();
    const content = collectElements(page).find(element => element.type === mockSessionsPageContent);

    expect(content?.props).toEqual({ currentBrowserLabel: null, currentUserId: 'user-1' });
    const devices = collectElements(page).find(element => element.type === mockDevices);
    expect(devices?.props).toMatchObject({
      sessionRef: 'browser-ref',
      organizations: [
        { id: 'org-1', name: 'Acme Corp' },
        { id: 'org-2', name: 'Acme Studio' },
      ],
    });
  });

  it('prefetches issuer-managed devices into HydrationBoundary for the current session', async () => {
    mockCardReference.mockResolvedValue('browser-ref');
    const devices = [
      {
        sid: '11111111-1111-4111-8111-111111111111',
        client_id: 'kilo-cli',
        device_label: 'MacBook Pro CLI',
        platform: 'darwin',
        org: null,
        signed_in_at: 1_796_900_000,
        last_used_at: 1_796_910_000,
        expires_at: 1_802_000_000,
      },
    ];
    mockListSignedInDevicesForRender.mockResolvedValue({ status: 'ready', devices });
    const SessionsPage = await loadPage();

    const page = await SessionsPage();
    const elements = collectElements(page);
    expect(mockListSignedInDevicesForRender).toHaveBeenCalledWith({
      userId: 'user-1',
      auth: { user: { id: 'user-1' } },
      sessionRef: 'browser-ref',
      cookieHeader: null,
      signal: expect.any(AbortSignal),
    });
    const boundary = elements.find(element => element.type === HydrationBoundary);
    expect(boundary).toBeDefined();
    const client = new QueryClient();
    const state = boundary?.props.state;
    if (!state) throw new Error('missing hydration state');
    hydrate(client, state);
    expect(client.getQueryData(['uts-signed-in-devices', 'browser-ref'])).toEqual({
      status: 'ready',
      devices,
    });
  });

  it('keeps both device lists available when organization names are unavailable', async () => {
    mockCardReference.mockResolvedValue('browser-ref');
    mockOrganizations.mockRejectedValueOnce(new Error('unavailable'));
    const SessionsPage = await loadPage();
    const elements = collectElements(await SessionsPage());
    expect(elements.some(element => element.type === mockSessionsPageContent)).toBe(true);
    expect(elements.find(element => element.type === mockDevices)?.props).toMatchObject({
      sessionRef: 'browser-ref',
      organizations: [],
    });
  });
});
