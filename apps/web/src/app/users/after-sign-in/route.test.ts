import { NextRequest } from 'next/server';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'http://localhost:3000',
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@/lib/user/profile-redirect-path', () => ({
  getProfileRedirectPath: jest.fn(async () => '/profile'),
}));

jest.mock('@/lib/affiliate-attribution', () => ({
  getAffiliateAttribution: jest.fn(),
}));

jest.mock('@/lib/impact/affiliate-events', () => ({
  recordAffiliateAttributionAndQueueParentEvent: jest.fn(),
}));

jest.mock('@/lib/impact/referral', () => ({
  countryCodeFromHeaders: jest.fn(() => null),
  localeFromHeaders: jest.fn(() => null),
  queueImpactAdvocateParticipantRegistration: jest.fn(),
  recordImpactAffiliateTouch: jest.fn(),
  recordImpactReferralTouch: jest.fn(),
}));

jest.mock('@/lib/impact/debug', () => ({
  logImpactReferralDebug: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/posthog', () => jest.fn(() => ({ capture: jest.fn() })));

jest.mock('@/lib/survey-redirect', () => ({
  maybeInterceptWithSurvey: jest.fn((_, responsePath: string) => responsePath),
}));

jest.mock('@/lib/credit-campaigns', () => ({
  isCreditCampaignCallback: jest.fn(() => null),
  lookupCampaignBySlug: jest.fn(),
}));

import { getAffiliateAttribution } from '@/lib/affiliate-attribution';
import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import {
  queueImpactAdvocateParticipantRegistration,
  recordImpactAffiliateTouch,
  recordImpactReferralTouch,
} from '@/lib/impact/referral';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { GET } from './route';

const mockGetAffiliateAttribution = jest.mocked(getAffiliateAttribution);
const mockRecordAffiliateAttributionAndQueueParentEvent = jest.mocked(
  recordAffiliateAttributionAndQueueParentEvent
);
const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockQueueImpactAdvocateParticipantRegistration = jest.mocked(
  queueImpactAdvocateParticipantRegistration
);
const mockRecordImpactAffiliateTouch = jest.mocked(recordImpactAffiliateTouch);
const mockGetProfileRedirectPath = jest.mocked(getProfileRedirectPath);
const mockRecordImpactReferralTouch = jest.mocked(recordImpactReferralTouch);

describe('GET /users/after-sign-in', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: null,
        has_validation_stytch: true,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);
  });

  it('records and queues Kilo Pass referral touches from Kilo Pass referral-page callback paths', async () => {
    const response = await GET(
      new NextRequest(
        'http://localhost:3000/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer&_saasquatch=pass-cookie&rsCode=PASSCODE'
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/subscriptions/kilo-pass/refer'
    );
    expect(mockRecordImpactReferralTouch).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-after-sign-in',
        touch: expect.objectContaining({
          product: 'kilo_pass',
          programKey: 'kilo_pass',
          opaqueTrackingValue: 'pass-cookie',
        }),
      })
    );
    expect(mockQueueImpactAdvocateParticipantRegistration).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'user-after-sign-in' }),
        referralTouch: expect.objectContaining({
          product: 'kilo_pass',
          programKey: 'kilo_pass',
          opaqueTrackingValue: 'pass-cookie',
        }),
      })
    );
  });

  it('records Kilo Pass affiliate touches from Kilo Pass callback paths', async () => {
    const response = await GET(
      new NextRequest(
        'http://localhost:3000/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&im_ref=impact-click'
      )
    );

    expect(response.status).toBe(307);
    expect(mockRecordImpactAffiliateTouch).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-after-sign-in',
        product: 'kilo_pass',
        touch: expect.objectContaining({
          product: 'kilo_pass',
          trackingId: 'impact-click',
        }),
      })
    );
  });

  it('preserves Impact tracking parameters through unauthenticated OAuth redirects', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({ user: null } as Awaited<
      ReturnType<typeof getUserFromAuth>
    >);

    const response = await GET(
      new NextRequest(
        'http://localhost:3000/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer&signup=true&_saasquatch=pass-cookie&rsCode=PASSCODE&im_ref=impact-click&utm_campaign=launch'
      )
    );

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/users/sign_in');
    expect(location.searchParams.get('callbackPath')).toBe('/subscriptions/kilo-pass/refer');
    expect(location.searchParams.get('signup')).toBe('true');
    expect(location.searchParams.get('_saasquatch')).toBe('pass-cookie');
    expect(location.searchParams.get('rsCode')).toBe('PASSCODE');
    expect(location.searchParams.get('im_ref')).toBe('impact-click');
    expect(location.searchParams.get('utm_campaign')).toBe('launch');
  });

  it('continues redirect flow when affiliate attribution lookup fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetAffiliateAttribution.mockRejectedValueOnce(new Error('affiliate lookup unavailable'));

    const response = await GET(
      new NextRequest('http://localhost:3000/users/after-sign-in?im_ref=impact-click-123')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/users/continue?to=%2Fprofile'
    );
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      '[after-sign-in] failed to persist affiliate attribution',
      expect.objectContaining({
        userId: 'user-after-sign-in',
        error: 'affiliate lookup unavailable',
      })
    );
    consoleError.mockRestore();
  });

  it('routes default landing through the interstitial', async () => {
    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/users/continue?to=%2Fprofile'
    );
  });

  it('keeps the web-only Claw callback outside the mobile interstitial', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/users/after-sign-in?callbackPath=%2Fclaw')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/claw');
  });

  it('preserves callbackPath=/admin/secrets through after-sign-in', async () => {
    // The full round trip the recovery arms rely on: getSignInCallbackUrl keeps the
    // callback, and this route redirects a signed-in operator onto it (not /profile).
    expect(getSignInCallbackUrl({ callbackPath: '/admin/secrets' })).toBe(
      '/users/after-sign-in?callbackPath=%2Fadmin%2Fsecrets'
    );
    const response = await GET(
      new NextRequest('http://localhost:3000/users/after-sign-in?callbackPath=%2Fadmin%2Fsecrets')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/admin/secrets');
  });

  it('routes callbackPath=/cloud/sessions through the interstitial', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/users/after-sign-in?callbackPath=%2Fcloud%2Fsessions')
    );

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/users/continue');
    expect(location.searchParams.get('to')).toBe('/cloud/sessions');
  });

  // The organization root is an app-owned row (it is where an accepted
  // invitation lands), so it follows `/cloud/sessions` and every other claimed
  // path: a server redirect to it would be handed to the installed app, so the
  // browser goes through the client-side bounce instead. Same destination, and
  // the interstitial is not platform-gated.
  it('routes single-org /organizations/<id> through the interstitial', async () => {
    mockGetProfileRedirectPath.mockResolvedValueOnce('/organizations/org-1');

    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/users/continue');
    expect(location.searchParams.get('to')).toBe('/organizations/org-1');
  });

  it('does not route /account-verification through the interstitial', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: null,
        has_validation_stytch: null,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/account-verification');
  });

  it('does not route /sign-in-to-editor through the interstitial', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/users/after-sign-in?source=code-oss')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/sign-in-to-editor');
  });

  it('does not route /account-blocked through the interstitial', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: 'payment',
        has_validation_stytch: true,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/account-blocked');
  });

  it('routes an account with a block timestamp to /account-blocked', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: null,
        blocked_at: '2026-01-15T12:00:00.000Z',
        has_validation_stytch: true,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://localhost:3000/account-blocked');
  });

  it('does not route unauthenticated /users/sign_in through the interstitial', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({ user: null } as Awaited<
      ReturnType<typeof getUserFromAuth>
    >);

    const response = await GET(new NextRequest('http://localhost:3000/users/after-sign-in'));

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/users/sign_in');
  });
});

describe('app shell hand-off start callback', () => {
  const callbackPath = '/app-shell/handoff/start?page=connected-accounts';

  /**
   * What SignInForm's useSignInFlow builds when it starts a provider sign-in:
   * the shell sign-in page's params go through `getSignInCallbackUrl`, and the
   * provider returns the browser to `/users/after-sign-in`.
   */
  async function followSignIn(params: Record<string, string>) {
    const afterSignIn = getSignInCallbackUrl(params);
    expect(new URL(afterSignIn, 'http://localhost:3000').pathname).toBe('/users/after-sign-in');
    return GET(new NextRequest(`http://localhost:3000${afterSignIn}`));
  }

  it('returns the shell start route with the same query after sign-in', async () => {
    const response = await followSignIn({ callbackPath });

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`http://localhost:3000${callbackPath}`);
  });

  it('keeps the callback on the new-user verification hop', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: null,
        has_validation_stytch: null,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await followSignIn({ callbackPath });

    expect(response.headers.get('location')).toBe(
      `http://localhost:3000/account-verification?callbackPath=${encodeURIComponent(callbackPath)}`
    );
  });

  it.each([
    '/app-shell/handoff/start?page=connected-accounts&page=github-app',
    '/app-shell/handoff/start?page=unknown',
    '/app-shell/other',
  ])('drops %s and lands on the profile', async dropped => {
    expect(getSignInCallbackUrl({ callbackPath: dropped })).toBe('/users/after-sign-in');

    const response = await GET(
      new NextRequest(
        `http://localhost:3000/users/after-sign-in?${new URLSearchParams({ callbackPath: dropped })}`
      )
    );

    // The dropped destinations fall back to the profile landing, which goes
    // through the app-link interstitial.
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/users/continue?to=%2Fprofile'
    );
  });
});
