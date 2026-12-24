import { describe, expect, it } from 'vitest';
import type { StripeSubscriptionStatus } from '@kilocode/db/schema-types';
import {
  KiloPassTier,
  computeKiloPassMonthlyRampBonusPercent,
} from '@kilocode/app-shared/commerce';
import {
  computeProjectedKiloPassMonthlyCadenceBonusPercent,
  isKiloPassSubscriptionEndedStatus,
  type KiloPassEndedSubscriptionStatus,
} from './kilo-pass-bonus-projection';

describe('kilo pass ended status', () => {
  it('classifies the terminal statuses and nothing else', () => {
    expect(isKiloPassSubscriptionEndedStatus('canceled')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('unpaid')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('incomplete_expired')).toBe(true);
    expect(isKiloPassSubscriptionEndedStatus('active')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('past_due')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('paused')).toBe(false);
    expect(isKiloPassSubscriptionEndedStatus('unknown-status')).toBe(false);
  });

  it('keeps a narrow signature so the ended set stays checked', () => {
    const statuses: StripeSubscriptionStatus[] = ['canceled', 'unpaid', 'incomplete_expired'];

    // A type guard narrows the argument to the ended union here. Widening the
    // return to `boolean` leaves the open provider union instead, which is not
    // assignable to `KiloPassEndedSubscriptionStatus`, so this line fails the
    // package typecheck rather than passing silently at runtime.
    const ended = statuses.map(status =>
      isKiloPassSubscriptionEndedStatus(status) ? status : null
    ) satisfies (KiloPassEndedSubscriptionStatus | null)[];

    expect(ended).toEqual(['canceled', 'unpaid', 'incomplete_expired']);

    // The ended union is closed, so a live status cannot be assigned to it.
    // This holds independently of the predicate: it guards the union itself.
    // @ts-expect-error 'active' is not an ended status.
    const notEnded: KiloPassEndedSubscriptionStatus = 'active';
    expect(isKiloPassSubscriptionEndedStatus(notEnded)).toBe(false);
  });
});

describe('kilo pass projected monthly cadence bonus', () => {
  it.each([KiloPassTier.Tier19, KiloPassTier.Tier49, KiloPassTier.Tier199])(
    'ramps linearly from 0.05 and caps at 0.40 for %s',
    tier => {
      const bonus = (currentStreakMonths: number) =>
        computeProjectedKiloPassMonthlyCadenceBonusPercent({
          tier,
          currentStreakMonths,
        });
      for (const [streakMonths, expected] of [
        [1, 0.05],
        [2, 0.1],
        [3, 0.15],
        [8, 0.4],
        [100, 0.4],
      ] as const) {
        expect(bonus(streakMonths)).toBeCloseTo(expected);
        expect(computeKiloPassMonthlyRampBonusPercent(tier, streakMonths)).toBeCloseTo(expected);
      }
    }
  );

  it('clamps streak months below 1 to the base ramp', () => {
    const tier = KiloPassTier.Tier19;
    expect(
      computeProjectedKiloPassMonthlyCadenceBonusPercent({ tier, currentStreakMonths: 0 })
    ).toBeCloseTo(0.05);
    expect(
      computeProjectedKiloPassMonthlyCadenceBonusPercent({ tier, currentStreakMonths: -5 })
    ).toBeCloseTo(0.05);
  });
});
