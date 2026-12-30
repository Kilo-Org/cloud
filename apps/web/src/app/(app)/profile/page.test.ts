import React from 'react';
import { hydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';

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
const mockListSignedInDevicesForRender = jest.fn();
const mockListPatsForRender = jest.fn();
const mockSummarizeUserPayments = jest.fn();
const mockGetUserOrganizationsWithSeats = jest.fn();
const mockGetOAuthDisplayNames = jest.fn();
const mockGetContributorChampionProfileBadgeForUser = jest.fn();
const mockCreditPurchaseOptions = jest.fn(() => null);
const mockSurveyCredits = jest.fn(() => null);
const mockProfileKiloPassSection = jest.fn(() => null);
const mockCreateTRPCOptionsProxy = jest.fn();
const mockCaptureException = jest.fn();
const mockKiloPassGetState = jest.fn();
const mockKiloPassGetAverageUsage = jest.fn();
const mockKiloPassGetStateQueryOptions = jest.fn();
const mockKiloPassGetAverageQueryOptions = jest.fn();
const mockUserGetCreditSummary = jest.fn();
const mockUserGetCreditSummaryQueryOptions = jest.fn();
const mockUserGetPaidCreditPolicy = jest.fn();
const mockUserGetPaidCreditPolicyQueryOptions = jest.fn();
const mockUserGetAutoTopUpPaymentMethod = jest.fn();
const mockUserGetAutoTopUpPaymentMethodQueryOptions = jest.fn();

function collectPropsByType(node: React.ReactNode, type: unknown, out: unknown[] = []): unknown[] {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return out;
  if (node.type === type) out.push(node.props);
  React.Children.forEach(node.props.children, child => collectPropsByType(child, type, out));
  return out;
}

function hydratedKiloPass(nodes: React.ReactNode) {
  const boundary = collectPropsByType(nodes, HydrationBoundary)[0] as
    | { state: Parameters<typeof hydrate>[1] }
    | undefined;
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.state);
  const state = client.getQueryData(['kiloPass', 'getState']);
  const usage = client.getQueryData(['kiloPass', 'getAverageMonthlyUsageLast3Months']);
  client.clear();
  return { state, usage };
}

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: (...args: unknown[]) => mockCredentialIssuance(...args),
  userOrRedirect: (...args: unknown[]) => mockUserOrRedirect(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: mockGetCredentialCardReference,
  getSandboxCredentialAccess: mockGetSandboxCredentialAccess,
  listSignedInDevicesForRender: mockListSignedInDevicesForRender,
  listPatsForRender: mockListPatsForRender,
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: mockGenerateApiToken,
  TOKEN_EXPIRY: { thirtyDays: 2_592_000 },
}));
jest.mock('@kilocode/web-shared/lib/customerInfo', () => ({
  getCustomerInfo: mockGetCustomerInfo,
}));
jest.mock('@kilocode/web-shared/lib/creditTransactions', () => ({
  summarizeUserPayments: mockSummarizeUserPayments,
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
jest.mock('@/components/dev/DevCreditsButton', () => ({ DevCreditsButton: () => null }));
jest.mock('@/components/payment/CreditPurchaseOptions', () => mockCreditPurchaseOptions);
jest.mock('@/components/cloud-agent-next/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/SurveyCredits', () => ({ SurveyCredits: mockSurveyCredits }));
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
  ProfileKiloPassSection: mockProfileKiloPassSection,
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
jest.mock('@/components/profile/ResetAPITokenDialog', () => ({ ResetAPITokenDialog: () => null }));
jest.mock('@/lib/user', () => ({ getOAuthDisplayNames: mockGetOAuthDisplayNames }));
jest.mock('@/lib/organizations/server-component-organizations', () => ({
  getRequestUserOrganizationsWithSeats: mockGetUserOrganizationsWithSeats,
}));
jest.mock('@/lib/contributor-champions/service', () => ({
  getContributorChampionProfileBadgeForUser: mockGetContributorChampionProfileBadgeForUser,
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: (...args: unknown[]) => mockCreateTRPCOptionsProxy(...args),
}));

describe('ProfilePage', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    const { cookies, headers } = await import('next/headers');
    jest.mocked(cookies).mockResolvedValue({ get: jest.fn() } as never);
    jest.mocked(headers).mockResolvedValue(new Headers());
    mockGetSandboxCredentialAccess.mockResolvedValue({ personal: false, organizations: [] });
    mockListSignedInDevicesForRender.mockResolvedValue(null);
    mockListPatsForRender.mockResolvedValue(null);
    mockSummarizeUserPayments.mockResolvedValue({
      payments_count: 0,
      payments_total_microdollars: 0,
    });
    mockGetUserOrganizationsWithSeats.mockResolvedValue([]);
    mockGetOAuthDisplayNames.mockResolvedValue(new Map());
    mockGetContributorChampionProfileBadgeForUser.mockResolvedValue(null);
    mockKiloPassGetState.mockResolvedValue({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
    });
    mockKiloPassGetAverageUsage.mockResolvedValue({ averageMonthlyUsageUsd: 12.5 });
    mockUserGetCreditSummary.mockResolvedValue({
      totalBalance_mUsd: 1_234_567,
      expiringCreditGroups: [],
    });
    mockUserGetPaidCreditPolicy.mockResolvedValue({
      creditExpiryPolicy: 'one_year',
      passExpiryPolicy: 'one_year',
    });
    mockUserGetAutoTopUpPaymentMethod.mockResolvedValue({
      enabled: true,
      amountCents: 2000,
      paymentMethod: null,
    });
    mockCreateTRPCOptionsProxy.mockImplementation(() => ({
      kiloPass: {
        getState: {
          queryOptions: (input?: unknown) => {
            mockKiloPassGetStateQueryOptions(input);
            return {
              queryKey: ['kiloPass', 'getState'],
              queryFn: () => mockKiloPassGetState(input),
            };
          },
        },
        getAverageMonthlyUsageLast3Months: {
          queryOptions: (input?: unknown) => {
            mockKiloPassGetAverageQueryOptions(input);
            return {
              queryKey: ['kiloPass', 'getAverageMonthlyUsageLast3Months'],
              queryFn: mockKiloPassGetAverageUsage,
            };
          },
        },
      },
      user: {
        getCreditSummary: {
          queryOptions: (input?: unknown) => {
            mockUserGetCreditSummaryQueryOptions(input);
            return {
              queryKey: ['user', 'getCreditSummary', input],
              queryFn: () => mockUserGetCreditSummary(input),
            };
          },
        },
        getPaidCreditPolicy: {
          queryOptions: () => {
            mockUserGetPaidCreditPolicyQueryOptions();
            return {
              queryKey: ['user', 'getPaidCreditPolicy'],
              queryFn: mockUserGetPaidCreditPolicy,
            };
          },
        },
        getAutoTopUpPaymentMethod: {
          queryOptions: () => {
            mockUserGetAutoTopUpPaymentMethodQueryOptions();
            return {
              queryKey: ['user', 'getAutoTopUpPaymentMethod'],
              queryFn: mockUserGetAutoTopUpPaymentMethod,
            };
          },
        },
      },
    }));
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
    expect(collectPropsByType(page, mockProfileKiloPassSection)).toHaveLength(1);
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
    // No retained loader starts before the redirect: no signing or user-specific fan-out
    // may run for an account that has not passed authorization.
    expect(mockGetCredentialCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxCredentialAccess).not.toHaveBeenCalled();
    expect(mockSummarizeUserPayments).not.toHaveBeenCalled();
    expect(mockGetUserOrganizationsWithSeats).not.toHaveBeenCalled();
    expect(mockGetOAuthDisplayNames).not.toHaveBeenCalled();
    expect(mockGetContributorChampionProfileBadgeForUser).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockKiloPassGetState).not.toHaveBeenCalled();
    expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
    expect(mockUserGetCreditSummary).not.toHaveBeenCalled();
    expect(mockUserGetPaidCreditPolicy).not.toHaveBeenCalled();
  });

  it('prefetches signed-in devices into HydrationBoundary alongside the profile loads', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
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
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockListSignedInDevicesForRender.mockResolvedValue({ status: 'ready', devices });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockListSignedInDevicesForRender).toHaveBeenCalledWith({
      userId: 'profile-user',
      auth,
      sessionRef: 'render-session-reference',
      cookieHeader: null,
      signal: expect.any(AbortSignal),
    });
    const hydratedClients = collectPropsByType(page, HydrationBoundary).map(boundary => {
      const client = new QueryClient();
      hydrate(client, (boundary as { state: Parameters<typeof hydrate>[1] }).state);
      return client;
    });
    expect(hydratedClients).toHaveLength(2);
    const deviceClient = hydratedClients.find(
      client =>
        JSON.stringify(
          client.getQueryData(['uts-signed-in-devices', 'render-session-reference'])
        ) === JSON.stringify({ status: 'ready', devices })
    );
    expect(deviceClient).toBeDefined();
    expect(deviceClient?.getQueryData(['kiloPass', 'getState'])).toBeUndefined();
  });

  it('starts credential and profile loads in parallel and prefetches devices after the session reference resolves', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    const sessionRef = Promise.withResolvers<string | null>();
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
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockReturnValue(sessionRef.promise);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockListSignedInDevicesForRender.mockResolvedValue({ status: 'ready', devices });
    const { default: ProfilePage } = await import('./page');

    const pagePromise = ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
    expect(mockGetCredentialCardReference).toHaveBeenCalledWith(user.id, auth);
    expect(mockGetSandboxCredentialAccess).toHaveBeenCalledWith(user.id);
    expect(mockSummarizeUserPayments).toHaveBeenCalledWith(user.id);
    expect(mockGetOAuthDisplayNames).toHaveBeenCalledWith(user.id);
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledWith(user.id);
    expect(mockGetContributorChampionProfileBadgeForUser).toHaveBeenCalledWith({
      userId: user.id,
    });
    expect(mockKiloPassGetState).toHaveBeenCalledTimes(1);
    expect(mockListSignedInDevicesForRender).not.toHaveBeenCalled();

    sessionRef.resolve('render-session-reference');
    await pagePromise;
    expect(mockListSignedInDevicesForRender).toHaveBeenCalledWith({
      userId: 'profile-user',
      auth,
      sessionRef: 'render-session-reference',
      cookieHeader: null,
      signal: expect.any(AbortSignal),
    });
  });

  it('passes the server-rendered PAT list to the personal credential card', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    const keys = [
      {
        id: '22222222-2222-4222-8222-222222222222',
        name: 'Laptop',
        org: null,
        scope: 'kilo-gateway:inference',
        last_four: 'abcd',
        expires_at: '2027-01-01T00:00:00Z',
        last_used_at: null,
      },
    ];
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockListPatsForRender.mockResolvedValue(keys);
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockListPatsForRender).toHaveBeenCalledWith({
      userId: 'profile-user',
      auth,
      sessionRef: 'render-session-reference',
      cookieHeader: null,
      signal: expect.any(AbortSignal),
    });
    const cards = collectPropsByType(page, mockAccountCredentialsCard) as {
      initialKeys?: unknown;
    }[];
    expect(cards).toHaveLength(1);
    expect(cards[0]?.initialKeys).toEqual(keys);
  });

  it('leaves the credential card unseeded when the PAT list is refused', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    mockCredentialIssuance.mockResolvedValue({ user });
    mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockListPatsForRender.mockResolvedValue(null);
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockListPatsForRender).toHaveBeenCalledTimes(1);
    const cards = collectPropsByType(page, mockAccountCredentialsCard) as {
      initialKeys?: unknown;
    }[];
    expect(cards).toHaveLength(1);
    expect(cards[0]?.initialKeys).toBeUndefined();
  });

  it('renders without seeded device data when the devices prefetch is slow or fails', async () => {
    jest.useFakeTimers();
    try {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockListSignedInDevicesForRender.mockReturnValue(new Promise(() => {}));
      const { default: ProfilePage } = await import('./page');

      const pagePromise = ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      const prefetchOptions = mockListSignedInDevicesForRender.mock.calls[0]?.[0] as
        | { signal?: AbortSignal }
        | undefined;
      expect(prefetchOptions?.signal?.aborted).toBe(true);
      expect(collectPropsByType(page, mockSignedInDevicesCard)).toHaveLength(1);
      const clients = collectPropsByType(page, HydrationBoundary).map(boundary => {
        const client = new QueryClient();
        hydrate(client, (boundary as { state: Parameters<typeof hydrate>[1] }).state);
        return client;
      });
      for (const client of clients) {
        expect(client.getQueryData(['uts-signed-in-devices', 'render-session-reference'])).toBe(
          undefined
        );
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('prefetches credit summary, credit policy, and auto top-up alongside Kilo Pass state', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockUserGetCreditSummary).toHaveBeenCalledWith({});
    expect(mockUserGetCreditSummaryQueryOptions).toHaveBeenCalledWith({});
    expect(mockUserGetPaidCreditPolicy).toHaveBeenCalledTimes(1);
    expect(mockUserGetPaidCreditPolicyQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockUserGetAutoTopUpPaymentMethod).toHaveBeenCalledTimes(1);
    expect(mockUserGetAutoTopUpPaymentMethodQueryOptions).toHaveBeenCalledTimes(1);
    const boundary = collectPropsByType(page, HydrationBoundary)[0] as
      | { state: Parameters<typeof hydrate>[1] }
      | undefined;
    if (!boundary) throw new Error('missing HydrationBoundary');
    const client = new QueryClient();
    hydrate(client, boundary.state);
    expect(client.getQueryData(['user', 'getCreditSummary', {}])).toEqual({
      totalBalance_mUsd: 1_234_567,
      expiringCreditGroups: [],
    });
    expect(client.getQueryData(['user', 'getPaidCreditPolicy'])).toEqual({
      creditExpiryPolicy: 'one_year',
      passExpiryPolicy: 'one_year',
    });
    expect(client.getQueryData(['user', 'getAutoTopUpPaymentMethod'])).toEqual({
      enabled: true,
      amountCents: 2000,
      paymentMethod: null,
    });
  });

  it('renders other hydrated prefetches when the auto top-up payment method query fails', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    const failure = new Error('stripe unavailable');
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockUserGetAutoTopUpPaymentMethod.mockRejectedValue(failure);
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    const boundary = collectPropsByType(page, HydrationBoundary)[0] as
      | { state: Parameters<typeof hydrate>[1] }
      | undefined;
    if (!boundary) throw new Error('missing HydrationBoundary');
    const client = new QueryClient();
    hydrate(client, boundary.state);
    expect(client.getQueryData(['user', 'getAutoTopUpPaymentMethod'])).toBeUndefined();
    expect(client.getQueryData(['user', 'getCreditSummary', {}])).toEqual({
      totalBalance_mUsd: 1_234_567,
      expiringCreditGroups: [],
    });
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expect(collectPropsByType(page, mockProfileKiloPassSection)).toHaveLength(1);
  });

  it('prefetches state under its shared cache key and the recommendation separately for a non-subscriber', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ router: {}, ctx: { user } })
    );
    expect(mockKiloPassGetState).toHaveBeenCalledTimes(1);
    expect(mockKiloPassGetState).toHaveBeenCalledWith(undefined);
    expect(mockKiloPassGetStateQueryOptions).toHaveBeenCalledWith(undefined);
    expect(mockKiloPassGetAverageQueryOptions).toHaveBeenCalledWith(undefined);
    expect(mockKiloPassGetAverageUsage).toHaveBeenCalledTimes(1);
    expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
      { usageUnavailable: false },
    ]);
    expect(hydratedKiloPass(page)).toEqual({
      state: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      },
      usage: { averageMonthlyUsageUsd: 12.5 },
    });
  });

  it('prefetches the recommendation alongside an ended subscription state', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockKiloPassGetState.mockResolvedValue({
      subscription: { status: 'canceled' },
      isEligibleForFirstMonthPromo: false,
    });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockKiloPassGetState).toHaveBeenCalledWith(undefined);
    expect(mockKiloPassGetAverageUsage).toHaveBeenCalledTimes(1);
    expect(hydratedKiloPass(page)).toEqual({
      state: {
        subscription: { status: 'canceled' },
        isEligibleForFirstMonthPromo: false,
      },
      usage: { averageMonthlyUsageUsd: 12.5 },
    });
  });

  it('skips the recommendation query for active subscribers', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockKiloPassGetState.mockResolvedValue({
      subscription: { status: 'active' },
      isEligibleForFirstMonthPromo: false,
    });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockKiloPassGetState).toHaveBeenCalledTimes(1);
    expect(mockKiloPassGetState).toHaveBeenCalledWith(undefined);
    expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
    expect(hydratedKiloPass(page)).toEqual({
      state: { subscription: { status: 'active' }, isEligibleForFirstMonthPromo: false },
      usage: undefined,
    });
  });

  it.each(['SERVICE_UNAVAILABLE', 'TIMEOUT'] as const)(
    'preserves the hydrated state when the usage rollup is unavailable with %s',
    async code => {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockKiloPassGetAverageUsage.mockRejectedValue(
        new TRPCError({ code, message: 'usage unavailable' })
      );
      const { default: ProfilePage } = await import('./page');

      const page = await ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });

      expect(mockKiloPassGetAverageUsage).toHaveBeenCalledTimes(1);
      expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
        { usageUnavailable: true },
      ]);
      expect(hydratedKiloPass(page)).toEqual({
        state: {
          subscription: null,
          isEligibleForFirstMonthPromo: true,
        },
        usage: undefined,
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'renders without reporting expected %s state prefetch refusals',
    async code => {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockKiloPassGetState.mockRejectedValue(new TRPCError({ code, message: 'denied' }));
      const { default: ProfilePage } = await import('./page');

      const page = await ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });

      expect(collectPropsByType(page, mockProfileKiloPassSection)).toHaveLength(1);
      expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('reports unexpected state prefetch failures without failing the page', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    const failure = new Error('database unavailable');
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockKiloPassGetState.mockRejectedValue(failure);
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
      { usageUnavailable: false },
    ]);
    expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
  });

  it('bounds a slow state prefetch at 1500ms without hydrating or reporting', async () => {
    jest.useFakeTimers();
    try {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      const state = Promise.withResolvers<{
        subscription: null;
        isEligibleForFirstMonthPromo: boolean;
      }>();
      mockKiloPassGetState.mockReturnValue(state.promise);
      const { default: ProfilePage } = await import('./page');

      const pagePromise = ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(mockKiloPassGetState).toHaveBeenCalledWith(undefined);
      expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
        { usageUnavailable: true },
      ]);
      expect(hydratedKiloPass(page)).toEqual({ state: undefined, usage: undefined });

      state.resolve({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(mockKiloPassGetState).toHaveBeenCalledTimes(1);
      expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('marks usage unavailable when the deadline elapses before the recommendation starts', async () => {
    jest.useFakeTimers();
    try {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      const state = Promise.withResolvers<{
        subscription: null;
        isEligibleForFirstMonthPromo: boolean;
      }>();
      mockKiloPassGetState.mockReturnValue(state.promise);
      const { default: ProfilePage } = await import('./page');

      const pagePromise = ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });
      await jest.advanceTimersByTimeAsync(1001);
      state.resolve({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      });
      const page = await pagePromise;

      expect(mockKiloPassGetAverageUsage).not.toHaveBeenCalled();
      expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
        { usageUnavailable: true },
      ]);
      expect(hydratedKiloPass(page)).toEqual({
        state: { subscription: null, isEligibleForFirstMonthPromo: true },
        usage: undefined,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('marks usage unavailable when an unavailability signal loses to the outer prefetch timeout', async () => {
    jest.useFakeTimers();
    try {
      const user = { id: 'profile-user', personal_account_disabled: false };
      const auth = { user };
      mockCredentialIssuance.mockResolvedValue(auth);
      mockGetCredentialCardReference.mockResolvedValue(null);
      mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
      mockKiloPassGetAverageUsage.mockRejectedValue(
        new TRPCError({ code: 'TIMEOUT', message: 'usage unavailable' })
      );
      mockUserGetCreditSummary.mockReturnValue(new Promise(() => {}));
      const { default: ProfilePage } = await import('./page');

      const pagePromise = ProfilePage({
        params: Promise.resolve(undefined),
        searchParams: Promise.resolve({}),
      });
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(mockKiloPassGetAverageUsage).toHaveBeenCalledTimes(1);
      expect(collectPropsByType(page, mockProfileKiloPassSection)).toEqual([
        { usageUnavailable: true },
      ]);
      expect(hydratedKiloPass(page)).toEqual({
        state: { subscription: null, isEligibleForFirstMonthPromo: true },
        usage: undefined,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('caps the usage read below the 1500ms prefetch deadline', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    let remainingTimeoutMs: number | undefined;
    mockKiloPassGetAverageUsage.mockImplementation(async () => {
      remainingTimeoutMs = currentUsageReadScope()?.remainingTimeoutMs();
      return { averageMonthlyUsageUsd: 12.5 };
    });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(remainingTimeoutMs).toBeGreaterThan(0);
    expect(remainingTimeoutMs).toBeLessThanOrEqual(1000);
    expect(currentUsageReadScope()).toBeUndefined();
    expect(hydratedKiloPass(page)).toEqual({
      state: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      },
      usage: { averageMonthlyUsageUsd: 12.5 },
    });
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

      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockGetCredentialCardReference).toHaveBeenCalledWith(user.id, auth);
      expect(cards).toEqual([
        {
          ideName: 'VS Code',
          logoSrc: undefined,
          isProminent: !!source,
          downloadActionVariant: 'secondary',
        },
      ]);
      expect(credentialCards).toEqual([
        expect.objectContaining({
          canSignIn: true,
          personalAccountDisabled: undefined,
          sandboxAccess: { personal: false, organizations: [] },
          sessionRef: null,
        }),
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
        expect.objectContaining({
          canSignIn: true,
          personalAccountDisabled: undefined,
          sandboxAccess: {
            personal: false,
            organizations: [{ id: 'org-1', name: 'Example organization' }],
          },
          sessionRef: 'render-session-reference',
        }),
      ]);
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(legacyLinks).toEqual([]);
    } finally {
      environment.restore();
    }
  });

  it('renders from the payment summary and seats without Stripe when Stripe is unavailable', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue('render-session-reference');
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetCustomerInfo.mockRejectedValue(new Error('Stripe is unavailable'));
    mockSummarizeUserPayments.mockResolvedValue({
      payments_count: 2,
      payments_total_microdollars: 50_000_000,
    });
    mockGetUserOrganizationsWithSeats.mockResolvedValue([
      { organizationId: 'org-1', organizationName: 'Example organization' },
    ]);
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(mockGetCustomerInfo).not.toHaveBeenCalled();
    expect(mockSummarizeUserPayments).toHaveBeenCalledWith(user.id);
    expect(collectPropsByType(page, mockCreditPurchaseOptions)).toEqual([
      { isFirstPurchase: false, showOrganizationWarning: true, purchaseActionVariant: 'secondary' },
    ]);
    expect(collectPropsByType(page, mockSurveyCredits)).toEqual([{ user, hasPaid: true }]);
    expect(collectPropsByType(page, mockSignedInDevicesCard)).toEqual([
      {
        sessionRef: 'render-session-reference',
        canSignIn: true,
        organizations: [{ id: 'org-1', name: 'Example organization' }],
      },
    ]);
  });

  it('starts payment, seat, OAuth and badge loads in overlap while sandbox access is pending', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetCustomerInfo.mockResolvedValue({ hasOrganizations: true, hasPaid: true, user });
    mockSummarizeUserPayments.mockResolvedValue({
      payments_count: 1,
      payments_total_microdollars: 25_000_000,
    });
    mockGetUserOrganizationsWithSeats.mockResolvedValue([
      { organizationId: 'org-1', organizationName: 'Example organization' },
    ]);
    mockGetOAuthDisplayNames.mockResolvedValue(new Map([['github', 'octocat']]));
    mockGetContributorChampionProfileBadgeForUser.mockResolvedValue({ tier: 'champion' });
    const sandboxAccess = Promise.withResolvers<{ personal: boolean; organizations: never[] }>();
    mockGetSandboxCredentialAccess.mockReturnValue(sandboxAccess.promise);
    const { default: ProfilePage } = await import('./page');

    const pagePromise = ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });
    try {
      for (let i = 0; i < 100; i += 1) await Promise.resolve();
      expect(mockGetSandboxCredentialAccess).toHaveBeenCalledWith(user.id);
      expect(mockSummarizeUserPayments).toHaveBeenCalledWith(user.id);
      expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledWith(user.id);
      expect(mockGetOAuthDisplayNames).toHaveBeenCalledWith(user.id);
      expect(mockGetContributorChampionProfileBadgeForUser).toHaveBeenCalledWith({
        userId: user.id,
      });
    } finally {
      sandboxAccess.resolve({ personal: false, organizations: [] });
    }
    const page = await pagePromise;

    expect(collectPropsByType(page, mockCreditPurchaseOptions)).toEqual([
      { isFirstPurchase: false, showOrganizationWarning: true, purchaseActionVariant: 'secondary' },
    ]);
    expect(collectPropsByType(page, mockSignedInDevicesCard)).toEqual([
      {
        sessionRef: null,
        canSignIn: true,
        organizations: [{ id: 'org-1', name: 'Example organization' }],
      },
    ]);
  });

  it('renders personal credits and no device organizations for an unpaid user without memberships', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });
    const texts: string[] = [];
    function collectTexts(node: React.ReactNode) {
      if (typeof node === 'string') texts.push(node);
      if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return;
      React.Children.forEach(node.props.children, collectTexts);
    }
    collectTexts(page);

    expect(texts).toContain('Remaining Credits');
    expect(texts).not.toContain('Remaining Personal Credits');
    expect(collectPropsByType(page, mockCreditPurchaseOptions)).toEqual([
      { isFirstPurchase: true, showOrganizationWarning: false, purchaseActionVariant: 'secondary' },
    ]);
    expect(collectPropsByType(page, mockSurveyCredits)).toEqual([{ user, hasPaid: false }]);
    expect(collectPropsByType(page, mockSignedInDevicesCard)).toEqual([
      { sessionRef: null, canSignIn: true, organizations: [] },
    ]);
  });

  it('keeps inherited-only sandbox access off the organization warning and device organizations', async () => {
    const user = { id: 'profile-user', personal_account_disabled: false };
    const auth = { user };
    mockCredentialIssuance.mockResolvedValue(auth);
    mockGetCredentialCardReference.mockResolvedValue(null);
    mockGenerateApiToken.mockResolvedValue('legacy-profile-token');
    mockGetSandboxCredentialAccess.mockResolvedValue({
      personal: false,
      organizations: [{ id: 'inherited-org', name: 'Inherited organization' }],
    });
    const { default: ProfilePage } = await import('./page');

    const page = await ProfilePage({
      params: Promise.resolve(undefined),
      searchParams: Promise.resolve({}),
    });

    expect(collectPropsByType(page, mockAccountCredentialsCard)).toEqual([
      expect.objectContaining({
        sessionRef: null,
        canSignIn: true,
        personalAccountDisabled: false,
        sandboxAccess: {
          personal: false,
          organizations: [{ id: 'inherited-org', name: 'Inherited organization' }],
        },
      }),
    ]);
    expect(collectPropsByType(page, mockCreditPurchaseOptions)).toEqual([
      { isFirstPurchase: true, showOrganizationWarning: false, purchaseActionVariant: 'secondary' },
    ]);
    expect(collectPropsByType(page, mockSignedInDevicesCard)).toEqual([
      {
        sessionRef: null,
        canSignIn: true,
        organizations: [],
      },
    ]);
  });
});
