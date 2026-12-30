import type { KiloPassTierValue } from './kilo-pass-literals';

/**
 * Canonical Organization Kilo Pass agreement states.
 *
 * The runtime object is the source of truth for persisted and wire values;
 * tuples below are derived for Zod enums and validators.
 */
export const KiloPassOrgAgreementState = {
  PendingPayment: 'pending_payment',
  Active: 'active',
  CancelAtPeriodEnd: 'cancel_at_period_end',
  Ended: 'ended',
} as const;

export type KiloPassOrgAgreementState =
  (typeof KiloPassOrgAgreementState)[keyof typeof KiloPassOrgAgreementState];

export const KILO_PASS_ORG_AGREEMENT_STATES = [
  KiloPassOrgAgreementState.PendingPayment,
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
  KiloPassOrgAgreementState.Ended,
] as const;

/** Organization Kilo Pass agreement states that represent a live agreement. */
export const KILO_PASS_ORG_LIVE_AGREEMENT_STATES = [
  KiloPassOrgAgreementState.Active,
  KiloPassOrgAgreementState.CancelAtPeriodEnd,
] as const;
export type KiloPassOrgLiveAgreementState = (typeof KILO_PASS_ORG_LIVE_AGREEMENT_STATES)[number];

export function isKiloPassOrgLiveAgreementState(
  state: string
): state is KiloPassOrgLiveAgreementState {
  return (KILO_PASS_ORG_LIVE_AGREEMENT_STATES as readonly string[]).includes(state);
}

export const KiloPassOrgProcessingCondition = {
  Ready: 'ready',
  Manual: 'manual',
  Blocked: 'blocked',
  Overallocated: 'overallocated',
  Failed: 'failed',
  SuspendedForReview: 'suspended_for_review',
} as const;

export type KiloPassOrgProcessingCondition =
  (typeof KiloPassOrgProcessingCondition)[keyof typeof KiloPassOrgProcessingCondition];

export const KILO_PASS_ORG_PROCESSING_CONDITIONS = [
  KiloPassOrgProcessingCondition.Ready,
  KiloPassOrgProcessingCondition.Manual,
  KiloPassOrgProcessingCondition.Blocked,
  KiloPassOrgProcessingCondition.Overallocated,
  KiloPassOrgProcessingCondition.Failed,
  KiloPassOrgProcessingCondition.SuspendedForReview,
] as const;

/** Canonical Organization Kilo Pass processing run states (persisted and wire contract). */
export const KiloPassOrgProcessingRunState = {
  Pending: 'pending',
  Running: 'running',
  Succeeded: 'succeeded',
  Blocked: 'blocked',
  Failed: 'failed',
} as const;

export type KiloPassOrgProcessingRunState =
  (typeof KiloPassOrgProcessingRunState)[keyof typeof KiloPassOrgProcessingRunState];

export const KILO_PASS_ORG_PROCESSING_RUN_STATES = [
  KiloPassOrgProcessingRunState.Pending,
  KiloPassOrgProcessingRunState.Running,
  KiloPassOrgProcessingRunState.Succeeded,
  KiloPassOrgProcessingRunState.Blocked,
  KiloPassOrgProcessingRunState.Failed,
] as const;

/**
 * Canonical Organization Kilo Pass summary states.
 *
 * These are computed API/service/UI contract values, not persisted in PostgreSQL.
 */
export const KiloPassOrgSummaryState = {
  Unavailable: 'unavailable',
  PendingPayment: 'pending_payment',
  Active: 'active',
  CancelAtPeriodEnd: 'cancel_at_period_end',
  Ended: 'ended',
  Blocked: 'blocked',
  Failed: 'failed',
} as const;

export type KiloPassOrgSummaryState =
  (typeof KiloPassOrgSummaryState)[keyof typeof KiloPassOrgSummaryState];

export const KILO_PASS_ORG_SUMMARY_STATES = [
  KiloPassOrgSummaryState.Unavailable,
  KiloPassOrgSummaryState.PendingPayment,
  KiloPassOrgSummaryState.Active,
  KiloPassOrgSummaryState.CancelAtPeriodEnd,
  KiloPassOrgSummaryState.Ended,
  KiloPassOrgSummaryState.Blocked,
  KiloPassOrgSummaryState.Failed,
] as const;

/**
 * Canonical Organization Kilo Pass conditions needing admin attention.
 * Customer-facing copy stays with each surface.
 */
export type KiloPassOrgConditionKind =
  | 'manual'
  | 'blocked'
  | 'overallocated'
  | 'failed'
  | 'payment_review';

const KILO_PASS_ORG_PROCESSING_CONDITION_KINDS: Record<
  KiloPassOrgProcessingCondition,
  KiloPassOrgConditionKind | null
> = {
  [KiloPassOrgProcessingCondition.Ready]: null,
  [KiloPassOrgProcessingCondition.Manual]: 'manual',
  [KiloPassOrgProcessingCondition.Blocked]: 'blocked',
  [KiloPassOrgProcessingCondition.Overallocated]: 'overallocated',
  [KiloPassOrgProcessingCondition.Failed]: 'failed',
  [KiloPassOrgProcessingCondition.SuspendedForReview]: 'payment_review',
};

export function classifyKiloPassOrgProcessingCondition(
  condition: KiloPassOrgProcessingCondition | null | undefined
): KiloPassOrgConditionKind | null {
  if (condition == null) {
    return null;
  }
  return KILO_PASS_ORG_PROCESSING_CONDITION_KINDS[condition];
}

/**
 * Canonical Organization Kilo Pass bonus states.
 *
 * These are computed API/service/UI contract values, not persisted in PostgreSQL.
 */
export const KiloPassOrgBonusState = {
  Locked: 'locked',
  Unlocked: 'unlocked',
  UpfrontGranted: 'upfront_granted',
  Expired: 'expired',
  Missed: 'missed',
} as const;

export type KiloPassOrgBonusState =
  (typeof KiloPassOrgBonusState)[keyof typeof KiloPassOrgBonusState];

export const KILO_PASS_ORG_BONUS_STATES = [
  KiloPassOrgBonusState.Locked,
  KiloPassOrgBonusState.Unlocked,
  KiloPassOrgBonusState.UpfrontGranted,
  KiloPassOrgBonusState.Expired,
  KiloPassOrgBonusState.Missed,
] as const;

/**
 * Canonical Organization Kilo Pass bonus modes.
 *
 * Persisted on term versions and surfaced on API/service/UI contracts.
 */
export const KiloPassOrgBonusMode = {
  AfterBase: 'after_base',
  Upfront: 'upfront',
} as const;

export type KiloPassOrgBonusMode = (typeof KiloPassOrgBonusMode)[keyof typeof KiloPassOrgBonusMode];

export const KILO_PASS_ORG_BONUS_MODES = [
  KiloPassOrgBonusMode.AfterBase,
  KiloPassOrgBonusMode.Upfront,
] as const;

/**
 * Versioned display terms for one organization Pass tier. The summary, setup,
 * and detail API outputs each carry these so the UI renders the agreed terms
 * rather than deriving them from the tier key.
 */
export type KiloPassOrgTerms = {
  tier: KiloPassTierValue;
  tierName: string;
  pricePerPassUsd: number;
  baseCreditsPerPassUsd: number;
  bonusCreditsPerPassUsd: number;
  unlockSpendPerPassUsd: number;
  bonusMode: KiloPassOrgBonusMode;
};
