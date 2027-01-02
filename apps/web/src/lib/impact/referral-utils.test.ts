import { describe, expect, it } from '@jest/globals';
import { PRESERVED_SIGN_IN_QUERY_PARAMS } from '@/lib/getSignInCallbackUrl';
import { ImpactReferralProduct } from '@kilocode/db/schema-types';
import {
  IMPACT_AFFILIATE_QUERY_PARAMS,
  IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH,
  IMPACT_REFERRAL_PRODUCT_LABELS,
  IMPACT_REFERRAL_QUERY_PARAMS,
  IMPACT_REFERRAL_TOUCH_VALIDITY_MS,
  IMPACT_UTM_QUERY_PARAMS,
  parseImpactAffiliateTouchFromUrl,
  parseImpactReferralTouchFromUrl,
  redactLandingPathForLogs,
  redactOpaqueTrackingValueForLogs,
  sanitizeOpaqueTrackingValue,
} from '@/lib/impact/referral-utils';

describe('impact referral utils', () => {
  it('accepts opaque tracking values within the configured limit', () => {
    expect(sanitizeOpaqueTrackingValue('abc123')).toEqual({
      acceptedValue: 'abc123',
      originalLength: 6,
      isAccepted: true,
    });
  });

  it('rejects opaque tracking values above the configured limit', () => {
    const tooLongValue = 'x'.repeat(IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH + 1);
    expect(sanitizeOpaqueTrackingValue(tooLongValue)).toEqual({
      acceptedValue: null,
      originalLength: tooLongValue.length,
      isAccepted: false,
    });
  });

  it('redacts opaque tracking values for logs without exposing the full value', () => {
    expect(redactOpaqueTrackingValueForLogs('abcd1234wxyz5678')).toBe('abcd…5678');
    expect(redactOpaqueTrackingValueForLogs('tiny')).toBe('[redacted]');
    expect(redactOpaqueTrackingValueForLogs(null)).toBeNull();
  });

  it('redacts landing path query values for logs', () => {
    expect(
      redactLandingPathForLogs('/get-started?_saasquatch=sq-cookie&rsCode=abc&utm_campaign=launch')
    ).toBe('/get-started?_saasquatch=redacted&rsCode=redacted&utm_campaign=redacted');
    expect(redactLandingPathForLogs('/get-started')).toBe('/get-started');
    expect(redactLandingPathForLogs(null)).toBeNull();
  });

  it('parses referral touches and applies a 30 day expiry window', () => {
    const now = new Date('2026-04-23T10:00:00.000Z');
    const touch = parseImpactReferralTouchFromUrl(
      'https://kilo.ai/subscriptions/kilo-pass/refer?_saasquatch=sq-cookie&rsCode=abc&rsShareMedium=email&rsEngagementMedium=link&utm_source=impact',
      now
    );

    expect(touch).toEqual({
      product: 'kilo_pass',
      programKey: 'kilo_pass',
      opaqueTrackingValue: 'sq-cookie',
      trackingValueLength: 9,
      isTrackingValueAccepted: true,
      rsCode: 'abc',
      rsShareMedium: 'email',
      rsEngagementMedium: 'link',
      landingPath:
        '/subscriptions/kilo-pass/refer?_saasquatch=sq-cookie&rsCode=abc&rsShareMedium=email&rsEngagementMedium=link&utm_source=impact',
      utmSource: 'impact',
      utmMedium: null,
      utmCampaign: null,
      utmTerm: null,
      utmContent: null,
      touchedAt: now,
      expiresAt: new Date(now.getTime() + IMPACT_REFERRAL_TOUCH_VALIDITY_MS),
    });
  });

  it('does not record referral touches that target no live referral program', () => {
    expect(
      parseImpactReferralTouchFromUrl('https://kilo.ai/get-started?_saasquatch=sq-cookie')
    ).toBeNull();
    expect(
      parseImpactReferralTouchFromUrl(
        'https://kilo.ai/users/after-sign-in?callbackPath=%2Fclaw%2Fnew&_saasquatch=sq-cookie'
      )
    ).toBeNull();
  });

  it('marks Kilo Pass callback paths as Kilo Pass referral touches', () => {
    const touch = parseImpactReferralTouchFromUrl(
      'https://kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&_saasquatch=pass-cookie'
    );

    expect(touch?.product).toBe('kilo_pass');
    expect(touch?.programKey).toBe('kilo_pass');
    expect(touch?.opaqueTrackingValue).toBe('pass-cookie');
  });

  it('keeps referral metadata for diagnostics when _saasquatch is missing', () => {
    const touch = parseImpactReferralTouchFromUrl(
      'https://kilo.ai/subscriptions/kilo-pass/refer?rsCode=abc&rsShareMedium=email'
    );

    expect(touch?.opaqueTrackingValue).toBeNull();
    expect(touch?.trackingValueLength).toBe(0);
    expect(touch?.isTrackingValueAccepted).toBe(false);
    expect(touch?.rsCode).toBe('abc');
  });

  it('ignores over-limit referral values for attribution and metadata', () => {
    const tooLongValue = 'x'.repeat(IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH + 1);
    const touch = parseImpactReferralTouchFromUrl(
      `https://kilo.ai/subscriptions/kilo-pass/refer?_saasquatch=${tooLongValue}&rsCode=${tooLongValue}&rsShareMedium=email`
    );

    expect(touch?.opaqueTrackingValue).toBeNull();
    expect(touch?.trackingValueLength).toBe(tooLongValue.length);
    expect(touch?.isTrackingValueAccepted).toBe(false);
    expect(touch?.rsCode).toBeNull();
    expect(touch?.rsShareMedium).toBe('email');
  });

  it('parses affiliate touches from im_ref and override cookies', () => {
    const fromQuery = parseImpactAffiliateTouchFromUrl('https://kilo.ai/?im_ref=impact-click');
    expect(fromQuery?.trackingId).toBe('impact-click');
    expect(fromQuery?.product).toBe('kiloclaw');

    const fromCookie = parseImpactAffiliateTouchFromUrl('https://kilo.ai/', 'impact-cookie-click');
    expect(fromCookie?.trackingId).toBe('impact-cookie-click');
  });

  it('marks Kilo Pass callback paths as Kilo Pass affiliate touches', () => {
    const touch = parseImpactAffiliateTouchFromUrl(
      'https://kilo.ai/users/after-sign-in?callbackPath=%2Fsubscriptions%2Fkilo-pass&im_ref=impact-click'
    );

    expect(touch?.product).toBe('kilo_pass');
    expect(touch?.trackingId).toBe('impact-click');
  });

  it('ignores over-limit affiliate values for attribution', () => {
    const tooLongValue = 'x'.repeat(IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH + 1);
    const touch = parseImpactAffiliateTouchFromUrl(`https://kilo.ai/?im_ref=${tooLongValue}`);

    expect(touch?.trackingId).toBeNull();
    expect(touch?.trackingValueLength).toBe(tooLongValue.length);
    expect(touch?.isTrackingValueAccepted).toBe(false);
  });

  it('defines labels and retirement metadata for every referral product', () => {
    expect(Object.keys(IMPACT_REFERRAL_PRODUCT_LABELS).sort()).toEqual(
      Object.values(ImpactReferralProduct).sort()
    );
    expect(IMPACT_REFERRAL_PRODUCT_LABELS[ImpactReferralProduct.KiloPass]).toEqual({
      label: 'Kilo Pass',
    });
    expect(IMPACT_REFERRAL_PRODUCT_LABELS[ImpactReferralProduct.KiloClaw]).toEqual({
      label: 'KiloClaw',
      retired: true,
    });
  });

  it('reads every UTM attribution parameter from its canonical query key', () => {
    const searchParams = new URLSearchParams({
      [IMPACT_AFFILIATE_QUERY_PARAMS.trackingId]: 'impact-click',
      [IMPACT_UTM_QUERY_PARAMS.source]: 'newsletter',
      [IMPACT_UTM_QUERY_PARAMS.medium]: 'email',
      [IMPACT_UTM_QUERY_PARAMS.campaign]: 'launch',
      [IMPACT_UTM_QUERY_PARAMS.term]: 'auth',
      [IMPACT_UTM_QUERY_PARAMS.content]: 'cta',
    });
    const touch = parseImpactAffiliateTouchFromUrl(`https://kilo.ai/?${searchParams.toString()}`);

    expect(touch?.trackingId).toBe('impact-click');
    expect(touch?.utmSource).toBe('newsletter');
    expect(touch?.utmMedium).toBe('email');
    expect(touch?.utmCampaign).toBe('launch');
    expect(touch?.utmTerm).toBe('auth');
    expect(touch?.utmContent).toBe('cta');
  });

  it('keeps the sign-in callback allowlist aligned with the canonical Impact query params', () => {
    expect(PRESERVED_SIGN_IN_QUERY_PARAMS).toEqual([
      'source',
      IMPACT_AFFILIATE_QUERY_PARAMS.trackingId,
      IMPACT_REFERRAL_QUERY_PARAMS.trackingValue,
      IMPACT_REFERRAL_QUERY_PARAMS.rsCode,
      IMPACT_REFERRAL_QUERY_PARAMS.rsShareMedium,
      IMPACT_REFERRAL_QUERY_PARAMS.rsEngagementMedium,
      IMPACT_UTM_QUERY_PARAMS.source,
      IMPACT_UTM_QUERY_PARAMS.medium,
      IMPACT_UTM_QUERY_PARAMS.campaign,
      IMPACT_UTM_QUERY_PARAMS.term,
      IMPACT_UTM_QUERY_PARAMS.content,
    ]);
  });
});
