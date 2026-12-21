import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockGetUserFromAuth = jest.fn<() => Promise<{ user: unknown }>>();
const mockGetUserFromAuthOrRedirect =
  jest.fn<(path?: string) => Promise<{ id: string; google_user_email: string }>>();
const mockUtsConnectedAppsUrl = jest.fn<(accountId?: string) => string | null>();
const mockLoginMethodsWrapper = jest.fn(() => null);
const mockConnectedAppsCard = jest.fn(() => null);
const mockGetCredentialCardReference = jest.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => null
);
const mockCaptureException = jest.fn();
const mockGetAuthProviders = jest.fn<() => Promise<unknown>>();
const mockGetPasskeys = jest.fn<() => Promise<unknown>>();
let mockClaudeSignInClientId = '';
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  user: {
    getAuthProviders: {
      queryOptions: () => ({
        queryKey: ['user', 'getAuthProviders'],
        queryFn: () => mockGetAuthProviders(),
      }),
    },
    getPasskeys: {
      queryOptions: () => ({
        queryKey: ['user', 'getPasskeys'],
        queryFn: () => mockGetPasskeys(),
      }),
    },
  },
}));

const PROVIDERS = {
  providers: [
    {
      provider: 'github',
      email: 'user@example.com',
      avatar_url: '',
      hosted_domain: null,
      created_at: '2026-01-01T00:00:00.000Z',
    },
  ],
  success: true,
};
const PASSKEYS = { passkeys: [], success: true };

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/lib/auth/uts-apps-url', () => ({
  utsConnectedAppsUrl: mockUtsConnectedAppsUrl,
}));
jest.mock('@kilocode/web-shared/lib/auth/claude/config', () => ({
  get CLAUDE_SIGN_IN_CLIENT_ID() {
    return mockClaudeSignInClientId;
  },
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

type PageElementProps = { children?: React.ReactNode; className?: string; state?: unknown };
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

function hydratedQueryData(node: React.ReactNode, key: string[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

// The jest.mock factories read those mock bindings, which initialize after a
// static import would evaluate the page module, so load the page lazily.
async function loadPage() {
  return (await import('./page')).default;
}

describe('AccountsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user: { id: 'web-user-id', google_user_email: 'user@example.com' },
    });
    mockGetAuthProviders.mockResolvedValue(PROVIDERS);
    mockGetPasskeys.mockResolvedValue(PASSKEYS);
    mockClaudeSignInClientId = '';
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
      {
        primaryEmail: 'user@example.com',
        sessionRef: null,
        callbackPath: '/connected-accounts',
        claudeSignInConfigured: false,
      },
    ]);
    expect(
      elements.filter(element => element.type === mockConnectedAppsCard).map(({ props }) => props)
    ).toEqual([{ appsUrl: 'https://uts.kiloapps.io/signin/apps?account=web-user-id' }]);
  });

  it('passes claudeSignInConfigured=true when CLAUDE_SIGN_IN_CLIENT_ID is configured', async () => {
    mockClaudeSignInClientId = 'claude-client-id';
    mockUtsConnectedAppsUrl.mockReturnValue(null);
    const AccountsPage = await loadPage();

    const page = await AccountsPage();
    const elements = collectElements(page);

    expect(
      elements.filter(element => element.type === mockLoginMethodsWrapper).map(({ props }) => props)
    ).toEqual([
      {
        primaryEmail: 'user@example.com',
        sessionRef: null,
        callbackPath: '/connected-accounts',
        claudeSignInConfigured: true,
      },
    ]);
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
    mockGetUserFromAuth.mockResolvedValue({ user: null });
    mockGetUserFromAuthOrRedirect.mockResolvedValue({
      id: 'web-user-id',
      google_user_email: 'user@example.com',
    });
    mockGetCredentialCardReference.mockResolvedValue('fresh-reference');
    const AccountsPage = await loadPage();

    await AccountsPage();

    expect(mockGetCredentialCardReference).toHaveBeenCalledWith('web-user-id', undefined);
  });

  it('hydrates the sign-in methods from the user the page already authenticated', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(null);
    const AccountsPage = await loadPage();

    const page = await AccountsPage();

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        router: {},
        ctx: { user: { id: 'web-user-id', google_user_email: 'user@example.com' } },
        queryClient: expect.any(QueryClient),
      })
    );
    expect(hydratedQueryData(page, ['user', 'getAuthProviders'])).toEqual(PROVIDERS);
    expect(hydratedQueryData(page, ['user', 'getPasskeys'])).toEqual(PASSKEYS);
  });

  it('keeps the page renderable and reports when a prefetch fails', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(null);
    mockGetAuthProviders.mockRejectedValue(new Error('providers unavailable'));
    const AccountsPage = await loadPage();

    const page = await AccountsPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(page).some(element => element.type === mockLoginMethodsWrapper)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['user', 'getPasskeys'])).toEqual(PASSKEYS);
    expect(hydratedQueryData(page, ['user', 'getAuthProviders'])).toBeUndefined();
  });

  it('returns a partial hydration when a prefetch stalls past the deadline', async () => {
    mockUtsConnectedAppsUrl.mockReturnValue(null);
    mockGetAuthProviders.mockReturnValue(new Promise(() => {}));
    const AccountsPage = await loadPage();

    jest.useFakeTimers();
    try {
      let page: Awaited<ReturnType<typeof AccountsPage>> | undefined;
      void AccountsPage().then(result => {
        page = result;
      });
      // Let auth and the card-reference read settle so the prefetch timer starts.
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      await jest.advanceTimersByTimeAsync(1_500);
      await Promise.resolve();

      if (page === undefined) {
        throw new Error('expected the page to render at the prefetch deadline');
      }
      expect(collectElements(page).some(element => element.type === mockLoginMethodsWrapper)).toBe(
        true
      );
      expect(hydratedQueryData(page, ['user', 'getPasskeys'])).toEqual(PASSKEYS);
      expect(hydratedQueryData(page, ['user', 'getAuthProviders'])).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends a request with no session through the sign-in redirect', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null });
    mockGetUserFromAuthOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const AccountsPage = await loadPage();

    await expect(AccountsPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
  });
});
