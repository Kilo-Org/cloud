import './stripe-test-env';

import { jest } from '@jest/globals';
import type Stripe from 'stripe';
import type {
  ServiceFeeAssessmentRecord,
  ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralPaymentProvider,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  ImpactReferralWinningTouchType,
} from '@kilocode/db/schema-types';
import {
  credit_transactions,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
export {
  CURRENT_KILOCLAW_STANDARD_PRICE_ID,
  CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
} from './stripe-test-env';

let testStripeClient: Stripe | undefined;

export async function initStripeTestClient(): Promise<Stripe> {
  testStripeClient = await getStripeClient();
  return testStripeClient;
}

export function getTestStripeClient(): Stripe {
  if (!testStripeClient) throw new Error('Stripe test client not initialized');
  return testStripeClient;
}

export const sampleStripePaymentMethod = (): Stripe.PaymentMethod => ({
  id: `pm_test_${Math.random().toString(36).substring(7)}`,
  object: 'payment_method',
  billing_details: {
    address: null,
    email: null,
    name: null,
    phone: null,
    tax_id: null,
  },
  card: sampleStripeCard(),
  created: 1234567890,
  customer: null,
  customer_account: null,
  livemode: false,
  metadata: {},
  type: 'card',
});

export const sampleStripeCard = (): Stripe.PaymentMethod.Card => ({
  brand: 'visa',
  checks: {
    address_line1_check: null,
    address_postal_code_check: null,
    cvc_check: null,
  },
  country: 'US',
  exp_month: 12,
  exp_year: 2025,
  fingerprint: `test_fingerprint_${Math.random().toString(36).substring(7)}`,
  funding: 'credit',
  generated_from: null,
  last4: '4242',
  networks: {
    available: ['visa'],
    preferred: null,
  },
  three_d_secure_usage: {
    supported: true,
  },
  wallet: null,
  display_brand: 'Visa',
  regulated_status: 'unregulated',
});

export const baseStripeEvent = () => ({
  id: Math.random().toString(36).substring(7),
  object: 'event' as const,
  api_version: '2023-10-16',
  created: 1234567890,

  livemode: false,
  pending_webhooks: 0,
  request: null,
});

export function sampleInvoicePayments(chargeId: string): Stripe.ApiList<Stripe.InvoicePayment> {
  return {
    object: 'list',
    data: [
      {
        id: `inpay_${chargeId}`,
        object: 'invoice_payment',
        status: 'paid',
        invoice: `in_${chargeId}`,
        payment: {
          type: 'payment_intent',
          payment_intent: { id: `pi_${chargeId}`, latest_charge: chargeId },
        },
      },
    ],
    has_more: false,
    url: '/v1/invoice_payments',
  } as unknown as Stripe.ApiList<Stripe.InvoicePayment>;
}

export function mockChargeInvoice(
  invoice: Stripe.Invoice | null,
  chargeOverrides: Partial<Stripe.Charge> = {}
) {
  const payments = jest.spyOn(getTestStripeClient().invoicePayments, 'list').mockResolvedValue({
    object: 'list',
    data: invoice
      ? [
          {
            invoice,
            status: 'paid',
            payment: { type: 'payment_intent', payment_intent: 'pi_invoice_context' },
          },
        ]
      : [],
    has_more: false,
    url: '/v1/invoice_payments',
    lastResponse: { headers: {}, requestId: 'req_invoice_context', statusCode: 200 },
  } as unknown as Stripe.Response<Stripe.ApiList<Stripe.InvoicePayment>>);
  const charges = jest
    .spyOn(getTestStripeClient().charges, 'retrieve')
    .mockImplementation(async id =>
      sampleStripeChargeResponse(
        sampleStripeCharge({ id, payment_intent: 'pi_invoice_context', ...chargeOverrides })
      )
    );
  return {
    charges,
    payments,
    mockRestore() {
      charges.mockRestore();
      payments.mockRestore();
    },
  };
}

export async function mockChargeRetrieveForKiloClaw(priceId: string) {
  const invoiceId = `in_kiloclaw_${priceId}`;
  const invoice = {
    id: invoiceId,
    object: 'invoice',
    lines: {
      data: [{ pricing: { price_details: { price: priceId } } }],
    },
  } as unknown as Stripe.Invoice;
  return mockChargeInvoice(invoice);
}

export async function mockChargeRetrieveForKiloPass(invoiceId: string, userId: string) {
  const invoice = {
    id: invoiceId,
    object: 'invoice',
    parent: {
      subscription_details: {
        metadata: {
          type: 'kilo-pass',
          kiloUserId: userId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        },
      },
    },
    lines: { data: [] },
  } as unknown as Stripe.Invoice;
  return mockChargeInvoice(invoice);
}

export function personalKiloPassWebhookInvoice(params: {
  invoiceId: string;
  stripeSubscriptionId: string;
  userId: string;
}): Stripe.Invoice {
  return {
    id: params.invoiceId,
    object: 'invoice',
    parent: {
      subscription_details: {
        subscription: params.stripeSubscriptionId,
        metadata: {
          type: 'kilo-pass',
          kiloUserId: params.userId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        },
      },
    },
    lines: { data: [] },
  } as unknown as Stripe.Invoice;
}

export async function seedPersonalKiloPassWebhookContext(params: {
  userId: string;
  invoiceId: string;
  stripeSubscriptionId: string;
}) {
  const [subscription] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: params.userId,
      provider_subscription_id: params.stripeSubscriptionId,
      stripe_subscription_id: params.stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: null,
      current_streak_months: 1,
      next_yearly_issue_at: null,
    })
    .returning({ id: kilo_pass_subscriptions.id });
  if (!subscription) throw new Error('Failed to insert personal Kilo Pass subscription');

  const [issuance] = await db
    .insert(kilo_pass_issuances)
    .values({
      kilo_pass_subscription_id: subscription.id,
      issue_month: '2026-01-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: params.invoiceId,
    })
    .returning({ id: kilo_pass_issuances.id });
  if (!issuance) throw new Error('Failed to insert personal Kilo Pass issuance');

  return { subscriptionId: subscription.id, issuanceId: issuance.id };
}

export async function seedPersonalKiloPassBaseIssuance(params: {
  userId: string;
  invoiceId: string;
  stripeSubscriptionId: string;
  baselineMicrodollarsUsed: number;
  amountUsd?: number;
  bonusKind?:
    | KiloPassIssuanceItemKind.Bonus
    | KiloPassIssuanceItemKind.PromoFirstMonth50Pct
    | KiloPassIssuanceItemKind.ReferralBonus;
}) {
  const { issuanceId } = await seedPersonalKiloPassWebhookContext({
    userId: params.userId,
    invoiceId: params.invoiceId,
    stripeSubscriptionId: params.stripeSubscriptionId,
  });

  const [baseCreditTransaction] = await db
    .insert(credit_transactions)
    .values({
      id: crypto.randomUUID(),
      kilo_user_id: params.userId,
      amount_microdollars: 19_000_000,
      is_free: false,
      description: `kilo-pass-base-${crypto.randomUUID()}`,
      original_baseline_microdollars_used: params.baselineMicrodollarsUsed,
    })
    .returning({ id: credit_transactions.id });
  if (!baseCreditTransaction) throw new Error('Failed to insert base credit transaction');

  await db.insert(kilo_pass_issuance_items).values({
    kilo_pass_issuance_id: issuanceId,
    kind: KiloPassIssuanceItemKind.Base,
    credit_transaction_id: baseCreditTransaction.id,
    amount_usd: params.amountUsd ?? 19,
    bonus_percent_applied: null,
  });

  if (params.bonusKind) {
    const [bonusCreditTransaction] = await db
      .insert(credit_transactions)
      .values({
        id: crypto.randomUUID(),
        kilo_user_id: params.userId,
        amount_microdollars: 500_000,
        is_free: true,
        description: `kilo-pass-bonus-${crypto.randomUUID()}`,
      })
      .returning({ id: credit_transactions.id });
    if (!bonusCreditTransaction) throw new Error('Failed to insert bonus credit transaction');

    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: issuanceId,
      kind: params.bonusKind,
      credit_transaction_id: bonusCreditTransaction.id,
      amount_usd: 5,
      bonus_percent_applied: 0.5,
    });
  }

  return issuanceId;
}

export async function seedKiloPassReferralReward(params: {
  userId: string;
  invoiceId: string;
  status: ImpactReferralRewardStatus;
}) {
  const [conversion] = await db
    .insert(impact_referral_conversions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      referee_user_id: params.userId,
      winning_touch_type: ImpactReferralWinningTouchType.Referral,
      payment_provider: ImpactReferralPaymentProvider.Stripe,
      source_payment_id: params.invoiceId,
      qualified: true,
      converted_at: '2026-01-03T00:00:00.000Z',
    })
    .returning({ id: impact_referral_conversions.id });
  if (!conversion) throw new Error('Failed to insert Kilo Pass referral conversion');

  const [decision] = await db
    .insert(impact_referral_reward_decisions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      conversion_id: conversion.id,
      beneficiary_user_id: params.userId,
      beneficiary_role: ImpactReferralBeneficiaryRole.Referee,
      outcome: ImpactReferralDecisionOutcome.Granted,
      reward_kind: ImpactReferralRewardKind.KiloPassBonus,
      months_granted: 0,
      reward_percent: 0.5,
      source_tier: KiloPassTier.Tier19,
      reward_amount_usd: 9.5,
    })
    .returning({ id: impact_referral_reward_decisions.id });
  if (!decision) throw new Error('Failed to insert Kilo Pass referral decision');

  const [reward] = await db
    .insert(impact_referral_rewards)
    .values({
      product: ImpactReferralProduct.KiloPass,
      conversion_id: conversion.id,
      decision_id: decision.id,
      beneficiary_user_id: params.userId,
      beneficiary_role: ImpactReferralBeneficiaryRole.Referee,
      reward_kind: ImpactReferralRewardKind.KiloPassBonus,
      months_granted: 0,
      reward_percent: 0.5,
      source_tier: KiloPassTier.Tier19,
      reward_amount_usd: 9.5,
      status: params.status,
      earned_at: '2026-01-03T00:00:00.000Z',
      applied_at:
        params.status === ImpactReferralRewardStatus.Applied ? '2026-02-01T00:00:00.000Z' : null,
      expires_at: '2027-01-03T00:00:00.000Z',
    })
    .returning({ id: impact_referral_rewards.id });
  if (!reward) throw new Error('Failed to insert Kilo Pass referral reward');

  return reward.id;
}

export const sampleStripeDispute = (
  overrides: Partial<Stripe.Dispute> & Pick<Stripe.Dispute, 'id'>
): Stripe.Dispute => {
  const { id, ...rest } = overrides;

  return {
    id,
    object: 'dispute',
    amount: 2900,
    balance_transactions: [],
    charge: 'ch_test',
    created: 1712743200,
    currency: 'usd',
    enhanced_eligibility_types: [],
    evidence: {
      access_activity_log: null,
      appeal: null,
      billing_address: null,
      cancellation_policy: null,
      cancellation_policy_disclosure: null,
      cancellation_rebuttal: null,
      customer_communication: null,
      customer_email_address: null,
      customer_name: null,
      customer_purchase_ip: null,
      customer_signature: null,
      duplicate_charge_documentation: null,
      duplicate_charge_explanation: null,
      duplicate_charge_id: null,
      enhanced_evidence: {},
      product_description: null,
      receipt: null,
      refund_policy: null,
      refund_policy_disclosure: null,
      refund_refusal_explanation: null,
      service_date: null,
      service_documentation: null,
      shipping_address: null,
      shipping_carrier: null,
      shipping_date: null,
      shipping_documentation: null,
      shipping_tracking_number: null,
      uncategorized_file: null,
      uncategorized_text: null,
    },
    evidence_details: {
      due_by: null,
      enhanced_eligibility: {},
      has_evidence: false,
      past_due: false,
      submission_count: 0,
      submission_method: 'not_submitted',
    },
    intended_submission_method: null,
    is_charge_refundable: false,
    livemode: false,
    metadata: {},
    payment_intent: null,
    reason: 'fraudulent',
    status: 'warning_needs_response',
    ...rest,
  };
};

export const sampleStripeCharge = (
  overrides: Partial<Stripe.Charge> & Pick<Stripe.Charge, 'id'>
): Stripe.Charge => {
  const { id, ...rest } = overrides;

  return {
    id,
    object: 'charge',
    amount: 1000,
    amount_captured: 0,
    amount_refunded: 0,
    application: null,
    application_fee: null,
    application_fee_amount: null,
    balance_transaction: null,
    billing_details: {
      address: null,
      email: null,
      name: null,
      phone: null,
      tax_id: null,
    },
    calculated_statement_descriptor: null,
    captured: false,
    created: 1712743200,
    currency: 'usd',
    customer: null,
    description: null,
    disputed: false,
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    fraud_details: {},
    livemode: false,
    metadata: {},
    on_behalf_of: null,
    outcome: null,
    paid: false,
    payment_intent: null,
    payment_method: null,
    payment_method_details: null,
    receipt_email: null,
    receipt_number: null,
    receipt_url: null,
    refunded: false,
    refunds: { object: 'list', data: [], has_more: false, url: '' },
    review: null,
    shipping: null,
    source: null,
    source_transfer: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: 'failed',
    transfer_data: null,
    transfer_group: null,
    ...rest,
  } as Stripe.Charge;
};

export const sampleStripeChargeResponse = (
  charge: Stripe.Charge,
  overrides: Record<string, unknown> = {}
): Stripe.Response<Stripe.Charge> =>
  ({
    ...charge,
    ...overrides,
    lastResponse: { headers: {}, requestId: 'req_test', statusCode: 200 },
  }) as Stripe.Response<Stripe.Charge>;

export function sampleEarlyFraudWarningEvent(params: {
  eventId: string;
  warningId: string;
  charge: string | null;
  paymentIntent?: string | null;
}): Stripe.Event {
  return {
    ...baseStripeEvent(),
    id: params.eventId,
    data: {
      object: {
        id: params.warningId,
        object: 'radar.early_fraud_warning',
        actionable: true,
        charge: params.charge,
        created: 1234567890,
        fraud_type: 'stolen_card',
        livemode: false,
        payment_intent: params.paymentIntent ?? null,
      },
      previous_attributes: {},
    },
    type: 'radar.early_fraud_warning.created',
  } as unknown as Stripe.Event;
}

export function createMemoryAssessmentStore(): ServiceFeeAssessmentStore {
  const rows = new Map<string, ServiceFeeAssessmentRecord>();
  const store: ServiceFeeAssessmentStore = {
    async transact(fn) {
      return fn(store);
    },
    async findByAssessmentKey(assessmentKey) {
      const row = rows.get(assessmentKey);
      return row ? { ...row, metadata: { ...row.metadata } } : null;
    },
    async insert(record) {
      if (rows.has(record.assessmentKey)) {
        throw new Error(`duplicate assessment_key ${record.assessmentKey}`);
      }
      const copy = { ...record, metadata: { ...record.metadata } };
      rows.set(record.assessmentKey, copy);
      return { ...copy };
    },
    async update(assessmentKey, patch) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      const next = {
        ...existing,
        ...patch,
        metadata: { ...existing.metadata, ...(patch.metadata ?? {}) },
      };
      rows.set(assessmentKey, next);
      return { ...next };
    },
  };
  return Object.assign(store, {
    async findByStripeInvoiceId(stripeInvoiceId: string) {
      const row = [...rows.values()].find(
        candidate => candidate.stripeInvoiceId === stripeInvoiceId
      );
      return row ? { ...row, metadata: { ...row.metadata } } : null;
    },
  });
}
