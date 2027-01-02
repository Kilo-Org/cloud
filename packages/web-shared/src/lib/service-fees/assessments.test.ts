import { describe, expect, test } from '@jest/globals';

import {
  ServiceFeeAssessmentConflictError,
  ServiceFeeAssessmentWriteConflictError,
  canTransitionServiceFeeOutcome,
  linkServiceFeeAssessmentStripeIds,
  markServiceFeeAssessmentCharged,
  markServiceFeeAssessmentMissed,
  observeServiceFeeAssessmentDispute,
  observeServiceFeeAssessmentRefunds,
  prepareServiceFeeAssessmentDecision,
  sanitizeServiceFeeAssessmentMetadata,
  settleLoadedServiceFeeAssessment,
  settleServiceFeeAssessment,
  summarizeServiceFeePreSettlementRefunds,
  upsertServiceFeeAssessment,
  type ServiceFeeAssessmentRecord,
  type ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import { SERVICE_FEE_ACTIVATION_UNIX_SECONDS } from '@kilocode/web-shared/lib/service-fees/constants';
import type { PrepareAssessmentInput } from '@kilocode/web-shared/lib/service-fees/types';

function createMemoryAssessmentStore(): ServiceFeeAssessmentStore {
  const rows = new Map<string, ServiceFeeAssessmentRecord>();

  const store: ServiceFeeAssessmentStore = {
    async transact(fn) {
      return fn(store);
    },
    async findByAssessmentKey(assessmentKey) {
      return rows.get(assessmentKey) ?? null;
    },
    async insert(record) {
      if (rows.has(record.assessmentKey)) {
        throw new Error(`duplicate assessment_key ${record.assessmentKey}`);
      }
      const copy = { ...record, metadata: { ...record.metadata } };
      rows.set(record.assessmentKey, copy);
      return { ...copy };
    },
    async update(assessmentKey, patch, options) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      if (
        options?.expectedMetadata !== undefined &&
        JSON.stringify(sanitizeServiceFeeAssessmentMetadata(existing.metadata)) !==
          JSON.stringify(sanitizeServiceFeeAssessmentMetadata(options.expectedMetadata))
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedRefunds !== undefined &&
        (existing.refundedProductMinor !== options.expectedRefunds.refundedProductMinor ||
          existing.refundedFeeMinor !== options.expectedRefunds.refundedFeeMinor ||
          existing.refundedGrossMinor !== options.expectedRefunds.refundedGrossMinor)
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedSettledAt !== undefined &&
        existing.settledAt !== options.expectedSettledAt
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      const next = {
        ...existing,
        ...patch,
        metadata:
          patch.metadata !== undefined
            ? sanitizeServiceFeeAssessmentMetadata(patch.metadata)
            : { ...existing.metadata },
      };
      rows.set(assessmentKey, next);
      return { ...next };
    },
  };

  return store;
}

const ACTIVATION = new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000);
const BEFORE_ACTIVATION = new Date((SERVICE_FEE_ACTIVATION_UNIX_SECONDS - 1) * 1000);

function personalInput(overrides: Partial<PrepareAssessmentInput> = {}): PrepareAssessmentInput {
  return {
    assessmentKey: 'checkout:11111111-1111-4111-8111-111111111111',
    flow: 'personal_top_up',
    currency: 'usd',
    eligibilityCreatedAt: ACTIVATION,
    eligibleSubtotalMinor: 10_000,
    kiloUserId: 'user_1',
    ...overrides,
  };
}

function organizationInput(
  overrides: Partial<PrepareAssessmentInput> = {}
): PrepareAssessmentInput {
  return {
    assessmentKey: 'invoice:in_test_1',
    flow: 'organization_top_up',
    currency: 'usd',
    eligibilityCreatedAt: ACTIVATION,
    eligibleSubtotalMinor: 10_000,
    organizationId: 'org_1',
    kiloUserId: 'user_1',
    ...overrides,
  };
}

async function persistPending(
  store: ServiceFeeAssessmentStore,
  input: PrepareAssessmentInput = personalInput()
) {
  const decision = await prepareServiceFeeAssessmentDecision(input);
  return upsertServiceFeeAssessment({ store, decision });
}

describe('prepareServiceFeeAssessmentDecision', () => {
  test('validates owner and subtotal, then applies cutoff, exemption, and fee outcomes', async () => {
    await expect(
      prepareServiceFeeAssessmentDecision(personalInput({ kiloUserId: undefined }))
    ).rejects.toThrow(/requires kiloUserId/);
    await expect(
      prepareServiceFeeAssessmentDecision(personalInput({ eligibleSubtotalMinor: 1.5 }))
    ).rejects.toThrow(/safe integer/);

    const unsupported = await prepareServiceFeeAssessmentDecision(
      personalInput({ currency: 'EUR', eligibleSubtotalMinor: 10_000 })
    );
    expect(unsupported).toMatchObject({
      outcome: 'unsupported_currency',
      eligibleSubtotalMinor: 0,
      expectedFeeMinor: 0,
      chargedFeeMinor: 0,
    });

    const preActivation = await prepareServiceFeeAssessmentDecision(
      personalInput({ eligibilityCreatedAt: BEFORE_ACTIVATION })
    );
    expect(preActivation).toMatchObject({
      outcome: 'pre_activation',
      expectedFeeMinor: 500,
    });

    const exempt = await prepareServiceFeeAssessmentDecision(organizationInput(), {
      findEffectiveExemption: async () => ({ id: 'hist_1', isExempt: true }),
    });
    expect(exempt).toMatchObject({
      outcome: 'exempt',
      expectedFeeMinor: 500,
      exemptionId: 'hist_1',
    });

    const revoked = await prepareServiceFeeAssessmentDecision(organizationInput(), {
      findEffectiveExemption: async () => ({ id: 'hist_2', isExempt: false }),
    });
    expect(revoked).toMatchObject({ outcome: 'pending', exemptionId: null });

    const zeroRounded = await prepareServiceFeeAssessmentDecision(
      personalInput({ eligibleSubtotalMinor: 1 })
    );
    expect(zeroRounded).toMatchObject({
      outcome: 'zero_rounded',
      expectedFeeMinor: 0,
    });

    const pending = await prepareServiceFeeAssessmentDecision(personalInput());
    expect(pending).toMatchObject({
      outcome: 'pending',
      expectedFeeMinor: 500,
      chargedFeeMinor: 0,
    });
  });
});

describe('upsertServiceFeeAssessment', () => {
  test('is idempotent on assessment_key and enriches absent Stripe IDs', async () => {
    const store = createMemoryAssessmentStore();
    const decision = await prepareServiceFeeAssessmentDecision(personalInput());
    const first = await upsertServiceFeeAssessment({
      store,
      decision,
      stripeIds: { stripeCustomerId: 'cus_1' },
    });
    const second = await upsertServiceFeeAssessment({
      store,
      decision,
      stripeIds: {
        stripeCustomerId: 'cus_1',
        stripeCheckoutSessionId: 'cs_1',
        stripePaymentIntentId: 'pi_1',
      },
    });

    expect(second.assessmentKey).toBe(first.assessmentKey);
    expect(second.stripeCustomerId).toBe('cus_1');
    expect(second.stripeCheckoutSessionId).toBe('cs_1');
    expect(second.stripePaymentIntentId).toBe('pi_1');
    expect(second.outcome).toBe('pending');
  });

  test('rejects conflicting owner, flow, currency, subtotal, expected fee, and Stripe IDs', async () => {
    const store = createMemoryAssessmentStore();
    const decision = await prepareServiceFeeAssessmentDecision(personalInput());
    await upsertServiceFeeAssessment({
      store,
      decision,
      stripeIds: { stripeInvoiceId: 'in_1' },
    });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision: await prepareServiceFeeAssessmentDecision(
          personalInput({ kiloUserId: 'user_other' })
        ),
      })
    ).rejects.toMatchObject({ reason: 'owner', field: 'kiloUserId' });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision: {
          ...decision,
          flow: 'personal_kilo_pass',
        },
      })
    ).rejects.toMatchObject({ reason: 'flow' });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision: { ...decision, currency: 'eur' },
      })
    ).rejects.toMatchObject({ reason: 'currency' });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision: {
          ...decision,
          eligibleSubtotalMinor: 20_000,
          expectedFeeMinor: 1_000,
        },
      })
    ).rejects.toMatchObject({ reason: 'eligible_subtotal' });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision: { ...decision, expectedFeeMinor: 499 },
      })
    ).rejects.toMatchObject({ reason: 'expected_fee' });

    await expect(
      upsertServiceFeeAssessment({
        store,
        decision,
        stripeIds: { stripeInvoiceId: 'in_other' },
      })
    ).rejects.toMatchObject({ reason: 'stripe_id', field: 'stripeInvoiceId' });
  });

  test('drops raw provider payload and PII from metadata', () => {
    expect(
      sanitizeServiceFeeAssessmentMetadata({
        service_fee_rate_deviation: true,
        email: 'person@example.com',
        payload: { raw: true },
        refund_allocation_unresolved: true,
      })
    ).toEqual({
      service_fee_rate_deviation: true,
      refund_allocation_unresolved: true,
    });
  });

  test('counts out-of-band credit-note fees separately from unallocated charge refunds', () => {
    const summary = summarizeServiceFeePreSettlementRefunds({
      refundedGrossMinor: 0,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      metadata: {
        pre_settlement_charge_refunded_gross_minor: 2_000,
        pre_settlement_credit_note_refunds: {
          cn_fee_only: { grossMinor: 250, productMinor: 0, feeMinor: 250, complete: true },
        },
      },
    });

    expect(summary).toMatchObject({
      effectiveGrossMinor: 2_250,
      knownProductMinor: 0,
      knownFeeMinor: 250,
      unresolvedGrossMinor: 2_000,
    });
  });

  test('does not double-count a credit note refunded through the charge', () => {
    const summary = summarizeServiceFeePreSettlementRefunds({
      refundedGrossMinor: 0,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      metadata: {
        pre_settlement_charge_refunded_gross_minor: 250,
        pre_settlement_credit_note_refunds: {
          cn_fee_only: {
            grossMinor: 250,
            productMinor: 0,
            feeMinor: 250,
            complete: true,
            chargeRefundedMinor: 250,
          },
        },
      },
    });

    expect(summary).toMatchObject({
      effectiveGrossMinor: 250,
      knownProductMinor: 0,
      knownFeeMinor: 250,
      unresolvedGrossMinor: 0,
    });
  });

  test('rejects reserved keys in pre-settlement credit-note metadata', () => {
    const raw = JSON.parse(
      '{"pre_settlement_credit_note_refunds":{' +
        '"__proto__":{"grossMinor":1,"productMinor":1,"feeMinor":0,"complete":true},' +
        '"constructor":{"grossMinor":1,"productMinor":1,"feeMinor":0,"complete":true},' +
        '"prototype":{"grossMinor":1,"productMinor":1,"feeMinor":0,"complete":true},' +
        '"cn_ok":{"grossMinor":2,"productMinor":2,"feeMinor":0,"complete":true}}}'
    );
    const sanitized = sanitizeServiceFeeAssessmentMetadata(raw);

    expect(Object.keys(sanitized.pre_settlement_credit_note_refunds ?? {})).toEqual(['cn_ok']);
    expect(sanitized.pre_settlement_credit_note_refunds).toEqual({
      cn_ok: { grossMinor: 2, productMinor: 2, feeMinor: 0, complete: true },
    });
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'grossMinor')).toBe(false);
  });
});

describe('service fee assessment transitions', () => {
  test('pending may become charged, missed, or a terminal omitted outcome, and those never recollect', async () => {
    expect(canTransitionServiceFeeOutcome('pending', 'charged')).toBe(true);
    expect(canTransitionServiceFeeOutcome('pending', 'missed')).toBe(true);
    expect(canTransitionServiceFeeOutcome('pending', 'exempt')).toBe(true);
    expect(canTransitionServiceFeeOutcome('missed', 'charged')).toBe(false);
    expect(canTransitionServiceFeeOutcome('exempt', 'charged')).toBe(false);
    expect(canTransitionServiceFeeOutcome('pre_activation', 'charged')).toBe(false);

    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);
    const charged = await markServiceFeeAssessmentCharged({
      store,
      assessmentKey: pending.assessmentKey,
      chargedFeeMinor: 0,
      stripeIds: { stripeCheckoutSessionId: 'cs_1' },
    });
    expect(charged.outcome).toBe('charged');
    expect(charged.chargedFeeMinor).toBe(0);

    await expect(
      markServiceFeeAssessmentMissed({
        store,
        assessmentKey: pending.assessmentKey,
        failureCode: 'fee_application_failed',
      })
    ).rejects.toBeInstanceOf(ServiceFeeAssessmentConflictError);

    const missedStore = createMemoryAssessmentStore();
    const missedPending = await persistPending(
      missedStore,
      personalInput({ assessmentKey: 'checkout:missed' })
    );
    const missed = await markServiceFeeAssessmentMissed({
      store: missedStore,
      assessmentKey: missedPending.assessmentKey,
      failureCode: 'fee_application_failed',
    });
    expect(missed).toMatchObject({
      outcome: 'missed',
      chargedFeeMinor: 0,
      failureCode: 'fee_application_failed',
    });
    await expect(
      markServiceFeeAssessmentCharged({
        store: missedStore,
        assessmentKey: missed.assessmentKey,
        chargedFeeMinor: 500,
      })
    ).rejects.toMatchObject({ reason: 'illegal_transition' });

    await expect(
      markServiceFeeAssessmentMissed({
        store: missedStore,
        assessmentKey: missed.assessmentKey,
        failureCode: '  ',
      })
    ).rejects.toMatchObject({ reason: 'invalid_failure_code' });
  });

  test('links Stripe IDs only when absent or identical', async () => {
    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);
    const linked = await linkServiceFeeAssessmentStripeIds({
      store,
      assessmentKey: pending.assessmentKey,
      stripeIds: {
        stripeChargeId: 'ch_1',
        stripePaymentIntentId: 'pi_1',
        stripeInvoiceFeeItemId: 'ii_fee',
      },
    });
    const again = await linkServiceFeeAssessmentStripeIds({
      store,
      assessmentKey: pending.assessmentKey,
      stripeIds: {
        stripeChargeId: 'ch_1',
        stripeInvoiceId: 'in_1',
        stripeInvoiceFeeLineItemId: 'il_fee',
      },
    });

    expect(again.stripeChargeId).toBe('ch_1');
    expect(again.stripePaymentIntentId).toBe('pi_1');
    expect(again.stripeInvoiceId).toBe('in_1');
    expect(again.stripeInvoiceFeeItemId).toBe('ii_fee');
    expect(again.stripeInvoiceFeeLineItemId).toBe('il_fee');
    expect(linked.assessmentKey).toBe(again.assessmentKey);

    await expect(
      linkServiceFeeAssessmentStripeIds({
        store,
        assessmentKey: pending.assessmentKey,
        stripeIds: { stripeChargeId: 'ch_other' },
      })
    ).rejects.toMatchObject({ reason: 'stripe_id' });

    await expect(
      linkServiceFeeAssessmentStripeIds({
        store,
        assessmentKey: pending.assessmentKey,
        stripeIds: { stripeInvoiceFeeItemId: 'ii_other' },
      })
    ).rejects.toMatchObject({ reason: 'stripe_id', field: 'stripeInvoiceFeeItemId' });
  });
});

describe('settleServiceFeeAssessment', () => {
  test('rejects pending and records observed product, fee, and gross idempotently', async () => {
    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);

    await expect(
      settleServiceFeeAssessment({
        store,
        assessmentKey: pending.assessmentKey,
        settledAt: '2026-09-01T01:00:00.000Z',
        settledProductMinor: 10_000,
        grossPaidMinor: 10_500,
        chargedFeeMinor: 500,
      })
    ).rejects.toMatchObject({ reason: 'pending_settlement' });

    await markServiceFeeAssessmentCharged({
      store,
      assessmentKey: pending.assessmentKey,
      chargedFeeMinor: 0,
    });

    const settled = await settleServiceFeeAssessment({
      store,
      assessmentKey: pending.assessmentKey,
      settledAt: '2026-09-01T01:00:00.000Z',
      settledProductMinor: 8_000,
      grossPaidMinor: 8_400,
      chargedFeeMinor: 400,
      stripeIds: { stripeChargeId: 'ch_1' },
    });
    expect(settled).toMatchObject({
      outcome: 'charged',
      settledProductMinor: 8_000,
      chargedFeeMinor: 400,
      grossPaidMinor: 8_400,
      stripeChargeId: 'ch_1',
      settledAt: '2026-09-01T01:00:00.000Z',
    });

    const replay = await settleServiceFeeAssessment({
      store,
      assessmentKey: pending.assessmentKey,
      settledAt: '2026-09-01T02:00:00.000Z',
      settledProductMinor: 8_000,
      grossPaidMinor: 8_400,
      chargedFeeMinor: 400,
      stripeIds: { stripeChargeId: 'ch_1', stripeInvoiceId: 'in_1' },
    });
    expect(replay.settledAt).toBe('2026-09-01T01:00:00.000Z');
    expect(replay.stripeInvoiceId).toBe('in_1');

    await expect(
      settleServiceFeeAssessment({
        store,
        assessmentKey: pending.assessmentKey,
        settledAt: '2026-09-01T01:00:00.000Z',
        settledProductMinor: 9_000,
        grossPaidMinor: 8_400,
        chargedFeeMinor: 400,
      })
    ).rejects.toMatchObject({ field: 'settledProductMinor' });
  });

  test('settles a loaded pending assessment atomically and skips unchanged replays', async () => {
    const base = createMemoryAssessmentStore();
    let updates = 0;
    const store: ServiceFeeAssessmentStore = {
      async transact(fn) {
        return fn(store);
      },
      findByAssessmentKey: key => base.findByAssessmentKey(key),
      insert: record => base.insert(record),
      update: (key, patch) => {
        updates++;
        return base.update(key, patch);
      },
    };
    const pending = await persistPending(store);

    const settled = await store.transact(async tx => {
      const assessment = await tx.findByAssessmentKey(pending.assessmentKey);
      if (!assessment) throw new Error('missing assessment');
      return settleLoadedServiceFeeAssessment({
        store: tx,
        assessment,
        settledAt: ACTIVATION,
        settledProductMinor: 10_000,
        grossPaidMinor: 10_500,
        chargedFeeMinor: 500,
        pendingTransition: { outcome: 'charged', chargedFeeMinor: 500 },
        stripeIds: { stripeChargeId: 'ch_loaded' },
        now: ACTIVATION,
      });
    });

    expect(settled).toMatchObject({
      outcome: 'charged',
      chargedFeeMinor: 500,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      settledAt: ACTIVATION.toISOString(),
      stripeChargeId: 'ch_loaded',
    });
    expect(updates).toBe(1);

    updates = 0;
    const replay = await store.transact(async tx => {
      const assessment = await tx.findByAssessmentKey(pending.assessmentKey);
      if (!assessment) throw new Error('missing assessment');
      return settleLoadedServiceFeeAssessment({
        store: tx,
        assessment,
        settledAt: ACTIVATION,
        settledProductMinor: 10_000,
        grossPaidMinor: 10_500,
        chargedFeeMinor: 500,
        stripeIds: { stripeChargeId: 'ch_loaded' },
        now: ACTIVATION,
      });
    });

    expect(replay.settledAt).toBe(ACTIVATION.toISOString());
    expect(updates).toBe(0);
  });

  test('loaded pending assessment rejects missing transitions and zero-fee settlement of nonzero product', async () => {
    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);
    const assessment = await store.findByAssessmentKey(pending.assessmentKey);
    if (!assessment) throw new Error('missing assessment');

    await expect(
      settleLoadedServiceFeeAssessment({
        store,
        assessment,
        settledAt: ACTIVATION,
        settledProductMinor: 10_000,
        grossPaidMinor: 10_500,
        chargedFeeMinor: 0,
      })
    ).rejects.toMatchObject({ reason: 'pending_settlement' });

    await expect(
      settleLoadedServiceFeeAssessment({
        store,
        assessment,
        settledAt: ACTIVATION,
        settledProductMinor: 10_000,
        grossPaidMinor: 10_500,
        chargedFeeMinor: 0,
        pendingTransition: { outcome: 'charged', chargedFeeMinor: 0 },
      })
    ).rejects.toMatchObject({ reason: 'invalid_amount', field: 'chargedFeeMinor' });
  });

  test('caps settled product at the eligible subtotal and can settle exempt or missed rows', async () => {
    const store = createMemoryAssessmentStore();
    const decision = await prepareServiceFeeAssessmentDecision(organizationInput(), {
      findEffectiveExemption: async () => ({ id: 'hist_1', isExempt: true }),
    });
    const exempt = await upsertServiceFeeAssessment({ store, decision });
    const settled = await settleServiceFeeAssessment({
      store,
      assessmentKey: exempt.assessmentKey,
      settledAt: ACTIVATION,
      settledProductMinor: 99_999,
      grossPaidMinor: 10_000,
    });
    expect(settled.settledProductMinor).toBe(10_000);
    expect(settled.chargedFeeMinor).toBe(0);
    expect(settled.outcome).toBe('exempt');
  });
});

describe('refunds and disputes', () => {
  test('refunds are monotonic and disputes are mutable without changing outcome', async () => {
    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);
    await markServiceFeeAssessmentCharged({
      store,
      assessmentKey: pending.assessmentKey,
      chargedFeeMinor: 500,
    });
    await settleServiceFeeAssessment({
      store,
      assessmentKey: pending.assessmentKey,
      settledAt: ACTIVATION,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      chargedFeeMinor: 500,
    });

    const firstRefund = await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
      unresolved: true,
    });
    expect(firstRefund).toMatchObject({
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
      outcome: 'charged',
      metadata: { refund_allocation_unresolved: true },
    });

    const resolved = await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
      unresolved: false,
    });
    expect(resolved.metadata.refund_allocation_unresolved).toBeUndefined();

    await store.update(pending.assessmentKey, {
      metadata: { service_fee_rate_deviation: true },
    });
    const withLedger = await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
      unresolved: true,
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_1: { grossMinor: 4_200, productMinor: 4_000, feeMinor: 200, complete: true },
        },
      },
    });
    expect(withLedger.metadata).toMatchObject({
      service_fee_rate_deviation: true,
      refund_allocation_unresolved: true,
      pre_settlement_credit_note_refunds: {
        cn_1: { grossMinor: 4_200, productMinor: 4_000, feeMinor: 200, complete: true },
      },
    });
    const resolvedWithLedger = await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
      unresolved: false,
    });
    expect(resolvedWithLedger.metadata.service_fee_rate_deviation).toBe(true);
    expect(resolvedWithLedger.metadata.pre_settlement_credit_note_refunds).toEqual({
      cn_1: { grossMinor: 4_200, productMinor: 4_000, feeMinor: 200, complete: true },
    });

    await expect(
      observeServiceFeeAssessmentRefunds({
        store,
        assessmentKey: pending.assessmentKey,
        refundedProductMinor: 3_000,
        refundedFeeMinor: 200,
      })
    ).rejects.toMatchObject({ reason: 'non_monotonic_refund' });

    await expect(
      observeServiceFeeAssessmentRefunds({
        store,
        assessmentKey: pending.assessmentKey,
        refundedProductMinor: 10_000,
        refundedFeeMinor: 501,
      })
    ).rejects.toMatchObject({ reason: 'refund_exceeds_settled' });

    const withdrawn = await observeServiceFeeAssessmentDispute({
      store,
      assessmentKey: pending.assessmentKey,
      disputedFeeMinor: 500,
    });
    expect(withdrawn).toMatchObject({
      disputedFeeMinor: 500,
      outcome: 'charged',
      refundedFeeMinor: 200,
    });

    const won = await observeServiceFeeAssessmentDispute({
      store,
      assessmentKey: pending.assessmentKey,
      disputedFeeMinor: 0,
    });
    expect(won).toMatchObject({
      disputedFeeMinor: 0,
      outcome: 'charged',
      refundedProductMinor: 4_000,
    });
  });

  test('rejects stale concurrent refund updates instead of lowering refunded columns', async () => {
    const base = createMemoryAssessmentStore();
    const pending = await persistPending(base);
    await markServiceFeeAssessmentCharged({
      store: base,
      assessmentKey: pending.assessmentKey,
      chargedFeeMinor: 500,
    });
    await settleServiceFeeAssessment({
      store: base,
      assessmentKey: pending.assessmentKey,
      settledAt: ACTIVATION,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      chargedFeeMinor: 500,
    });

    let readCount = 0;
    let updateCount = 0;
    let releaseSecondRead!: () => void;
    const secondRead = new Promise<void>(resolve => {
      releaseSecondRead = resolve;
    });
    let releaseFirstUpdate!: () => void;
    const firstUpdated = new Promise<void>(resolve => {
      releaseFirstUpdate = resolve;
    });
    const store: ServiceFeeAssessmentStore = {
      async transact(fn) {
        return fn(store);
      },
      insert: record => base.insert(record),
      async findByAssessmentKey(key) {
        const snapshot = await base.findByAssessmentKey(key);
        if (++readCount === 2) {
          releaseSecondRead();
        }
        return snapshot;
      },
      async update(key, patch, options) {
        const call = ++updateCount;
        if (call === 1) {
          await secondRead;
          const result = await base.update(key, patch, options);
          releaseFirstUpdate();
          return result;
        }
        await firstUpdated;
        return base.update(key, patch, options);
      },
    };

    const first = observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
    });
    const second = observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: pending.assessmentKey,
      refundedProductMinor: 3_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 3_200,
    });

    await expect(second).rejects.toMatchObject({ reason: 'non_monotonic_refund' });
    await expect(first).resolves.toMatchObject({
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
    });
    expect(await base.findByAssessmentKey(pending.assessmentKey)).toMatchObject({
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
    });
  });

  test('rejects pre-settlement refund updates after the assessment has settled', async () => {
    const store = createMemoryAssessmentStore();
    const pending = await persistPending(store);
    await markServiceFeeAssessmentCharged({
      store,
      assessmentKey: pending.assessmentKey,
      chargedFeeMinor: 500,
    });
    await settleServiceFeeAssessment({
      store,
      assessmentKey: pending.assessmentKey,
      settledAt: ACTIVATION,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      chargedFeeMinor: 500,
    });

    await expect(
      observeServiceFeeAssessmentRefunds({
        store,
        assessmentKey: pending.assessmentKey,
        refundedProductMinor: 0,
        refundedFeeMinor: 0,
        refundedGrossMinor: 2_000,
        metadata: { pre_settlement_charge_refunded_gross_minor: 2_000 },
        expectedSettledAt: null,
      })
    ).rejects.toBeInstanceOf(ServiceFeeAssessmentWriteConflictError);

    expect(await store.findByAssessmentKey(pending.assessmentKey)).toMatchObject({
      refundedGrossMinor: 0,
      metadata: {},
    });
  });
});
