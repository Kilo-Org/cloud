import { describe, expect, it } from '@jest/globals';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  buildKiloPassCheckoutMetadata,
  checkoutSessionMatchesProductMetadata,
} from '@/lib/kilo-pass/checkout-metadata';

const BASE_PARAMS = {
  kiloUserId: 'user_123',
  tier: KiloPassTier.Tier19,
  cadence: KiloPassCadence.Monthly,
  affiliateTrackingId: 'affiliate_123',
  paidCreditPolicy: 'one_year' as const,
};

const HOSTING = {
  plan: 'standard' as const,
  instanceId: 'instance_123',
  priceVersion: '2026-05-10',
};

describe('buildKiloPassCheckoutMetadata', () => {
  it('emits hosted KiloClaw fields alongside the core product fields', () => {
    expect(buildKiloPassCheckoutMetadata({ ...BASE_PARAMS, hosting: HOSTING })).toEqual({
      type: 'kilo-pass',
      kiloUserId: 'user_123',
      affiliateTrackingId: 'affiliate_123',
      tier: 'tier_19',
      cadence: 'monthly',
      kiloclawHostingPlan: 'standard',
      kiloclawInstanceId: 'instance_123',
      kiloclawPriceVersion: '2026-05-10',
      paid_credit_policy: 'one_year',
    });
  });

  it('omits hosted KiloClaw fields when hosting is not provided', () => {
    expect(buildKiloPassCheckoutMetadata(BASE_PARAMS)).toEqual({
      type: 'kilo-pass',
      kiloUserId: 'user_123',
      affiliateTrackingId: 'affiliate_123',
      tier: 'tier_19',
      cadence: 'monthly',
      paid_credit_policy: 'one_year',
    });
  });
});

describe('checkoutSessionMatchesProductMetadata', () => {
  const requestedMetadata = buildKiloPassCheckoutMetadata({ ...BASE_PARAMS, hosting: HOSTING });

  it('ignores identity and attribution fields when matching reuse', () => {
    expect(
      checkoutSessionMatchesProductMetadata(
        {
          ...requestedMetadata,
          kiloUserId: 'other_user',
          affiliateTrackingId: 'other_affiliate',
        },
        {
          ...requestedMetadata,
          kiloUserId: 'requested_user',
          affiliateTrackingId: 'requested_affiliate',
        }
      )
    ).toBe(true);
  });

  it.each<[string, Record<string, string>]>([
    ['tier', { tier: 'tier_49' }],
    ['cadence', { cadence: 'yearly' }],
    ['kiloclawHostingPlan', { kiloclawHostingPlan: 'commit' }],
    ['kiloclawInstanceId', { kiloclawInstanceId: 'instance_other' }],
    ['kiloclawPriceVersion', { kiloclawPriceVersion: '2026-06-01' }],
    ['paid_credit_policy', { paid_credit_policy: 'legacy' }],
  ])('rejects reuse when %s differs', (_field, override) => {
    expect(
      checkoutSessionMatchesProductMetadata(
        { ...requestedMetadata, ...override },
        requestedMetadata
      )
    ).toBe(false);
  });

  it('rejects reuse when the session is missing a requested hosted KiloClaw field', () => {
    const { kiloclawInstanceId: _omitted, ...sessionWithoutInstance } = requestedMetadata;
    expect(checkoutSessionMatchesProductMetadata(sessionWithoutInstance, requestedMetadata)).toBe(
      false
    );
  });
});
