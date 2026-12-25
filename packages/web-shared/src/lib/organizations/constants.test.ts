import { describe, it, expect } from '@jest/globals';
import type { OrganizationPlan } from './organization-types';
import { SEAT_PRICING, annualDiscountPercent, seatPrice } from './constants';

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
