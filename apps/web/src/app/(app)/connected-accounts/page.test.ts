import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockCredentialIssuance = jest.fn<() => Promise<{ user: unknown }>>();
const mockCredentialIssuanceOrRedirect =
  jest.fn<(path?: string) => Promise<{ id: string; google_user_email: string }>>();
const mockUtsConnectedAppsUrl = jest.fn<(accountId?: string) => string | null>();
const mockLoginMethodsWrapper = jest.fn(() => null);
const mockConnectedAppsCard = jest.fn(() => null);
const mockGetCredentialCardReference = jest.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => null
);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: mockCredentialIssuance,
  getUserFromSessionForCredentialIssuanceOrRedirect: mockCredentialIssuanceOrRedirect,
}));
jest.mock('@/lib/auth/uts-apps-url', () => ({
  utsConnectedAppsUrl: mockUtsConnectedAppsUrl,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
}));
jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/profile/LoginMethodsWrapper', () => ({
  LoginMethodsWrapper: mockLoginMethodsWrapper,
}));
jest.mock('@/components/profile/ConnectedAppsCard', () => ({
  ConnectedAppsCard: mockConnectedAppsCard,
}));

type PageElementProps = { children?: React.ReactNode; className?: string };
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function childTypes(node: React.ReactNode): unknown[] {
  return React.Children.toArray(node).map(child =>
    React.isValidElement<PageElementProps>(child) ? child.type : null
  );
}

// The jest.mock factories read those mock bindings, which initialize after a
// static import would evaluate the page module, so load the page lazily.
async function loadPage() {
  return (await import('./page')).default;
}

describe('AccountsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCredentialIssuance.mockResolvedValue({
      user: { id: 'web-user-id', google_user_email: 'user@example.com' },
    });
  });

  it('binds the connected apps card to the web account id', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(
      'https://uts.kiloapps.io/signin/apps?account=web-user-id'
    );
    const AccountsPage = await loadPage();

    const page = await AccountsPage();
    const elements = collectElements(page);

    expect(mockUtsConnectedAppsUrl).toHaveBeenCalledWith('web-user-id');
    expect(mockGetCredentialCardReference).toHaveBeenCalledWith(
      'web-user-id',
      expect.objectContaining({ user: expect.objectContaining({ id: 'web-user-id' }) })
    );
    expect(
      elements.filter(element => element.type === mockLoginMethodsWrapper).map(({ props }) => props)
    ).toEqual([
      { primaryEmail: 'user@example.com', sessionRef: null, callbackPath: '/connected-accounts' },
    ]);
    expect(
      elements.filter(element => element.type === mockConnectedAppsCard).map(({ props }) => props)
    ).toEqual([{ appsUrl: 'https://uts.kiloapps.io/signin/apps?account=web-user-id' }]);
  });

  it('renders the connected apps card beside, not inside, the login methods', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(
      'https://uts.kiloapps.io/signin/apps?account=web-user-id'
    );
    const AccountsPage = await loadPage();

    const page = await AccountsPage();
    const container = collectElements(page).find(
      element => element.props.className === 'space-y-6'
    );

    const appsGrid = collectElements(page).find(
      element => element.props.className === 'grid gap-6 lg:grid-cols-2'
    );

    expect(container).toBeDefined();
    expect(childTypes(container?.props.children)).toEqual([mockLoginMethodsWrapper, 'div']);
    expect(appsGrid).toBeDefined();
    expect(childTypes(appsGrid?.props.children)).toEqual([mockConnectedAppsCard]);
  });

  it('omits the connected apps card when no UTS environment serves', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(null);
    const AccountsPage = await loadPage();

    const page = await AccountsPage();
    const elements = collectElements(page);

    expect(mockUtsConnectedAppsUrl).toHaveBeenCalledWith('web-user-id');
    expect(elements.some(element => element.type === mockConnectedAppsCard)).toBe(false);
    expect(elements.some(element => element.type === mockLoginMethodsWrapper)).toBe(true);
  });

  it('resolves a fresh card reference when the guard, not the auth read, supplies the user', async () => {
    mockCredentialIssuance.mockResolvedValue({ user: null });
    mockCredentialIssuanceOrRedirect.mockResolvedValue({
      id: 'web-user-id',
      google_user_email: 'user@example.com',
    });
    mockGetCredentialCardReference.mockResolvedValue('fresh-reference');
    const AccountsPage = await loadPage();

    await AccountsPage();

    expect(mockGetCredentialCardReference).toHaveBeenCalledWith('web-user-id', undefined);
  });

  it('sends a request with no session through the sign-in redirect', async () => {
    mockCredentialIssuance.mockResolvedValue({ user: null });
    mockCredentialIssuanceOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const AccountsPage = await loadPage();

    await expect(AccountsPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mockCredentialIssuanceOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
  });
});
