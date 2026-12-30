/* eslint-disable max-lines -- covers hub row states, agreed terms, condition notices, and billing readouts together. */
import { describe, expect, it } from 'vitest';

import {
  getOrgKiloPassBillingReadout,
  getOrgKiloPassRowState,
  type OrgKiloPassBillingReadout,
  type OrgKiloPassConditionNotice,
  type OrgKiloPassSummary,
  type OrgKiloPassSummaryTerms,
} from '@/components/organization/org-kilo-pass-row-state';
import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

function terms(overrides?: Partial<OrgKiloPassSummaryTerms>): OrgKiloPassSummaryTerms {
  return {
    tier: 'tier_49',
    tierName: 'Pro',
    pricePerPassUsd: 49,
    baseCreditsPerPassUsd: 49,
    bonusCreditsPerPassUsd: 0,
    unlockSpendPerPassUsd: 100,
    bonusMode: 'after_base',
    ...overrides,
  };
}

function agreement(overrides?: Partial<NonNullable<OrgKiloPassSummary['agreement']>>) {
  return {
    tier: 'tier_49' as const,
    cadence: 'monthly' as const,
    paidSeatCount: 8,
    planVersion: 1,
    paidThrough: null,
    terms: terms(),
    ...overrides,
  };
}

function summary(overrides?: Partial<OrgKiloPassSummary>): OrgKiloPassSummary {
  return {
    state: 'active',
    commercialState: 'active',
    processingCondition: 'ready',
    agreement: agreement(),
    ...overrides,
  };
}

describe('getOrgKiloPassRowState', () => {
  it('summarizes an active agreement with tier label and plural seat grammar', () => {
    const row = getOrgKiloPassRowState({ data: summary(), isError: false });
    expect(row).toEqual({
      subtitle: '$49 · 8 paid seats',
      attention: false,
      tone: 'default',
      action: 'none',
      actionLabel: null,
      accessibilityHint: null,
      loading: false,
    });
  });

  it('uses singular seat grammar and the stored per-pass price for every tier', () => {
    expect(
      getOrgKiloPassRowState({
        data: summary({
          agreement: agreement({
            tier: 'tier_19',
            paidSeatCount: 1,
            terms: terms({ tier: 'tier_19', tierName: 'Starter', pricePerPassUsd: 19 }),
          }),
        }),
        isError: false,
      }).subtitle
    ).toBe('$19 · 1 paid seat');
    expect(
      getOrgKiloPassRowState({
        data: summary({
          agreement: agreement({
            tier: 'tier_199',
            paidSeatCount: 2,
            terms: terms({ tier: 'tier_199', tierName: 'Expert', pricePerPassUsd: 199 }),
          }),
        }),
        isError: false,
      }).subtitle
    ).toBe('$199 · 2 paid seats');
    expect(
      getOrgKiloPassRowState({
        data: summary({
          // A negotiated price on the tier key must not fall back to the catalog.
          agreement: agreement({
            terms: terms({ pricePerPassUsd: 39.5 }),
          }),
        }),
        isError: false,
      }).subtitle
    ).toBe('$39.50 · 8 paid seats');
  });

  it('states that no pass exists without offering a setup page', () => {
    const row = getOrgKiloPassRowState({
      data: summary({
        state: 'unavailable',
        commercialState: null,
        processingCondition: null,
        agreement: null,
      }),
      isError: false,
    });
    expect(row.subtitle).toBe('Not subscribed');
    expect(row.action).toBe('none');
    expect(row.accessibilityHint).toBeNull();
    expect(row.attention).toBe(false);
    // The billing row paints an absent pass in the same muted ink as the
    // screen's other inert values ("No subscription", "Disabled").
    expect(row.tone).toBe('muted');
    expect(row.loading).toBe(false);
  });

  it('keeps every state backed by an agreement inert, with no web destination', () => {
    const destinations = [
      summary({ state: 'active', commercialState: 'active' }),
      summary({ state: 'cancel_at_period_end', commercialState: 'cancel_at_period_end' }),
      summary({ state: 'pending_payment', commercialState: 'pending_payment' }),
      summary({ state: 'activating', commercialState: null }),
      summary({ state: 'ended', commercialState: 'ended', processingCondition: null }),
      summary({ state: 'blocked', commercialState: 'active', processingCondition: 'blocked' }),
    ];
    for (const data of destinations) {
      const row = getOrgKiloPassRowState({ data, isError: false });
      expect(row.action).toBe('none');
      expect(row.accessibilityHint).toBeNull();
    }
  });

  it('distinguishes pending payment and activating from active', () => {
    expect(
      getOrgKiloPassRowState({
        data: summary({
          state: 'pending_payment',
          commercialState: 'pending_payment',
        }),
        isError: false,
      }).subtitle
    ).toBe('Payment pending');
    expect(
      getOrgKiloPassRowState({
        data: summary({ state: 'activating', commercialState: null }),
        isError: false,
      }).subtitle
    ).toBe('Activating');
  });

  it('surfaces requires_action as needing payment attention', () => {
    expect(
      getOrgKiloPassRowState({
        data: summary({ state: 'requires_action', commercialState: null }),
        isError: false,
      })
    ).toMatchObject({
      subtitle: 'Payment requires attention',
      attention: true,
      tone: 'warn',
    });
  });

  it('distinguishes cancel-at-period-end, with the paid-through date when present', () => {
    expect(
      getOrgKiloPassRowState({
        data: summary({ state: 'cancel_at_period_end', commercialState: 'cancel_at_period_end' }),
        isError: false,
      }).subtitle
    ).toBe('Canceling · $49 · 8 paid seats');

    const paidThrough = '2027-03-01T00:00:00+00:00';
    expect(
      getOrgKiloPassRowState({
        data: summary({
          state: 'cancel_at_period_end',
          commercialState: 'cancel_at_period_end',
          agreement: agreement({ paidThrough }),
        }),
        isError: false,
      }).subtitle
    ).toBe(`Ends ${formatDate(parseTimestamp(paidThrough), i18n.language)} · $49 · 8 paid seats`);
  });

  it('surfaces blocked / failed / manual conditions ahead of the commercial state', () => {
    const cases = [
      { processingCondition: 'blocked', subtitle: 'Processing blocked' },
      { processingCondition: 'overallocated', subtitle: 'Pass assignments exceed paid seats' },
      {
        processingCondition: 'failed',
        subtitle: 'Credit processing delayed · retrying automatically',
      },
      { processingCondition: 'manual', subtitle: 'Processing needs review' },
      { processingCondition: 'suspended_for_review', subtitle: 'Payment requires attention' },
    ] as const;
    for (const { processingCondition, subtitle } of cases) {
      const row = getOrgKiloPassRowState({
        // Commercial state stays active on purpose: the condition must win.
        data: summary({ processingCondition }),
        isError: false,
      });
      expect(row.subtitle).toBe(subtitle);
      expect(row.attention).toBe(true);
      expect(row.tone).toBe('warn');
      expect(row.action).toBe('none');
    }
  });

  it('treats an ended agreement as ended and inert', () => {
    const row = getOrgKiloPassRowState({
      data: summary({
        state: 'ended',
        commercialState: 'ended',
        processingCondition: null,
      }),
      isError: false,
    });
    expect(row.subtitle).toBe('Ended');
    expect(row.action).toBe('none');
  });

  it('renders an inert busy row without a web action while the query is pending', () => {
    const row = getOrgKiloPassRowState({ data: undefined, isError: false });
    expect(row.action).toBe('none');
    expect(row.actionLabel).toBeNull();
    expect(row.accessibilityHint).toBeNull();
    expect(row.loading).toBe(true);
  });

  it('selects the retry action, not a web action, on query failure without data', () => {
    const row = getOrgKiloPassRowState({ data: undefined, isError: true });
    expect(row).toEqual({
      subtitle: 'Could not load status',
      attention: true,
      tone: 'warn',
      action: 'retry',
      actionLabel: 'Retry',
      accessibilityHint: 'Retries loading Kilo Pass status.',
      loading: false,
    });
  });

  it('keeps showing stale summary data when a background refetch fails', () => {
    const row = getOrgKiloPassRowState({ data: summary(), isError: true });
    expect(row.action).toBe('none');
    expect(row.subtitle).toBe('$49 · 8 paid seats');
  });
});

describe('getOrgKiloPassBillingReadout', () => {
  it('reports loading and error only when no summary data is present', () => {
    expect(getOrgKiloPassBillingReadout({ data: undefined, isError: false })).toEqual({
      kind: 'loading',
    });
    expect(getOrgKiloPassBillingReadout({ data: undefined, isError: true })).toEqual({
      kind: 'error',
    });
    // Stale data wins over a background refetch error.
    const stale = getOrgKiloPassBillingReadout({ data: summary(), isError: true });
    expect(stale.kind).toBe('agreement');
  });

  it('reports none when the summary has no agreement', () => {
    expect(
      getOrgKiloPassBillingReadout({
        data: summary({
          state: 'unavailable',
          commercialState: null,
          processingCondition: null,
          agreement: null,
        }),
        isError: false,
      })
    ).toEqual({ kind: 'none' });
  });

  it('uses the stored negotiated terms, plan name, cadence and covered-through date', () => {
    const paidThrough = '2027-03-01T00:00:00+00:00';
    const readout = getOrgKiloPassBillingReadout({
      data: summary({
        agreement: agreement({
          paidSeatCount: 4,
          terms: terms({
            pricePerPassUsd: 39.5,
            baseCreditsPerPassUsd: 45,
            bonusCreditsPerPassUsd: 7.5,
          }),
          paidThrough,
        }),
      }),
      isError: false,
    });
    expect(readout).toEqual({
      kind: 'agreement',
      statusLabel: 'Active',
      statusTone: 'default',
      planLabel: 'Pro · 4 paid seats',
      priceLabel: '$158 per month',
      cadenceLabel: 'Monthly',
      creditsLabel: '$45 + $7.50 bonus',
      dateLabel: 'Covered through',
      dateValue: formatDate(parseTimestamp(paidThrough), i18n.language),
    });
  });

  it('renders yearly cadence as a monthly equivalent billed annually', () => {
    const readout = getOrgKiloPassBillingReadout({
      data: summary({
        agreement: agreement({
          paidSeatCount: 3,
          cadence: 'yearly',
          terms: terms({ pricePerPassUsd: 40 }),
        }),
      }),
      isError: false,
    });
    expect(readout).toMatchObject({
      kind: 'agreement',
      planLabel: 'Pro · 3 paid seats',
      priceLabel: '$120 monthly equivalent',
      cadenceLabel: 'Yearly · billed annually',
      creditsLabel: '$49 monthly',
    });
  });

  it('labels canceling and ended agreements Ends and keeps ended without a date empty', () => {
    const paidThrough = '2027-03-01T00:00:00+00:00';
    const canceling = getOrgKiloPassBillingReadout({
      data: summary({
        state: 'cancel_at_period_end',
        commercialState: 'cancel_at_period_end',
        agreement: agreement({ paidThrough }),
      }),
      isError: false,
    });
    expect(canceling).toMatchObject({
      kind: 'agreement',
      statusLabel: 'Canceling',
      dateLabel: 'Ends',
      dateValue: formatDate(parseTimestamp(paidThrough), i18n.language),
    });

    const ended = getOrgKiloPassBillingReadout({
      data: summary({
        state: 'ended',
        commercialState: 'ended',
        processingCondition: null,
        agreement: agreement({ paidThrough: null }),
      }),
      isError: false,
    });
    expect(ended).toMatchObject({
      kind: 'agreement',
      statusLabel: 'Ended',
      statusTone: 'muted',
      dateLabel: 'Ends',
      dateValue: null,
    });
  });

  it('waits for payment when a live agreement has no paid-through date', () => {
    expect(
      getOrgKiloPassBillingReadout({
        data: summary({ agreement: agreement({ paidThrough: null }) }),
        isError: false,
      })
    ).toMatchObject({
      kind: 'agreement',
      dateLabel: 'Covered through',
      dateValue: 'Waiting for payment',
    });
  });

  it('preserves the full agreement readout alongside a condition notice and marks status warn', () => {
    const readout: OrgKiloPassBillingReadout = getOrgKiloPassBillingReadout({
      data: summary({ processingCondition: 'blocked' }),
      isError: false,
    });
    const condition: OrgKiloPassConditionNotice = {
      kind: 'blocked',
      title: 'Pass processing is blocked',
      description: 'Review the next pass assignments before the next credit period can begin.',
    };
    expect(readout).toMatchObject({
      kind: 'agreement',
      statusLabel: 'Active',
      statusTone: 'warn',
      condition,
      planLabel: 'Pro · 8 paid seats',
      priceLabel: '$392 per month',
      cadenceLabel: 'Monthly',
      creditsLabel: '$49 monthly',
      dateLabel: 'Covered through',
      dateValue: 'Waiting for payment',
    });
  });

  it('maps every processing condition to the shared notice copy', () => {
    const cases = [
      {
        condition: 'manual',
        kind: 'manual',
        title: 'Pass processing needs attention',
        description: 'Kilo is reviewing the next credit period. Current credits are unaffected.',
      },
      {
        condition: 'overallocated',
        kind: 'overallocated',
        title: 'Pass assignments exceed available passes',
        description: 'Update the next pass assignments before the next credit period can begin.',
      },
      {
        condition: 'blocked',
        kind: 'blocked',
        title: 'Pass processing is blocked',
        description: 'Review the next pass assignments before the next credit period can begin.',
      },
      {
        condition: 'failed',
        kind: 'failed',
        title: 'Credit processing is delayed',
        description: 'Kilo is retrying automatically. No action is needed right now.',
      },
      {
        condition: 'suspended_for_review',
        kind: 'payment_review',
        title: 'Payment needs attention',
        description: 'Complete the payment step to activate Kilo Pass for Organizations.',
      },
    ] as const;
    for (const { condition, ...expected } of cases) {
      const readout = getOrgKiloPassBillingReadout({
        data: summary({ processingCondition: condition }),
        isError: false,
      });
      expect(readout.kind).toBe('agreement');
      if (readout.kind === 'agreement') {
        expect(readout.condition).toEqual(expected);
      }
    }
  });
});
