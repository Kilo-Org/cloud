import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyOrganizationEntitlement,
  getDaysRemainingInTrial,
  getOrgTrialStatusFromDays,
  isPaidOrganizationSeatSubscriptionStatus,
  isTerminalOrganizationSeatPurchaseStatus,
  OSS_SPONSORSHIP_TIERS,
  isOssSponsorshipTier,
  ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES,
  PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES,
  STRIPE_SUBSCRIPTION_STATUSES,
  TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES,
  toOrganizationSeatPurchaseSubscriptionStatus,
  UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS,
  type OrganizationEntitlementOrganization,
} from '..';

describe('getOrgTrialStatusFromDays', () => {
  it('maps active, ending, and expired day ranges', () => {
    expect(getOrgTrialStatusFromDays(14)).toBe('trial_active');
    expect(getOrgTrialStatusFromDays(8)).toBe('trial_active');
    expect(getOrgTrialStatusFromDays(7)).toBe('trial_ending_soon');
    expect(getOrgTrialStatusFromDays(4)).toBe('trial_ending_soon');
    expect(getOrgTrialStatusFromDays(3)).toBe('trial_ending_very_soon');
    expect(getOrgTrialStatusFromDays(1)).toBe('trial_ending_very_soon');
    expect(getOrgTrialStatusFromDays(0)).toBe('trial_expires_today');
    expect(getOrgTrialStatusFromDays(-1)).toBe('trial_expired_soft');
    expect(getOrgTrialStatusFromDays(-3)).toBe('trial_expired_soft');
    expect(getOrgTrialStatusFromDays(-4)).toBe('trial_expired_hard');
  });
});

describe('getDaysRemainingInTrial', () => {
  const fixedNow = '2024-01-15T12:00:00.000Z';
  const fixedNowMs = new Date(fixedNow).getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(fixedNow));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses explicit trial deadlines and created-at fallback', () => {
    const createdAt = new Date(fixedNowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
    const explicitFutureDeadline = new Date(fixedNowMs + 14 * 24 * 60 * 60 * 1000).toISOString();
    const explicitPastDeadline = new Date(fixedNowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
    const tenDaysAgo = new Date(fixedNowMs - 10 * 24 * 60 * 60 * 1000).toISOString();

    expect(getDaysRemainingInTrial(explicitFutureDeadline, createdAt)).toBe(14);
    expect(getDaysRemainingInTrial(explicitPastDeadline, createdAt)).toBe(-5);
    expect(getDaysRemainingInTrial(null, fixedNow)).toBe(14);
    expect(getDaysRemainingInTrial(null, tenDaysAgo)).toBe(4);
  });
});

describe('classifyOrganizationEntitlement', () => {
  const now = new Date('2026-05-18T12:00:00.000Z');
  const hardExpiredTrialEnd = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const softExpiredTrialEnd = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();

  function classify(
    organizationOverrides: Partial<OrganizationEntitlementOrganization> = {},
    latestSeatPurchaseStatus: string | null = null
  ) {
    const { settings, ...organizationFields } = organizationOverrides;
    const organization: OrganizationEntitlementOrganization = {
      created_at: '2026-05-01T12:00:00.000Z',
      free_trial_end_at: hardExpiredTrialEnd,
      require_seats: true,
      ...organizationFields,
      settings: {
        ...settings,
      },
    };

    return classifyOrganizationEntitlement({
      organization,
      latestSeatPurchaseStatus,
      now,
    });
  }

  it('enforces hard-expired unentitled organizations but not soft-expired ones', () => {
    expect(classify()).toMatchObject({
      bypassReason: null,
      displayStatus: 'trial_expired_hard',
      hasEntitlement: false,
      hasPaidSeatEntitlement: false,
      isTrialExpiredForEnforcement: true,
      trialStatus: 'trial_expired_hard',
    });
    expect(classify({ free_trial_end_at: softExpiredTrialEnd })).toMatchObject({
      bypassReason: null,
      displayStatus: 'trial_expired_soft',
      hasEntitlement: true,
      isTrialExpiredForEnforcement: false,
      trialStatus: 'trial_expired_soft',
    });
  });

  it.each(PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES)(
    'treats %s seat purchases as paid entitlement',
    subscriptionStatus => {
      expect(classify({}, subscriptionStatus)).toMatchObject({
        bypassReason: 'paid_seat_purchase',
        displayStatus: 'subscribed',
        hasEntitlement: true,
        hasPaidSeatEntitlement: true,
        isTrialExpiredForEnforcement: false,
      });
    }
  );

  it.each([
    'ended',
    'pending_cancel',
    'incomplete',
    'incomplete_expired',
    'canceled',
    'unpaid',
    'paused',
    'an_unrecognized_provider_status',
  ] satisfies string[])(
    'keeps a hard-expired trial enforced for %s seat purchases',
    subscriptionStatus => {
      expect(classify({}, subscriptionStatus)).toMatchObject({
        bypassReason: null,
        displayStatus: 'trial_expired_hard',
        hasEntitlement: false,
        hasPaidSeatEntitlement: false,
        isTrialExpiredForEnforcement: true,
        trialStatus: 'trial_expired_hard',
      });
    }
  );

  it.each([
    ['require_seats_disabled', { require_seats: false }],
    ['oss_sponsorship', { settings: { oss_sponsorship_tier: 1 } }],
    ['trial_messaging_suppressed', { settings: { suppress_trial_messaging: true } }],
  ] satisfies Array<[string, Partial<OrganizationEntitlementOrganization>]>)(
    'reports %s bypasses as subscribed',
    (bypassReason, organizationOverrides) => {
      expect(classify(organizationOverrides)).toMatchObject({
        bypassReason,
        displayStatus: 'subscribed',
        hasEntitlement: true,
        hasPaidSeatEntitlement: false,
        isTrialExpiredForEnforcement: false,
      });
    }
  );
});

describe('canonical OSS sponsorship tier catalog', () => {
  it('derives the OSS tiers and guard from one tuple', () => {
    expect(OSS_SPONSORSHIP_TIERS).toEqual([1, 2, 3]);
    for (const tier of OSS_SPONSORSHIP_TIERS) {
      expect(isOssSponsorshipTier(tier)).toBe(true);
    }
    for (const value of [0, 4, null, undefined, '1', 'constructor']) {
      expect(isOssSponsorshipTier(value)).toBe(false);
    }
  });
});

describe('canonical Stripe subscription status catalog', () => {
  it('lists every provider status and derives the seat-purchase catalog with ended', () => {
    expect(STRIPE_SUBSCRIPTION_STATUSES).toEqual([
      'active',
      'past_due',
      'canceled',
      'incomplete',
      'incomplete_expired',
      'trialing',
      'unpaid',
      'paused',
    ]);
    expect(ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES).toEqual([
      ...STRIPE_SUBSCRIPTION_STATUSES,
      'ended',
    ]);
    expect(new Set(ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES).size).toBe(
      ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES.length
    );
  });

  it('defines terminal seat-purchase statuses as exactly ended, canceled, and incomplete_expired', () => {
    expect(TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES).toEqual([
      'ended',
      'canceled',
      'incomplete_expired',
    ]);
    const terminalStatuses: ReadonlySet<string> = new Set(
      TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES
    );
    for (const status of ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES) {
      expect(isTerminalOrganizationSeatPurchaseStatus(status)).toBe(terminalStatuses.has(status));
    }
    expect(
      isTerminalOrganizationSeatPurchaseStatus(UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS)
    ).toBe(false);
    expect(isTerminalOrganizationSeatPurchaseStatus('constructor')).toBe(false);
  });
});

describe('toOrganizationSeatPurchaseSubscriptionStatus', () => {
  const paidStatuses: ReadonlySet<string> = new Set(PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES);
  const knownStatuses: ReadonlySet<string> = new Set(
    ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES
  );

  it('keeps every paid status in the known list', () => {
    for (const status of PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES) {
      expect(knownStatuses.has(status)).toBe(true);
    }
  });

  it('round-trips every named status unchanged', () => {
    for (const status of ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES) {
      expect(toOrganizationSeatPurchaseSubscriptionStatus(status)).toBe(status);
    }
  });

  it('maps a status the union does not name to the sentinel', () => {
    for (const status of ['pending_cancel', 'an_unrecognized_provider_status', '']) {
      expect(toOrganizationSeatPurchaseSubscriptionStatus(status)).toBe(
        UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS
      );
    }
  });

  it('treats the named statuses as paid exactly when the paid set names them', () => {
    for (const status of ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES) {
      expect(isPaidOrganizationSeatSubscriptionStatus(status)).toBe(paidStatuses.has(status));
    }
    expect(
      isPaidOrganizationSeatSubscriptionStatus(UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS)
    ).toBe(false);
  });
});
