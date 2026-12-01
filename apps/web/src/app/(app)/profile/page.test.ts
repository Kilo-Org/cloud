import React from 'react';

const mockGetUserForCredentialIssuance = jest.fn();
const mockGenerateApiToken = jest.fn();
const mockGetCustomerInfo = jest.fn();
const mockSupportCard = jest.fn(() => null);
const mockCustomRoutersCard = jest.fn(() => null);
const mockAccountCredentialsCard = jest.fn(() => null);
const mockGetCredentialCardReference = jest.fn();
const mockBrowserSessionSetupChoice = jest.fn(async () => ({
  path: '/api/auth/uts/cohort-start',
  allowed: true,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuanceOrRedirect: mockGetUserForCredentialIssuance,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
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
jest.mock('next/headers', () => ({ cookies: jest.fn() }));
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
jest.mock('@/lib/auth/browser-session-cohort-setup', () => ({
  browserSessionSetupChoice: mockBrowserSessionSetupChoice,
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
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not issue an API token when the session credential guard redirects', async () => {
    mockGetUserForCredentialIssuance.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: ProfilePage } = await import('./page');

    await expect(
      ProfilePage({ params: Promise.resolve(undefined), searchParams: Promise.resolve({}) })
    ).rejects.toThrow('NEXT_REDIRECT');
    expect(mockGetUserForCredentialIssuance).toHaveBeenCalledWith('/users/sign_in');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    expect(mockGetCustomerInfo).not.toHaveBeenCalled();
  });

  it.each([undefined, 'vscode'])(
    'passes only the issued credential with source %s',
    async source => {
      const user = { id: 'profile-user' };
      mockGetUserForCredentialIssuance.mockResolvedValue(user);
      mockGenerateApiToken.mockResolvedValue('profile-test-token');
      mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
      const { default: ProfilePage } = await import('./page');

      const page = await ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({ source }),
      });
      const cards: unknown[] = [];
      let customRoutersCards = 0;
      function collectCards(node: React.ReactNode) {
        if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return;
        if (node.type === mockSupportCard) cards.push(node.props);
        if (node.type === mockCustomRoutersCard) customRoutersCards += 1;
        React.Children.forEach(node.props.children, collectCards);
      }
      collectCards(page);

      expect(mockGenerateApiToken).toHaveBeenCalledWith(user, undefined, {
        expiresIn: 2_592_000,
      });
      expect(cards).toEqual([
        {
          kiloToken: 'profile-test-token',
          ideName: 'VS Code',
          logoSrc: undefined,
          isProminent: !!source,
        },
      ]);
      expect(customRoutersCards).toBe(1);
    }
  );

  it.each(['uts', 'manage'])(
    'renders management without minting a legacy key in %s mode',
    async mode => {
      const environment = jest.replaceProperty(process, 'env', {
        ...process.env,
        PROFILE_PAT_ISSUER: mode,
        UTS_BROWSER_SESSIONS: 'on',
      });
      try {
        const user = { id: 'profile-user' };
        mockGetUserForCredentialIssuance.mockResolvedValue(user);
        mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
        mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: false, hasPaid: false, user });
        // Load the server page after its eager module mocks are installed.
        const { default: ProfilePage } = await import('./page');
        const page = await ProfilePage({
          params: Promise.resolve(undefined),
          searchParams: Promise.resolve({}),
        });
        const cards: unknown[] = [];
        const legacyLinks: { prefetch?: boolean }[] = [];
        function collect(node: React.ReactNode) {
          if (
            !React.isValidElement<{
              children?: React.ReactNode;
              href?: string;
              prefetch?: boolean;
            }>(node)
          )
            return;
          if (node.props.href === '/profile?legacyApiKey=1') legacyLinks.push(node.props);
          if (node.type === mockAccountCredentialsCard) cards.push(node.props);
          React.Children.forEach(node.props.children, collect);
        }
        collect(page);
        expect(mockGetCredentialCardReference).toHaveBeenCalledWith(user.id);
        expect(cards).toEqual([
          {
            allowCreate: mode === 'uts',
            canSignIn: true,
            utsSetupAllowed: true,
            freshSetupPath: '/api/auth/uts/cohort-start',
            sessionRef: 'render-session-reference',
          },
        ]);
        expect(mockGenerateApiToken).not.toHaveBeenCalled();
        expect(legacyLinks).toEqual([expect.objectContaining({ prefetch: false })]);

        const compatibility = await ProfilePage({
          params: Promise.resolve(undefined),
          searchParams: Promise.resolve({ legacyApiKey: '1' }),
        });
        expect(mockGenerateApiToken).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(compatibility)).toContain('"legacyApiKey":true');
      } finally {
        environment.restore();
      }
    }
  );
});
