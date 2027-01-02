import { describe, it, expect } from '@jest/globals';
import type { OrganizationPlan } from './organization-types';
import {
  MAX_DAILY_LIMIT_USD,
  MAX_MONTHLY_LIMIT_USD,
  MAX_ORGANIZATION_SEATS,
  MAX_ORGANIZATION_SEATS_MESSAGE,
  MIN_ORGANIZATION_SEATS,
  SEAT_PRICING,
  SubscriptionsSeatQuantitySchema,
  annualDiscountPercent,
  clampOrganizationSeatCount,
  seatPrice,
} from './constants';

describe('annualDiscountPercent', () => {
  it.each<OrganizationPlan>(['teams', 'enterprise'])(
    'derives the rounded annual savings percentage from SEAT_PRICING for %s',
    plan => {
      const monthly = seatPrice(plan, 'monthly');
      const annual = seatPrice(plan, 'annual');
      expect(annualDiscountPercent(plan)).toBe(Math.round(((monthly - annual) / monthly) * 100));
    }
  );

  it('renders Save 17% for the current teams and enterprise pricing', () => {
    expect(SEAT_PRICING.teams).toEqual({ monthly: 18, annual: 15 });
    expect(SEAT_PRICING.enterprise).toEqual({ monthly: 72, annual: 60 });
    expect(annualDiscountPercent('teams')).toBe(17);
    expect(annualDiscountPercent('enterprise')).toBe(17);
  });
});

describe('organization usage-limit bounds', () => {
  it('exposes the shared daily and monthly USD caps', () => {
    expect(MAX_DAILY_LIMIT_USD).toBe(2000);
    expect(MAX_MONTHLY_LIMIT_USD).toBe(100_000);
  });
});

describe('organization seat-count bounds', () => {
  it('exposes the shared minimum and maximum bounds', () => {
    expect(MIN_ORGANIZATION_SEATS).toBe(1);
    expect(MAX_ORGANIZATION_SEATS).toBe(100);
    expect(MAX_ORGANIZATION_SEATS_MESSAGE).toBe(
      'If you want to create more than 100 seats please contact our enterprise support team.'
    );
  });

  it('clamps seat counts to the shared bounds', () => {
    expect(clampOrganizationSeatCount(0)).toBe(MIN_ORGANIZATION_SEATS);
    expect(clampOrganizationSeatCount(MIN_ORGANIZATION_SEATS)).toBe(MIN_ORGANIZATION_SEATS);
    expect(clampOrganizationSeatCount(42)).toBe(42);
    expect(clampOrganizationSeatCount(MAX_ORGANIZATION_SEATS)).toBe(MAX_ORGANIZATION_SEATS);
    expect(clampOrganizationSeatCount(101)).toBe(MAX_ORGANIZATION_SEATS);
  });

  it('validates subscription seat quantities against the shared bounds', () => {
    expect(SubscriptionsSeatQuantitySchema.safeParse(MIN_ORGANIZATION_SEATS).success).toBe(true);
    expect(SubscriptionsSeatQuantitySchema.safeParse(MAX_ORGANIZATION_SEATS).success).toBe(true);
    expect(SubscriptionsSeatQuantitySchema.safeParse(0).success).toBe(false);
    expect(SubscriptionsSeatQuantitySchema.safeParse(MAX_ORGANIZATION_SEATS + 1).success).toBe(
      false
    );
    expect(SubscriptionsSeatQuantitySchema.safeParse(1.5).success).toBe(false);
  });
});
