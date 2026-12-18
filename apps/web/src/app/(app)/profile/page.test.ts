import React from 'react';

const mockCredentialIssuance = jest.fn();
const mockUserOrRedirect = jest.fn();
const mockGenerateApiToken = jest.fn();
const mockGetCustomerInfo = jest.fn();
const mockSupportCard = jest.fn(() => null);
const mockCustomRoutersCard = jest.fn(() => null);
const mockAccountCredentialsCard = jest.fn(() => null);
const mockSignedInDevicesCard = jest.fn(() => null);
const mockGetCredentialCardReference = jest.fn();
const mockGetSandboxCredentialAccess = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: (...args: unknown[]) => mockCredentialIssuance(...args),
  userOrRedirect: (...args: unknown[]) => mockUserOrRedirect(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
  getSandboxCredentialAccess: mockGetSandboxCredentialAccess,
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: mockGenerateApiToken,
  TOKEN_EXPIRY: { thirtyDays: 2_592_000 },
}));
jest.mock('@kilocode/web-shared/lib/customerInfo', () => ({
  getCustomerInfo: mockGetCustomerInfo,
}));
jest.mock('@/components/auth/getExtensionUrl', () => ({
  getExtensionUrl: jest.fn(() => ({ ideName: 'VS Code' })),
}));
jest.mock('next/headers', () => ({
  cookies: jest.fn(),
  headers: jest.fn(async () => new Headers()),
}));
jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/profile/ProfileCreditsCounter', () => () => null);
jest.mock('@/components/profile/ProfileExpiringCredits', () => () => null);
jest.mock('@/components/dev/DevNukeAccountButton', () => ({ DevNukeAccountButton: () => null }));
jest.mock('@/components/dev/DevConsumeCreditsButton', () => ({
  DevConsumeCreditsButton: () => null,
}));
jest.mock('@/components/dev/DevAddCreditsButton', () => ({ DevAddCreditsButton: () => null }));
jest.mock('@/components/payment/CreditPurchaseOptions', () => () => null);
jest.mock('@/components/cloud-agent/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/SurveyCredits', () => ({ SurveyCredits: () => null }));
jest.mock('@/components/profile/RedeemPromoCode', () => ({ RedeemPromoCode: () => null }));
jest.mock('@/components/payment/AutoTopUpToggle', () => ({ AutoTopUpToggle: () => null }));
jest.mock('@/components/support/SupportCard', () => ({
  SupportCard: mockSupportCard,
}));
jest.mock('@/components/auth/AccountCredentialsCard', () => ({
  AccountCredentialsCard: mockAccountCredentialsCard,
}));
jest.mock('@/components/auth/SignedInDevicesCard', () => ({
  SignedInDevicesCard: mockSignedInDevicesCard,
}));
jest.mock('@/components/profile/ProfileOrganizationsSection', () => ({
  ProfileOrganizationsSection: () => null,
}));
jest.mock('@/components/profile/ProfileKiloPassSection', () => ({
  ProfileKiloPassSection: () => null,
}));
jest.mock('@/components/dev/CreateKilocodeOrgButton', () => ({
  CreateKilocodeOrgButton: () => null,
}));
jest.mock('@/components/profile/UserProfileCard', () => ({ UserProfileCard: () => null }));
jest.mock('@/components/auto-routing/CustomRoutersCard', () => ({
  CustomRoutersCard: mockCustomRoutersCard,
}));
jest.mock('@/components/auto-routing/AutoRoutingModeCard', () => ({
  AutoRoutingModeCard: () => null,
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));
jest.mock('@/components/profile/DeleteAccountDialog', () => ({ DeleteAccountDialog: () => null }));
jest.mock('@/lib/user', () => ({ getOAuthDisplayNames: jest.fn(() => new Map()) }));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getUserOrganizationsWithSeats: jest.fn(() => []),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabled: jest.fn(() => false),
}));
jest.mock('@/lib/contributor-champions/service', () => ({
  getContributorChampionProfileBadgeForUser: jest.fn(() => null),
}));

describe('ProfilePage', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    const { cookies, headers } = await import('next/headers');
    const { isFeatureFlagEnabled } = await import('@kilocode/web-shared/lib/posthog-feature-flags');
    jest.mocked(cookies).mockResolvedValue({ get: jest.fn() } as never);
    jest.mocked(headers).mockResolvedValue(new Headers());
    jest.mocked(isFeatureFlagEnabled).mockResolvedValue(false);
    mockGetSandboxCredentialAccess.mockResolvedValue({ personal: false, organizations: [] });
    mockUserOrRedirect.mockImplementation(async (auth: { user: unknown }) => {
      if (auth.user === null) throw new Error('NEXT_REDIRECT');
      return auth.user;
    });
  });

  it('renders the delete-account anchor, clarified copy, and subscriptions link', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });
    type ProfileElement = React.ReactElement<{
      id?: string;
      href?: string;
      children?: React.ReactNode;
    }>;
    const dangerZones: ProfileElement[] = [];
    const subscriptionLinks: ProfileElement[] = [];
    const texts: string[] = [];
    function collect(node: React.ReactNode) {
      if (typeof node === 'string' || typeof node === 'number') {
        texts.push(String(node));
        return;
      }
      if (!React.isValidElement<{ children?: React.ReactNode; href?: string; id?: string }>(node)) {
        return;
      }
      if (node.props.id === 'delete-account') dangerZones.push(node);
      if (node.props.href === '/subscriptions') subscriptionLinks.push(node);
      React.Children.forEach(node.props.children, collect);
    }
    collect(page);

    expect(dangerZones).toHaveLength(1);
    expect(subscriptionLinks).toHaveLength(1);
    const linkText = React.Children.toArray(subscriptionLinks[0].props.children).join('');
    expect(linkText).toBe('review and cancel your subscriptions');
    const copy = texts.join(' ');
    expect(copy).toContain('erases and anonymizes your personal account data across Kilo services');
    expect(copy).toContain('Marketing emails and newsletters are unsubscribed automatically');
    expect(copy).toContain('negative credit balance does not block deletion');
  });

  it('hides the danger zone for org-managed accounts', async () => {
    const user = { id: 'profile-user', personal_account_disabled: true };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });
    const dangerZones: unknown[] = [];
    function collect(node: React.ReactNode) {
      if (!React.isValidElement<{ children?: React.ReactNode; id?: string }>(node)) return;
      if (node.props.id === 'delete-account') dangerZones.push(node);
      React.Children.forEach(node.props.children, collect);
    }
    collect(page);

    expect(dangerZones).toEqual([]);
  });

  it('redirects from its one session read without issuing an API token', async () => {
    const auth = { user: null };
    const { headers } = await import('next/headers');
    const requestHeaders = new Headers({ 'x-pathname': '/profile' });
    jest.mocked(headers).mockResolvedValue(requestHeaders);
    mockCredentialIssuance.mockResolvedValue(auth);
    const { default: ProfilePage } = await import('./page');

    await expect(
      ProfilePage({ params: Promise.resolve(undefined), searchParams: Promise.resolve({}) })
    ).rejects.toThrow('NEXT_REDIRECT');
    // A blocked or signed-out account reaches its redirect without a second session read.
    expect(mockCredentialIssuance).toHaveBeenCalledTimes(1);
    expect(mockCredentialIssuance).toHaveBeenCalledWith({
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    });
    expect(mockUserOrRedirect).toHaveBeenCalledWith(auth, '/users/sign_in', { requestHeaders });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    expect(mockGetCustomerInfo).not.toHaveBeenCalled();
  });

  it('reads cookies and headers before async I/O when the request enters the after() phase', async () => {
    const user = { id: 'profile-user' };
    const auth = { user };
    const cookieStore = { get: jest.fn() };
    const requestHeaders = new Headers({ 'x-pathname': '/profile' });
    const { cookies, headers } = await import('next/headers');
    const { getExtensionUrl } = await import('@/components/auth/getExtensionUrl');
    let phase: 'render' | 'after' = 'render';

    jest.mocked(cookies).mockImplementation(async () => {
      if (phase === 'after') throw new Error('cookies() called during after()');
      return cookieStore as never;
    });
    jest.mocked(headers).mockImplementation(async () => {
      if (phase === 'after') throw new Error('headers() called during after()');
      return requestHeaders;
    });
    mockCredentialIssuance.mockImplementation(async () => {
      phase = 'after';
      return auth;
    });
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
    const { default: ProfilePage } = await import('./page');

    await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({ source: 'vscode' }),
    });

    expect(cookies).toHaveBeenCalledTimes(1);
    expect(headers).toHaveBeenCalledTimes(1);
    expect(getExtensionUrl).toHaveBeenCalledWith({ source: 'vscode' }, cookieStore);
    expect(mockCredentialIssuance).toHaveBeenCalledWith({
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    });
    expect(mockUserOrRedirect).toHaveBeenCalledWith(auth, '/users/sign_in', { requestHeaders });
  });

  it.each([undefined, 'vscode'])(
    'renders support and the UTS credential card with source %s',
    async source => {
      const user = { id: 'profile-user' };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
      const { default: ProfilePage } = await import('./page');

      const page = await ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({ source }),
      });
      const cards: unknown[] = [];
      const credentialCards: unknown[] = [];
      let customRoutersCards = 0;
      function collectCards(node: React.ReactNode) {
        if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return;
        if (node.type === mockSupportCard) cards.push(node.props);
        if (node.type === mockAccountCredentialsCard) credentialCards.push(node.props);
        if (node.type === mockCustomRoutersCard) customRoutersCards += 1;
        React.Children.forEach(node.props.children, collectCards);
      }
      collectCards(page);

      expect(mockGenerateApiToken).toHaveBeenCalledWith(user, undefined, {
        expiresIn: 2_592_000,
      });
      expect(mockGetCredentialCardReference).toHaveBeenCalledWith(user.id, auth);
      expect(cards).toEqual([
        {
          kiloToken: 'legacy-profile-token',
          ideName: 'VS Code',
          logoSrc: undefined,
          isProminent: !!source,
          legacyApiKey: true,
        },
      ]);
      expect(credentialCards).toEqual([
        {
          canSignIn: true,
          sandboxAccess: { personal: false, organizations: [] },
          sessionRef: null,
        },
      ]);
      expect(customRoutersCards).toBe(1);
    }
  );

  it('always renders UTS credential management beside the legacy key, with no reveal link', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
    });
    try {
      const user = { id: 'profile-user' };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
      mockGetSandboxCredentialAccess.mockResolvedValue({
        personal: false,
        organizations: [{ id: 'org-1', name: 'Example organization' }],
      });
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
      // Load the server page after its eager module mocks are installed.
      const { default: ProfilePage } = await import('./page');
      const page = await ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });
      const cards: unknown[] = [];
      const legacyLinks: unknown[] = [];
      function collect(node: React.ReactNode) {
        if (!React.isValidElement<{ children?: React.ReactNode; href?: string }>(node)) return;
        if (node.props.href === '/profile?legacyApiKey=1') legacyLinks.push(node.props);
        if (node.type === mockAccountCredentialsCard) cards.push(node.props);
        React.Children.forEach(node.props.children, collect);
      }
      collect(page);
      expect(mockGetCredentialCardReference).toHaveBeenCalledWith(user.id, auth);
      expect(mockGetSandboxCredentialAccess).toHaveBeenCalledWith(user.id);
      expect(cards).toEqual([
        {
          canSignIn: true,
          sandboxAccess: {
            personal: false,
            organizations: [{ id: 'org-1', name: 'Example organization' }],
          },
          sessionRef: 'render-session-reference',
        },
      ]);
      expect(mockGenerateApiToken).toHaveBeenCalledWith(user, undefined, {
        expiresIn: 2_592_000,
      });
      expect(legacyLinks).toEqual([]);
    } finally {
      environment.restore();
    }
  });
});
