import React from 'react';
import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockRequireAppShellUser = jest.fn<() => Promise<{ id: string } | null>>();
const mockGetUserFromAuth =
  jest.fn<(options: unknown) => Promise<{ user: { id: string } | null }>>();
const mockGetCredentialCardReference =
  jest.fn<(userId: string, auth?: unknown) => Promise<string | null>>();
const mockLoadEffectiveMembershipNames =
  jest.fn<() => Promise<{ organizationId: string; name: string }[]>>();
const mockPrefetchSignedInDevices = jest.fn<
  (
    queryClient: unknown,
    options: {
      userId: string;
      auth: unknown;
      sessionRef: string | null;
      cookieHeader: string | null;
    }
  ) => Promise<void>
>();
const mockCard = jest.fn((_props: Record<string, unknown>) => null);
const mockShellOutcome = jest.fn(
  (_props: { kind: string; title: string; description: string }) => null
);

jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: mockRequireAppShellUser,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipNames: mockLoadEffectiveMembershipNames,
}));
jest.mock('@kilocode/uts-contracts', () => ({
  utsOrganizationDisplayName: (name: string, id: string) => `${name} (${id})`,
}));
jest.mock('@/lib/auth/signed-in-devices-prefetch', () => ({
  prefetchSignedInDevices: mockPrefetchSignedInDevices,
}));
jest.mock('@/components/auth/SignedInDevicesCard', () => ({
  SignedInDevicesCard: mockCard,
}));
jest.mock('../components/shell-outcome', () => ({
  ShellOutcome: mockShellOutcome,
}));

type PageElementProps = {
  children?: React.ReactNode;
  className?: string;
  state?: unknown;
  [key: string]: unknown;
};
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

async function loadPage() {
  return (await import('./page')).default;
}

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellSignedInDevicesPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'session=abc' }));
    mockRequireAppShellUser.mockResolvedValue({ id: 'user-1' });
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-1' } });
    mockGetCredentialCardReference.mockResolvedValue('browser-ref');
    mockLoadEffectiveMembershipNames.mockResolvedValue([{ organizationId: 'org-1', name: 'Acme' }]);
    mockPrefetchSignedInDevices.mockResolvedValue(undefined);
  });

  it('fails closed when the shell session has ended', async () => {
    mockRequireAppShellUser.mockResolvedValue(null);
    const Page = await loadPage();

    const page = await Page();
    const outcome = collectElements(page).find(element => element.type === mockShellOutcome);

    expect(outcome?.props).toMatchObject({
      kind: 'failure',
      title: 'Start again from the Kilo App',
    });
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect(mockCard).not.toHaveBeenCalled();
  });

  it('renders the devices card with sign-in disabled and prefetches for the matching shell user', async () => {
    const Page = await loadPage();

    const page = await Page();
    const card = collectElements(page).find(element => element.type === mockCard);

    expect(mockGetCredentialCardReference).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ user: { id: 'user-1' } })
    );
    expect(mockPrefetchSignedInDevices).toHaveBeenCalledWith(expect.any(Object), {
      userId: 'user-1',
      auth: expect.objectContaining({ user: { id: 'user-1' } }),
      sessionRef: 'browser-ref',
      cookieHeader: 'session=abc',
    });
    expect(card?.props).toMatchObject({
      sessionRef: 'browser-ref',
      canSignIn: false,
      organizations: [{ id: 'org-1', name: 'Acme (org-1)' }],
    });
  });

  it('does not read a browser session reference for a different web user', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: { id: 'user-2' } });
    const Page = await loadPage();

    const page = await Page();
    const card = collectElements(page).find(element => element.type === mockCard);

    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect(mockLoadEffectiveMembershipNames).not.toHaveBeenCalled();
    expect(card).toBeUndefined();
    expect(
      collectElements(page).some(
        element =>
          element.props.children ===
          'This browser can’t list apps and devices that use the newer sign-in method.'
      )
    ).toBe(true);
  });
});
