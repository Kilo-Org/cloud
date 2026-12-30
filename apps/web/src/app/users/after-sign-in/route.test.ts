import { after, NextRequest } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'http://localhost:3000',
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: jest.fn(async () => 'after-sign-in-proof-test-secret'),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@/lib/user/profile-redirect-path', () => ({
  getProfileRedirectPath: jest.fn(async () => '/profile'),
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

const mockPostHogCapture = jest.fn();

jest.mock('@kilocode/web-shared/lib/posthog', () =>
  jest.fn(() => ({ capture: mockPostHogCapture }))
);

jest.mock('@/lib/survey-redirect', () => ({
  maybeInterceptWithSurvey: jest.fn((_, responsePath: string) => responsePath),
}));

jest.mock('@/lib/credit-campaigns', () => ({
  isCreditCampaignCallback: jest.fn(() => null),
  lookupCampaignBySlug: jest.fn(),
}));

import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import {
  IMPACT_APP_TRACKED_CLICK_ID_COOKIE,
  IMPACT_CLICK_ID_COOKIE,
} from '@/lib/impact/affiliate-utils';
import {
  queueImpactAdvocateParticipantRegistration,
  recordImpactAffiliateTouch,
  recordImpactReferralTouch,
} from '@/lib/impact/referral';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import {
  AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE,
  signAfterSignInAttributionProof,
} from '@/lib/auth/after-sign-in-attribution-proof';
import { GET } from './route';

const AFTER_SIGN_IN_PROOF_SECRET = 'after-sign-in-proof-test-secret';

function proofCookie(url: string, userId = 'user-after-sign-in'): string {
  const token = signAfterSignInAttributionProof({
    userId,
    target: url,
    secret: AFTER_SIGN_IN_PROOF_SECRET,
  });
  if (token === null) throw new Error('could not sign test proof');
  return `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=${token}`;
}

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

async function flushAfterCallbacks() {
  for (const [task] of jest.mocked(after).mock.calls) {
    if (typeof task === 'function') {
      await task();
    } else {
      await task;
    }
  }
  jest.mocked(after).mockClear();
}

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
    const url =
      'https://app.kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer&_saasquatch=pass-cookie&rsCode=PASSCODE';
    const response = await GET(new NextRequest(url, { headers: { cookie: proofCookie(url) } }));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/subscriptions/kilo-pass/refer'
    );
    expect(mockRecordImpactReferralTouch).not.toHaveBeenCalled();
    expect(mockQueueImpactAdvocateParticipantRegistration).not.toHaveBeenCalled();
    await flushAfterCallbacks();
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
    const url =
      'https://app.kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&im_ref=impact-click';
    const response = await GET(new NextRequest(url, { headers: { cookie: proofCookie(url) } }));

    expect(response.status).toBe(307);
    expect(mockRecordImpactAffiliateTouch).not.toHaveBeenCalled();
    await flushAfterCallbacks();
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

  it('continues redirect flow when affiliate attribution persistence fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordAffiliateAttributionAndQueueParentEvent.mockRejectedValueOnce(
      new Error('affiliate persistence unavailable')
    );

    const url = 'https://app.kilo.ai/users/after-sign-in?im_ref=impact-click-123';
    const response = await GET(new NextRequest(url, { headers: { cookie: proofCookie(url) } }));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/users/continue?to=%2Fprofile'
    );
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).not.toHaveBeenCalled();
    await flushAfterCallbacks();
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[after-sign-in] failed to persist affiliate attribution',
      expect.objectContaining({
        userId: 'user-after-sign-in',
        error: 'affiliate persistence unavailable',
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

  it('does not persist URL im_ref attribution for a cookie-authenticated GET without a sign-in proof', async () => {
    const response = await GET(
      new NextRequest('https://app.kilo.ai/users/after-sign-in?im_ref=attacker-click')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`${APP_URL}/users/continue?to=%2Fprofile`);
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).not.toHaveBeenCalled();
    expect(mockRecordImpactAffiliateTouch).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it('does not record referral touches or enroll Impact Advocate without a sign-in proof', async () => {
    const response = await GET(
      new NextRequest(
        'https://app.kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer&_saasquatch=pass-cookie&rsCode=PASSCODE'
      )
    );

    expect(response.status).toBe(307);
    expect(mockRecordImpactReferralTouch).not.toHaveBeenCalled();
    expect(mockQueueImpactAdvocateParticipantRegistration).not.toHaveBeenCalled();
  });

  it('rejects proofs bound to another user, tampered query parameters, or expired timestamps', async () => {
    const baseUrl =
      'https://app.kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&im_ref=impact-click';

    const wrongUser = await GET(
      new NextRequest(baseUrl, { headers: { cookie: proofCookie(baseUrl, 'other-user') } })
    );
    expect(wrongUser.status).toBe(307);

    const tamperedUrl = baseUrl.replace('im_ref=impact-click', 'im_ref=attacker');
    const tampered = await GET(
      new NextRequest(tamperedUrl, { headers: { cookie: proofCookie(baseUrl) } })
    );
    expect(tampered.status).toBe(307);

    const expiredToken = signAfterSignInAttributionProof({
      userId: 'user-after-sign-in',
      target: baseUrl,
      secret: AFTER_SIGN_IN_PROOF_SECRET,
      now: Date.now() - 20 * 60 * 1000,
    });
    const expired = await GET(
      new NextRequest(baseUrl, {
        headers: { cookie: `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=${expiredToken}` },
      })
    );
    expect(expired.status).toBe(307);

    expect(mockRecordAffiliateAttributionAndQueueParentEvent).not.toHaveBeenCalled();
    expect(mockRecordImpactAffiliateTouch).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it('clears the sign-in proof cookie after a verified authenticated GET', async () => {
    const url =
      'https://app.kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&im_ref=impact-click';
    const response = await GET(new NextRequest(url, { headers: { cookie: proofCookie(url) } }));

    expect(response.headers.getSetCookie()).toContain(
      `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`
    );
    expect(mockRecordImpactAffiliateTouch).not.toHaveBeenCalled();
    await flushAfterCallbacks();
    expect(mockRecordImpactAffiliateTouch).toHaveBeenCalled();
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
    expect(mockGetProfileRedirectPath).not.toHaveBeenCalled();
  });

  it('sends signup product attribution with the user id instead of the email address', async () => {
    const canaryEmail = 'canary-signup-email@example.invalid';
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: canaryEmail,
        blocked_reason: null,
        has_validation_stytch: null,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await GET(
      new NextRequest('https://example.test/users/after-sign-in?callbackPath=%2Fcloud%2Fsessions')
    );

    expect(response.status).toBe(307);
    expect(mockPostHogCapture).toHaveBeenCalledTimes(1);
    expect(mockPostHogCapture).toHaveBeenCalledWith({
      distinctId: 'user-after-sign-in',
      event: 'signup_product_attributed',
      properties: {
        first_product_signup: 'cloud-agent',
        signup_destination: '/cloud/sessions',
        $set_once: { first_product_signup: 'cloud-agent' },
      },
    });
    expect(JSON.stringify(mockPostHogCapture.mock.calls)).not.toContain(canaryEmail);
  });

  it('skips the profile lookup for unverified new users even with a callback path', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({
      user: {
        id: 'user-after-sign-in',
        google_user_email: 'after-sign-in@example.com',
        blocked_reason: null,
        has_validation_stytch: null,
      },
    } as Awaited<ReturnType<typeof getUserFromAuth>>);

    const response = await GET(
      new NextRequest('https://example.test/users/after-sign-in?callbackPath=%2Fcloud%2Fsessions')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      `${APP_URL}/account-verification?callbackPath=${encodeURIComponent('/cloud/sessions')}`
    );
    expect(mockGetProfileRedirectPath).not.toHaveBeenCalled();
  });

  it('defers Impact affiliate touch and URL im_ref attribution writes until after the redirect response', async () => {
    const url =
      'https://example.test/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer&im_ref=impact-click';
    const response = await GET(new NextRequest(url, { headers: { cookie: proofCookie(url) } }));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`${APP_URL}/subscriptions/kilo-pass/refer`);
    expect(mockRecordImpactAffiliateTouch).not.toHaveBeenCalled();
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalled();

    await flushAfterCallbacks();

    expect(mockRecordImpactAffiliateTouch).toHaveBeenCalled();
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-after-sign-in',
        provider: 'impact',
        trackingId: 'impact-click',
      })
    );
  });

  it('persists cookie-derived attribution before redirecting and sets the marker after success', async () => {
    const url = 'https://app.kilo.ai/users/after-sign-in';
    const response = await GET(
      new NextRequest(url, {
        headers: {
          cookie: `${proofCookie(url)}; ${IMPACT_CLICK_ID_COOKIE}=shared-impact-click`,
        },
      })
    );

    expect(response.status).toBe(307);
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-after-sign-in',
        provider: 'impact',
        trackingId: 'shared-impact-click',
      })
    );
    expect(
      response.headers
        .getSetCookie()
        .some(cookie =>
          cookie.startsWith(`${IMPACT_APP_TRACKED_CLICK_ID_COOKIE}=shared-impact-click;`)
        )
    ).toBe(true);
  });

  it('leaves the app marker unset when cookie-derived attribution fails so the next sign-in retries', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordAffiliateAttributionAndQueueParentEvent.mockRejectedValueOnce(
      new Error('affiliate persistence unavailable')
    );

    const url = 'https://app.kilo.ai/users/after-sign-in';
    const headers = {
      cookie: `${proofCookie(url)}; ${IMPACT_CLICK_ID_COOKIE}=shared-impact-click`,
    };

    const failed = await GET(new NextRequest(url, { headers }));
    expect(failed.status).toBe(307);
    expect(
      failed.headers
        .getSetCookie()
        .some(cookie => cookie.startsWith(`${IMPACT_APP_TRACKED_CLICK_ID_COOKIE}=`))
    ).toBe(false);
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[after-sign-in] failed to persist affiliate attribution',
      expect.objectContaining({
        userId: 'user-after-sign-in',
        error: 'affiliate persistence unavailable',
      })
    );

    const retried = await GET(new NextRequest(url, { headers }));
    expect(retried.status).toBe(307);
    expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledTimes(2);
    expect(
      retried.headers
        .getSetCookie()
        .some(cookie =>
          cookie.startsWith(`${IMPACT_APP_TRACKED_CLICK_ID_COOKIE}=shared-impact-click;`)
        )
    ).toBe(true);

    consoleError.mockRestore();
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
