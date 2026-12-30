import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  formatCodingPlanBillingAmount,
  formatCodingPlanBillingDate,
  formatCodingPlanPrice,
  formatDateLabel,
  formatLocalDateTimeLabel,
  formatKiloclawPrice,
  formatKiloPassPrice,
  formatPaymentSummary,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getKiloPassPriceParts,
  getKiloclawDisplayStatus,
  getKiloclawStatusNote,
  isCodingPlanTerminal,
  isKiloclawPendingSettlement,
  isKiloPassTerminal,
  isSeatsTerminal,
} from './helpers';

describe('terminal subscription helpers', () => {
  it('treats canceled, unpaid, and incomplete_expired as terminal for Kilo Pass', () => {
    for (const status of ['canceled', 'unpaid', 'incomplete_expired']) {
      expect(isKiloPassTerminal(status)).toBe(true);
    }
    for (const status of ['active', 'past_due', 'paused', 'trialing', 'incomplete', 'ended']) {
      expect(isKiloPassTerminal(status)).toBe(false);
    }
  });

  it('treats ended, canceled, and incomplete_expired as terminal for seats', () => {
    for (const status of ['ended', 'canceled', 'incomplete_expired']) {
      expect(isSeatsTerminal(status)).toBe(true);
    }
    for (const status of ['active', 'past_due', 'paused', 'trialing', 'incomplete', 'unpaid']) {
      expect(isSeatsTerminal(status)).toBe(false);
    }
  });
});

describe('Coding Plan subscription helpers', () => {
  const activeSubscription = {
    status: 'active',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: '2026-06-26T08:00:00.000Z',
    creditRenewalAt: '2026-06-26T08:00:00.000Z',
    paymentGraceExpiresAt: null,
    canceledAt: null,
  };

  it('formats prices and billing charges in USD', () => {
    expect(formatCodingPlanPrice(20, 30, 'minimax-token-plan-plus')).toBe('$20 /month');
    expect(formatCodingPlanPrice(50, 30, 'minimax-token-plan-max')).toBe('$50 /month');
    expect(formatCodingPlanPrice(120, 30, 'minimax-token-plan-ultra')).toBe('$120 /month');
    expect(formatCodingPlanPrice(20, 30)).toBe('$20 / 30 days');
    expect(formatCodingPlanPrice(12.5, 14)).toBe('$12.50 / 14 days');
    expect(formatCodingPlanBillingAmount(20_000_000)).toBe('$20');
    expect(formatCodingPlanBillingAmount(-20_000_000)).toBe('$20');
    expect(formatCodingPlanBillingAmount(12_500_000)).toBe('$12.50');
  });

  it('displays scheduled cancellations as access ending at paid-period end', () => {
    expect(getCodingPlanDisplayStatus({ ...activeSubscription, cancelAtPeriodEnd: true })).toBe(
      'pending_cancellation'
    );
    expect(
      getCodingPlanDisplayStatus({
        ...activeSubscription,
        status: 'past_due',
        cancelAtPeriodEnd: true,
      })
    ).toBe('past_due');
    expect(getCodingPlanBillingDate({ ...activeSubscription, cancelAtPeriodEnd: true })).toEqual({
      kind: 'access-ends',
      label: 'Access ends',
      date: activeSubscription.currentPeriodEnd,
    });
  });

  it('displays past-due grace deadlines and canceled terminal state', () => {
    expect(
      getCodingPlanBillingDate({
        ...activeSubscription,
        status: 'past_due',
        paymentGraceExpiresAt: '2026-05-27T08:00:00.000Z',
      })
    ).toEqual({
      kind: 'grace',
      label: 'Grace expires',
      date: '2026-05-27T08:00:00.000Z',
    });
    expect(
      getCodingPlanBillingDate({
        ...activeSubscription,
        status: 'canceled',
        canceledAt: '2026-05-27T08:00:00.000Z',
      })
    ).toEqual({ kind: 'ended', label: 'Ended at', date: '2026-05-27T08:00:00.000Z' });
    expect(isCodingPlanTerminal('canceled')).toBe(true);
    expect(isCodingPlanTerminal('active')).toBe(false);
  });

  it('includes local date and time for payment grace deadlines', () => {
    const deadline = '2026-05-27T08:00:00.000Z';
    expect(formatLocalDateTimeLabel(deadline)).toBe(
      new Date(deadline).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    );
    expect(formatCodingPlanBillingDate({ status: 'past_due', date: deadline })).toBe(
      new Date(deadline).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    );
    expect(formatCodingPlanBillingDate({ status: 'active', date: deadline })).toBe(
      formatDateLabel(deadline)
    );
  });
});

describe('Kilo Pass subscription helpers', () => {
  it('formats monthly and yearly cadence prices with two-decimal USD amounts', () => {
    const monthly = getKiloPassPriceParts(KiloPassTier.Tier19, KiloPassCadence.Monthly);
    const yearly = getKiloPassPriceParts(KiloPassTier.Tier19, KiloPassCadence.Yearly);

    expect(monthly.amount).toMatch(/^\$\d+\.\d{2}$/);
    expect(yearly.amount).toMatch(/^\$\d+\.\d{2}$/);
    expect(Number(yearly.amount.slice(1))).toBeCloseTo(Number(monthly.amount.slice(1)) * 12);
    expect(monthly.cadenceLabel).toBe('/month');
    expect(yearly.cadenceLabel).toBe('/year');
    expect(formatKiloPassPrice(KiloPassTier.Tier49, KiloPassCadence.Monthly)).toMatch(
      /^\$\d+\.\d{2}\/month$/
    );
    expect(formatKiloPassPrice(KiloPassTier.Tier49, KiloPassCadence.Yearly)).toMatch(
      /^\$\d+\.\d{2}\/year$/
    );
  });
});

describe('KiloClaw subscription helpers', () => {
  it('formats KiloClaw prices from subscription row price versions', () => {
    expect(formatKiloclawPrice({ plan: 'standard', priceVersion: '2026-03-19' })).toBe('$9/month');
    expect(formatKiloclawPrice({ plan: 'commit', priceVersion: '2026-03-19' })).toBe(
      '$48/6-month commit'
    );
    expect(formatKiloclawPrice({ plan: 'standard', priceVersion: '2026-05-10' })).toBe('$55/month');
    expect(formatKiloclawPrice({ plan: 'commit', priceVersion: '2026-05-10' })).toBe(
      '$306/6-month commit'
    );
  });

  it('labels Stripe-funded hybrid subscriptions as Stripe', () => {
    expect(
      formatPaymentSummary({
        paymentSource: 'stripe',
        hasStripeFunding: true,
      })
    ).toBe('Stripe');
    expect(
      formatPaymentSummary({
        paymentSource: 'credits',
        hasStripeFunding: true,
      })
    ).toBe('Stripe');
    expect(
      formatPaymentSummary({
        paymentSource: 'credits',
        hasStripeFunding: false,
      })
    ).toBe('Credits');
  });

  it('marks pending settlement rows explicitly for display', () => {
    expect(
      getKiloclawDisplayStatus({
        status: 'active',
        activationState: 'pending_settlement',
      })
    ).toBe('pending_settlement');
    expect(
      getKiloclawStatusNote({
        activationState: 'pending_settlement',
      })
    ).toBe('Payment processing. Hosting activates after invoice settlement.');
    expect(
      isKiloclawPendingSettlement({
        activationState: 'pending_settlement',
      })
    ).toBe(true);
  });

  it('preserves activated rows', () => {
    expect(
      getKiloclawDisplayStatus({
        status: 'active',
        activationState: 'activated',
      })
    ).toBe('active');
    expect(
      getKiloclawStatusNote({
        activationState: 'activated',
      })
    ).toBeNull();
    expect(
      isKiloclawPendingSettlement({
        activationState: 'activated',
      })
    ).toBe(false);
  });

  it('does not mask failed Stripe-backed rows once activation has fallen back to activated', () => {
    expect(
      getKiloclawDisplayStatus({
        status: 'unpaid',
        activationState: 'activated',
      })
    ).toBe('unpaid');
    expect(
      getKiloclawDisplayStatus({
        status: 'canceled',
        activationState: 'activated',
      })
    ).toBe('canceled');
    expect(
      getKiloclawStatusNote({
        activationState: 'activated',
      })
    ).toBeNull();
  });
});
