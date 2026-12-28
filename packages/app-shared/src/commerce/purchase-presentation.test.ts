import { describe, expect, expectTypeOf, it } from 'vitest';

import { STRIPE_SUBSCRIPTION_STATUSES as CANONICAL_STRIPE_SUBSCRIPTION_STATUSES } from '@kilocode/organization-entitlement';
import {
  KILO_PASS_CANCELLABLE_SUBSCRIPTION_STATUSES,
  KILO_PASS_ENDED_SUBSCRIPTION_STATUSES,
  KILO_PASS_LIVE_SUBSCRIPTION_STATUSES,
  KILO_PASS_SUBSCRIPTION_STATUSES,
  KILO_PASS_TIERS,
  KiloPassTier,
  PURCHASE_CTA_ACTIONS,
  PURCHASE_PRESENTATION_REASONS,
  canCancelKiloPassSubscription,
  canResumeCancelledKiloPassSubscription,
  canResumePausedKiloPassSubscription,
  isKiloPassSubscriptionEndedStatus,
  isKiloPassSubscriptionLiveStatus,
  mapKiloPassStatusToClass,
  resolvePurchasePresentation,
  type KiloPassLiveSubscriptionStatus,
  type PurchasePresentationCta,
} from './purchase-presentation';
import {
  KILO_PASS_ORDERED_CADENCES,
  KILO_PASS_ORDERED_TIERS,
  KILO_PASS_TIER_CONFIG,
  KiloPassCadence,
  STRIPE_SUBSCRIPTION_STATUSES as COMMERCE_STRIPE_SUBSCRIPTION_STATUSES,
  getKiloPassTierDisplayName,
} from './index';

describe('resolvePurchasePresentation', () => {
  it('marks iOS credits unavailable with no CTA', () => {
    const result = resolvePurchasePresentation({
      platform: 'ios',
      storefront: 'app_store',
      product: 'credits',
      hasStripeManagedPass: false,
    });

    expect(result.kind).toBe('unavailable');
    expect(result.reason).toBe('credits_not_sold_on_ios');
    expect(result.cta).toEqual({ action: 'none', webPath: null });
  });

  it('marks Android credits as web_management with a /credits CTA', () => {
    const result = resolvePurchasePresentation({
      platform: 'android',
      storefront: 'play',
      product: 'credits',
      hasStripeManagedPass: false,
    });

    expect(result.kind).toBe('web_management');
    expect(result.cta).toEqual({ action: 'open_web', webPath: '/credits' });
  });

  it.each([
    ['ios', 'app_store', false],
    ['ios', 'app_store', true],
    ['android', 'play', false],
  ] as const)(
    'marks %s %s Kilo Pass unavailable when hasStripeManagedPass is %s',
    (platform, storefront, hasStripeManagedPass) => {
      const result = resolvePurchasePresentation({
        platform,
        storefront,
        product: 'kilo_pass',
        hasStripeManagedPass,
      });

      expect(result.kind).toBe('unavailable');
      expect(result.reason).toBe('kilo_pass_not_sold_in_app');
      expect(result.cta).toEqual({ action: 'none', webPath: null });
    }
  );

  it('marks Android Kilo Pass with Stripe as web_management with a /subscriptions/kilo-pass CTA', () => {
    const result = resolvePurchasePresentation({
      platform: 'android',
      storefront: 'play',
      product: 'kilo_pass',
      hasStripeManagedPass: true,
    });

    expect(result.kind).toBe('web_management');
    expect(result.cta).toEqual({
      action: 'open_web',
      webPath: '/subscriptions/kilo-pass',
    });
  });

  it('marks a missing platform as unavailable with no CTA', () => {
    const result = resolvePurchasePresentation({
      platform: null,
      storefront: 'web',
      product: 'kilo_pass',
      hasStripeManagedPass: true,
    });

    expect(result.kind).toBe('unavailable');
    expect(result.reason).toBe('unsupported_combination');
    expect(result.cta).toEqual({ action: 'none', webPath: null });
  });

  it('marks iOS Kilo Pass on a non-App Store storefront as unavailable', () => {
    const result = resolvePurchasePresentation({
      platform: 'ios',
      storefront: 'web',
      product: 'kilo_pass',
      hasStripeManagedPass: false,
    });

    expect(result.kind).toBe('unavailable');
    expect(result.cta).toEqual({ action: 'none', webPath: null });
  });

  it('echoes the program without changing the kind', () => {
    const result = resolvePurchasePresentation({
      platform: 'ios',
      storefront: 'app_store',
      product: 'kilo_pass',
      program: 'promo-123',
      hasStripeManagedPass: false,
    });

    expect(result.kind).toBe('unavailable');
    expect(result.program).toBe('promo-123');
  });

  it('defaults a missing program to null', () => {
    const result = resolvePurchasePresentation({
      platform: 'ios',
      storefront: 'app_store',
      product: 'kilo_pass',
      hasStripeManagedPass: false,
    });

    expect(result.program).toBeNull();
  });

  it('types a CTA as the readonly pairings the resolver produces', () => {
    expectTypeOf<PurchasePresentationCta>().toEqualTypeOf<
      | { readonly action: 'none'; readonly webPath: null }
      | { readonly action: 'open_web'; readonly webPath: string }
    >();
    // The two pairings the doc rules out must stay unassignable.
    expectTypeOf<{ action: 'none'; webPath: '/credits' }>().not.toExtend<PurchasePresentationCta>();
    expectTypeOf<{ action: 'open_web'; webPath: null }>().not.toExtend<PurchasePresentationCta>();
  });
});

describe('mapKiloPassStatusToClass', () => {
  it('maps active to healthy', () => {
    expect(mapKiloPassStatusToClass('active', { hasSubscription: true })).toBe('healthy');
  });

  it('maps incomplete to pending', () => {
    expect(mapKiloPassStatusToClass('incomplete', { hasSubscription: true })).toBe('pending');
  });

  it('maps trialing to pending', () => {
    expect(mapKiloPassStatusToClass('trialing', { hasSubscription: true })).toBe('pending');
  });

  it('maps past_due to retryable', () => {
    expect(mapKiloPassStatusToClass('past_due', { hasSubscription: true })).toBe('retryable');
  });

  it('maps canceled to terminal', () => {
    expect(mapKiloPassStatusToClass('canceled', { hasSubscription: true })).toBe('terminal');
  });

  it('maps incomplete_expired to terminal', () => {
    expect(mapKiloPassStatusToClass('incomplete_expired', { hasSubscription: true })).toBe(
      'terminal'
    );
  });

  it('maps unpaid to terminal', () => {
    expect(mapKiloPassStatusToClass('unpaid', { hasSubscription: true })).toBe('terminal');
  });

  it('maps paused to inactive', () => {
    expect(mapKiloPassStatusToClass('paused', { hasSubscription: true })).toBe('inactive');
  });

  it('maps no subscription to inactive regardless of status', () => {
    expect(mapKiloPassStatusToClass('active', { hasSubscription: false })).toBe('inactive');
  });
});

describe('canonical commerce literals', () => {
  it('derives Kilo Pass statuses from the canonical Stripe catalog', () => {
    expect(KILO_PASS_SUBSCRIPTION_STATUSES).toEqual(CANONICAL_STRIPE_SUBSCRIPTION_STATUSES);
    expect(COMMERCE_STRIPE_SUBSCRIPTION_STATUSES).toEqual(CANONICAL_STRIPE_SUBSCRIPTION_STATUSES);
  });

  it('derives live statuses as the complement of ended statuses', () => {
    expect(KILO_PASS_LIVE_SUBSCRIPTION_STATUSES).toEqual(
      KILO_PASS_SUBSCRIPTION_STATUSES.filter(status => !isKiloPassSubscriptionEndedStatus(status))
    );
    expect(
      [...KILO_PASS_LIVE_SUBSCRIPTION_STATUSES, ...KILO_PASS_ENDED_SUBSCRIPTION_STATUSES].sort()
    ).toEqual([...KILO_PASS_SUBSCRIPTION_STATUSES].sort());
    expect(KILO_PASS_LIVE_SUBSCRIPTION_STATUSES).toEqual([
      'active',
      'past_due',
      'incomplete',
      'trialing',
      'paused',
    ]);
    expect(KILO_PASS_LIVE_SUBSCRIPTION_STATUSES).not.toContain('unpaid');
    expect(KILO_PASS_LIVE_SUBSCRIPTION_STATUSES).not.toContain('canceled');
    expect(KILO_PASS_LIVE_SUBSCRIPTION_STATUSES).not.toContain('incomplete_expired');
    expect(isKiloPassSubscriptionLiveStatus('active')).toBe(true);
    expect(isKiloPassSubscriptionLiveStatus('paused')).toBe(true);
    expect(isKiloPassSubscriptionLiveStatus('unpaid')).toBe(false);
    expect(isKiloPassSubscriptionLiveStatus('canceled')).toBe(false);
    expect(isKiloPassSubscriptionLiveStatus('unknown-status')).toBe(false);
    expectTypeOf<KiloPassLiveSubscriptionStatus>().toEqualTypeOf<
      Exclude<
        (typeof KILO_PASS_SUBSCRIPTION_STATUSES)[number],
        (typeof KILO_PASS_ENDED_SUBSCRIPTION_STATUSES)[number]
      >
    >();
  });

  it('keeps the ended statuses exactly canceled, unpaid, and incomplete_expired', () => {
    expect(KILO_PASS_ENDED_SUBSCRIPTION_STATUSES).toEqual([
      'canceled',
      'unpaid',
      'incomplete_expired',
    ]);
    expect(isKiloPassSubscriptionEndedStatus('canceled')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('unpaid')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('incomplete_expired')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('active')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('past_due')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('paused')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('unknown-status')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('constructor')).toBe(false);
  });

  it('keeps the shared Kilo Pass tier catalog aligned with the canonical enum', () => {
    expect(Object.keys(KILO_PASS_TIER_CONFIG)).toEqual(Object.values(KiloPassTier));
    expect(KILO_PASS_ORDERED_TIERS).toEqual([
      KiloPassTier.Tier19,
      KiloPassTier.Tier49,
      KiloPassTier.Tier199,
    ]);
    expect(KILO_PASS_ORDERED_TIERS).toEqual(
      [...(Object.keys(KILO_PASS_TIER_CONFIG) as KiloPassTier[])].sort(
        (a, b) =>
          KILO_PASS_TIER_CONFIG[a].monthlyPriceUsd - KILO_PASS_TIER_CONFIG[b].monthlyPriceUsd
      )
    );
    expect(KILO_PASS_ORDERED_CADENCES).toEqual([KiloPassCadence.Monthly, KiloPassCadence.Yearly]);
    expect(Object.isFrozen(KILO_PASS_ORDERED_TIERS)).toBe(true);
    expect(Object.isFrozen(KILO_PASS_ORDERED_CADENCES)).toBe(true);
    expect(KILO_PASS_TIER_CONFIG).toMatchObject({
      tier_19: { displayName: 'Starter', monthlyPriceUsd: 19 },
      tier_49: { displayName: 'Pro', monthlyPriceUsd: 49 },
      tier_199: { displayName: 'Expert', monthlyPriceUsd: 199 },
    });
  });

  it('resolves Kilo Pass tier display names from the shared config', () => {
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier19)).toBe('Starter');
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier49)).toBe('Pro');
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier199)).toBe('Expert');
    for (const tier of Object.values(KiloPassTier)) {
      expect(getKiloPassTierDisplayName(tier)).toBe(KILO_PASS_TIER_CONFIG[tier].displayName);
    }
  });

  it('keeps the Kilo Pass tier tuple derived from the canonical enum', () => {
    expect(KILO_PASS_TIERS).toEqual(Object.values(KiloPassTier));
    expect(KiloPassTier).toMatchObject({
      Tier19: 'tier_19',
      Tier49: 'tier_49',
      Tier199: 'tier_199',
    });
    expect(KILO_PASS_TIERS).toEqual(['tier_19', 'tier_49', 'tier_199']);
  });

  it('keeps the cancellable subscription statuses exactly active, paused, and past_due', () => {
    expect(KILO_PASS_CANCELLABLE_SUBSCRIPTION_STATUSES).toEqual(['active', 'paused', 'past_due']);
    for (const status of ['active', 'paused', 'past_due']) {
      expect(canCancelKiloPassSubscription({ status, cancelAtPeriodEnd: false })).toBe(true);
      expect(canCancelKiloPassSubscription({ status, cancelAtPeriodEnd: true })).toBe(false);
    }
    for (const status of ['canceled', 'unpaid', 'incomplete_expired', 'trialing', 'incomplete']) {
      expect(canCancelKiloPassSubscription({ status, cancelAtPeriodEnd: false })).toBe(false);
    }
  });

  it('allows resuming only live subscriptions pending cancellation', () => {
    for (const status of ['active', 'paused', 'past_due', 'trialing', 'incomplete']) {
      expect(canResumeCancelledKiloPassSubscription({ status, cancelAtPeriodEnd: true })).toBe(
        true
      );
      expect(canResumeCancelledKiloPassSubscription({ status, cancelAtPeriodEnd: false })).toBe(
        false
      );
    }
    for (const status of KILO_PASS_ENDED_SUBSCRIPTION_STATUSES) {
      expect(canResumeCancelledKiloPassSubscription({ status, cancelAtPeriodEnd: true })).toBe(
        false
      );
    }
  });

  it('allows resuming a paused subscription regardless of cancellation state', () => {
    expect(canResumePausedKiloPassSubscription({ status: 'paused' })).toBe(true);
    for (const status of ['active', 'past_due', 'canceled', 'trialing', 'incomplete']) {
      expect(canResumePausedKiloPassSubscription({ status })).toBe(false);
    }
  });

  it('exports the presentation reason and CTA action literals downstream schemas use', () => {
    expect(PURCHASE_PRESENTATION_REASONS).toEqual([
      'credits_not_sold_on_ios',
      'kilo_pass_not_sold_in_app',
      'unsupported_combination',
    ]);
    expect(PURCHASE_CTA_ACTIONS).toEqual(['none', 'open_web']);
  });
});
